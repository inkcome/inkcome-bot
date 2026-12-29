// Checks the "Yield farming" price math, its database records, and every Telegram screen. Nothing is sent anywhere.
// Run: npx tsx scripts/lp-selftest.ts
import assert from 'node:assert/strict';
import { parseEther, type Address } from 'viem';
import { createBot, renderWalletCard, reportText } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { amountsIn, checkMarket, inWeth, minAmounts, rangeAround, swapFor, usdPerEth, type LpStatus, type PoolPrice } from '../src/farm/lp.js';
import { FarmService, type LpEvent, type LpOffer } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type Portfolio } from '../src/farm/types.js';
import { lpAmounts, lpConfirmText, lpEventText, lpIntroText, lpStatusText } from '../src/lp-screens.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const ok = (msg: string) => console.log(`OK  ${msg}`);
const at = (usd: number): PoolPrice => ({ sqrt: Math.sqrt(1e12 / usd), tick: Math.floor(Math.log(1e12 / usd) / Math.log(1.0001)) });
const close = (a: number, b: number, share: number, msg: string) => assert.ok(Math.abs(a / b - 1) <= share, `${msg}: ${a} vs ${b}`);

function testMath() {
  for (const usd of [400, 1563, 4000, 12_345]) {
    const p = at(usd);
    close(usdPerEth(p), usd, 1e-9, 'price');
    const r = rangeAround(p.tick, 15);
    assert.ok(r.lower % 100 === 0 && r.upper % 100 === 0 && r.lower < p.tick && r.upper > p.tick, 'valid range around the price');
    close(usdPerEth({ sqrt: Math.pow(1.0001, r.lower / 2), tick: 0 }), usd * 1.15, 0.011, 'upper end');
    close(usdPerEth({ sqrt: Math.pow(1.0001, r.upper / 2), tick: 0 }), usd / 1.15, 0.011, 'lower end');

    // Whatever mix the wallet has, after the suggested swap it fits the range and our share is left over.
    const reserve = parseEther('0.0002');
    for (const have of [{ weth: parseEther('0.2'), usdt0: 0n }, { weth: 0n, usdt0: 400_000_000n }, { weth: parseEther('0.1'), usdt0: 5_000_000n }]) {
      const s = swapFor(have, p, r.lower, r.upper, reserve)!;
      const price = p.sqrt * p.sqrt;
      const weth = s.sell === 'weth' ? have.weth - s.amount : have.weth + BigInt(Math.floor(Number(s.amount) * price));
      const usdt0 = s.sell === 'usdt0' ? have.usdt0 - s.amount : have.usdt0 + BigInt(Math.floor(Number(s.amount) / price));
      assert.ok(weth >= reserve && usdt0 >= 0n);
      const one = amountsIn(1, p.sqrt, r.lower, r.upper);
      close(Number(weth - reserve) / Number(usdt0), one.weth / one.usdt0, 1e-4, 'mix fits the range');
      close(Number(inWeth(usdt0, weth, p)), Number(inWeth(have.usdt0, have.weth, p)), 1e-4, 'nothing lost in the math');
      assert.equal(swapFor({ weth, usdt0 }, p, r.lower, r.upper, reserve), null, 'no second swap');
    }
  }
  assert.equal(swapFor({ weth: 5n, usdt0: 0n }, at(1500), 0, 100, 10n), null, 'only our share left: nothing to swap');
  // Below the range everything is ETH, above it everything is dollars; the minimums allow for that near an edge.
  const r = rangeAround(at(1500).tick, 15);
  assert.equal(amountsIn(1e15, at(1000).sqrt, r.lower, r.upper).usdt0, 0);
  assert.equal(amountsIn(1e15, at(2000).sqrt, r.lower, r.upper).weth, 0);
  const mid = amountsIn(1e15, at(1500).sqrt, r.lower, r.upper);
  const min = minAmounts(1e15, at(1500).sqrt, r.lower, r.upper, 100);
  assert.ok(Number(min.usdt0) < mid.usdt0 && Number(min.usdt0) > mid.usdt0 * 0.85 && Number(min.weth) < mid.weth && Number(min.weth) > mid.weth * 0.85);
  const now = { ...at(1500), feePpm: 1_500 };
  checkMarket(now, 1515);
  assert.throws(() => checkMarket(now, 1550), /too far/);
  assert.throws(() => checkMarket(now, 1450), /too far/);
  assert.throws(() => checkMarket(now, null), /can't be read/);
  assert.throws(() => checkMarket({ ...now, feePpm: 6_000 }, 1500), /unusually high/);
  ok('price math: ranges, amounts, swaps to the right mix, minimums, and waiting when the price or fee is off');
}

const newDb = () => {
  const db = new Db(':memory:');
  for (const tgId of [1, 2]) db.insertUser({ tgId, walletId: `w${tgId}`, address: `0x${String(tgId).padStart(40, '0')}` as Address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: true, referredBy: null });
  return db;
};

function testDb() {
  const db = newDb();
  const start = { tgId: 1, depositWei: parseEther('0.2'), entryPrice: 1563.25, baseWeth: 5n, baseUsdt0: 7n };
  const id = db.createLp(start);
  assert.throws(() => db.createLp(start), 'one position per user');
  const p = db.currentLp(1)!;
  assert.deepEqual([p.step, p.tokenId, p.tickLower, p.depositWei, p.entryPrice, p.baseWeth, p.baseUsdt0, p.closedAt], ['opening', null, null, parseEther('0.2'), 1563.25, 5n, 7n, null]);
  db.updateLp(id, { step: 'open', tokenId: 123456789012345678901234567890n, tickLower: -200, tickUpper: 200 });
  assert.equal(db.getLp(id)!.tokenId, 123456789012345678901234567890n, 'big numbers kept exactly');

  db.updateLp(id, { step: 'moving', exitFeesWei: 1000n });
  db.bookLpExit(id, 100_000n);
  db.bookLpExit(id, 100_000n);
  const q = db.getLp(id)!;
  assert.deepEqual([q.tokenId, q.tickLower, q.feesWei, q.exitFeesWei, q.holdbackWei, db.getUser(1)!.feeOwedWei], [null, null, 1000n, 0n, 100n, 100n], 'booked once: 10% owed');
  db.updateLp(id, { closedAt: 5, returnedWei: 9n });
  assert.equal(db.currentLp(1), null);
  assert.ok(db.createLp(start) !== id, 'a new one can start after closing');
  db.createLp({ ...start, tgId: 2 });
  assert.deepEqual(db.currentLps().map((x) => x.tgId), [1, 2]);
  ok('records: one position per user, exact numbers, fees booked once, history kept');
}

const cfg = { LP_FEE_PERCENT: 10, LP_RANGE_PERCENT: 15, LP_MIN_USD: 50, LP_MAX_USD: 500, feeAddress: '0x000000000000000000000000000000000000dEaD' } as const;
const offer: LpOffer = { minWei: parseEther('0.032'), maxWei: parseEther('0.2'), freeWei: parseEther('0.05'), ethUsd: 1563, full: false };

function status(patch: Partial<LpStatus> = {}, row: Partial<LpStatus['row']> = {}): LpStatus {
  const db = newDb();
  const id = db.createLp({ tgId: 1, depositWei: parseEther('0.2'), entryPrice: 1563, baseWeth: 0n, baseUsdt0: 0n });
  db.updateLp(id, { step: 'open', tokenId: 1n, ...row });
  return { row: db.getLp(id)!, valueWei: parseEther('0.21'), waitingFeesWei: parseEther('0.001'), heldWei: parseEther('0.205'), earning: true, usdPerEth: 1500, rangeUsd: { low: 1360, high: 1800 }, ...patch };
}

function testTexts() {
  const hash = `0x${'ab'.repeat(32)}` as const;
  const lines = () => `• <a href="https://x/${hash}">Aero: open position</a>`;
  const event = (kind: LpEvent['kind'], note: string | null): LpEvent => ({ user: newDb().getUser(1)!, kind, results: [], note });
  const texts = [
    lpIntroText(offer, cfg), lpIntroText({ ...offer, full: true }, cfg), lpIntroText({ ...offer, maxWei: 5n }, cfg), lpIntroText(offer, { ...cfg, feeAddress: null }),
    lpConfirmText(parseEther('0.1'), offer, cfg), lpConfirmText(parseEther('0.04'), offer, cfg),
    lpStatusText(status(), cfg), lpStatusText(status({ earning: false }, { moves: 2, feesWei: 5n }), cfg), lpStatusText(status({ rangeUsd: null, earning: false }, { step: 'moving', tokenId: null }), cfg),
    lpStatusText(status({ waitingFeesWei: 1n }), cfg),
    ...(['moved', 'opened', 'cancelled', 'closed', 'gone', 'failed'] as const).map((k) => lpEventText(event(k, 'a < b & c'), lines)),
  ];
  for (const t of texts) {
    assertValidTelegramHtml(t);
    assert.ok(!/undefined|NaN|null|Infinity/.test(t), t);
    assert.ok(t.length < 4096);
  }
  assert.match(texts[0], /You can lose money/);
  assert.match(texts[0], /We keep 10% of the fees/);
  assert.doesNotMatch(texts[3], /We keep/, 'no fee mentioned when fees are off');
  assert.match(texts[4], /0\.05 ETH of it comes from Tydro/);
  assert.doesNotMatch(texts[5], /Tydro/);
  // 0.21 + 0.0009 of waiting fees after our share, against 0.2 and 0.205 ETH, at $1,500.
  assert.match(texts[6], /all in ETH: <b>\$16\.35 better/);
  assert.match(texts[6], /half dollars: <b>\$8\.85 better/);
  assert.match(lpStatusText(status({ valueWei: parseEther('0.18') }), cfg), /all in ETH: <b>\$28\.65 worse/, 'losses are shown too');
  assert.match(texts[6], /Since you started: <b>\$3\.75 more<\/b> \(ETH fell 4%\)/);
  assert.match(lpStatusText(status({ valueWei: parseEther('0.18'), usdPerEth: 1563 }), cfg), /Since you started: <b>\$29\.85 less<\/b>\n/, 'no ETH move mentioned when there was none');
  assert.match(lpStatusText(status({ usdPerEth: 1719.3 }), cfg), /more<\/b> \(ETH rose 10%\)/);
  assert.match(texts[7], /Not earning right now[\s\S]*Range moved 2 times/);

  assert.deepEqual(lpAmounts(offer).map((a) => a.usd), [100, 250, 'max'], '0.032 ETH is $50.02, so $50 is just below the minimum');
  assert.deepEqual(lpAmounts({ ...offer, minWei: parseEther('0.0319'), maxWei: parseEther('0.32') }).map((a) => a.label), ['$50', '$100', '$250', '$500']);
  assert.deepEqual(lpAmounts({ ...offer, full: true }), []);

  const portfolio: Portfolio = { eth: parseEther('0.1'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n };
  const card = (lpWei?: bigint | null) => renderWalletCard({ address: '0x1', active: true, dryRun: false, portfolio, prices: { eth: 1500, stable: 1 }, totals: { txCount: 0, gasWei: 0n }, lpWei });
  assert.match(card(parseEther('0.2')), /Total: <b>\$450\.00[\s\S]*Yield farming: <b>0\.2<\/b> ETH/);
  assert.match(card(null), /Total: <b>\$150\.00[\s\S]*not in the total/);
  assert.doesNotMatch(card(), /Yield farming/);
  const report = reportText({ activity: { txCount: 1, gasWei: 0n, activeDays: 1, actions: ['Aero: open position'] }, earnings: { interest_eth: 0n, interest_usdc: 0n, reward_usdc: 0n }, points: null, lp: status() }, { eth: 1500, stable: 1 });
  assertValidTelegramHtml(report);
  assert.match(report, /Yield farming: <b>\$315\.00<\/b>, \$1\.50 in fees[\s\S]*on Aero/);
  ok('texts: valid for Telegram, risks and our share shown, comparisons correct in both directions');
}

/** Presses the buttons of the real bot, with a stand-in for the wallet and the chain. */
async function testButtons() {
  const db = newDb();
  const real = { ...loadConfig(), DRY_RUN: false, LP_ENABLED: 'admin' as const, HEDGE_ENABLED: 'off' as const, ADMIN_TELEGRAM_ID: 1, feeAddress: cfg.feeAddress };
  const farm = new FarmService(real, db);
  const portfolio: Portfolio = { eth: parseEther('0.1'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n };
  let current: LpStatus | null = null;
  let fail = false;
  const calls: string[] = [];
  Object.assign(farm, {
    portfolio: async () => portfolio, prices: async () => ({ eth: 1563, stable: 1 }), lpOffer: async () => offer, lpStatus: async () => current,
    openLp: async (_u: unknown, amount: bigint) => { calls.push(`open ${amount}`); if (fail) throw new Error('x < y'); current = status(); return { results: [], note: null }; },
    closeLp: async () => { calls.push('close'); current = null; return { results: [], note: 'kept < all' }; },
  });
  const { bot, lpEvent, finished } = createBot(real, db, farm, { restart: async () => {} });
  const sent: { text: string; buttons: string[] }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as { text?: string; reply_markup?: { inline_keyboard: { callback_data?: string }[][] } };
    if (method === 'sendMessage' || method === 'editMessageText') sent.push({ text: p.text!, buttons: (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data!) });
    if (method === 'getMe') return { ok: true, result: { id: 9, is_bot: true, first_name: 'T', username: 'test_bot' } } as never;
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as never;
  });
  await bot.init();
  let n = 1;
  const from = (id: number) => ({ id, is_bot: false, first_name: 'U' });
  const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' });
  const press = async (id: number, data: string) => {
    sent.length = 0;
    await bot.handleUpdate({ update_id: n++, callback_query: { id: String(n), from: from(id), chat_instance: 'c', data, message: { message_id: n, date: 1, chat: chat(id), text: 'x' } } } as never);
    await finished();
    for (const m of sent) assertValidTelegramHtml(m.text);
    return sent.at(-1)!;
  };

  assert.ok((await press(1, 'm:refresh')).buttons.includes('m:lp'), 'the admin sees the button');
  assert.ok(!(await press(2, 'm:refresh')).buttons.includes('m:lp'), 'other users do not');
  assert.match((await press(2, 'm:lp')).text, /isn't open/);
  assert.match((await press(2, 'lp:amt:100')).text, /isn't open/, 'an old button does not get around it');

  assert.deepEqual((await press(1, 'm:lp')).buttons, ['lp:amt:100', 'lp:amt:250', 'lp:amt:max']);
  assert.match((await press(1, 'lp:go')).text, /expired/, 'nothing happens without choosing an amount first');
  assert.deepEqual((await press(1, 'lp:amt:100')).buttons, ['lp:go', 'lp:cancel']);
  assert.match((await press(1, 'lp:cancel')).text, /Nothing was changed/);
  assert.match((await press(1, 'lp:go')).text, /expired/, 'cancelled means cancelled');
  assert.deepEqual(calls, []);

  await press(1, 'lp:amt:100');
  fail = true;
  assert.match((await press(1, 'lp:go')).text, /x &lt; y[\s\S]*Nothing was put in/);
  fail = false;
  await press(1, 'lp:amt:max');
  assert.match((await press(1, 'lp:go')).text, /earning fees/);
  assert.match((await press(1, 'lp:go')).text, /expired/, 'a second tap does not open twice');
  assert.equal(calls.at(-1), `open ${offer.maxWei}`);

  assert.deepEqual((await press(1, 'm:lp')).buttons, ['lp:show', 'lp:close']);
  assert.match((await press(1, 'm:withdraw')).text, /yield farming position/);
  assert.deepEqual((await press(1, 'lp:close')).buttons, ['lp:closego', 'lp:show']);
  assert.match((await press(1, 'lp:closego')).text, /Closed[\s\S]*kept &lt; all/);
  sent.length = 0;
  await lpEvent({ user: db.getUser(1)!, kind: 'failed', results: [], note: 'a < b' });
  assertValidTelegramHtml(sent[0].text);
  // One user's slow position must not hold up anyone else.
  let release = () => {};
  farm.closeLp = () => new Promise((r) => (release = () => r({ results: [], note: null })));
  sent.length = 0;
  await bot.handleUpdate({ update_id: n++, callback_query: { id: 'slow', from: from(1), chat_instance: 'c', data: 'lp:closego', message: { message_id: n, date: 1, chat: chat(1), text: 'x' } } } as never);
  assert.match(sent.at(-1)!.text, /Closing your position/, 'the handler returns while the transactions still run');
  release();
  await finished();
  assert.match(sent.at(-1)!.text, /Closed/);
  farm.isBusy = () => true;
  assert.match((await press(1, 'lp:closego')).text, /already working/, 'a second tap');
  farm.isBusy = () => false;

  // The position can't be closed: the rest can still be sent, after a separate tap.
  db.createLp({ tgId: 1, depositWei: 1n, entryPrice: 1563, baseWeth: 0n, baseUsdt0: 0n });
  const dest = '0x00000000000000000000000000000000000000AA';
  const type = async (text: string) => {
    await bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, chat: chat(1), from: from(1), text } } as never);
    assertValidTelegramHtml(sent.at(-1)!.text);
  };
  const sends: unknown[] = [];
  farm.send = async (_u, to, what) => {
    sends.push([to, what]);
    if (what === 'everything') throw new Error('Aero is down');
    return [];
  };
  await press(1, 'wd:all');
  await type(dest);
  const failed = await press(1, 'wd:go');
  assert.match(failed.text, /Aero is down[\s\S]*except your yield farming position/);
  assert.deepEqual([failed.buttons, sends.length], [['wd:go', 'wd:cancel'], 1], 'nothing more is sent without asking');
  assert.match((await press(1, 'wd:go')).text, /Done/);
  assert.deepEqual(sends.at(-1), [dest, 'rest']);
  ok('slow work never blocks other users, and a stuck position never locks up the rest');
  ok('buttons: hidden unless allowed, amount and confirmation needed, no double opening, close');
}

/** /broadcast: admin only, preview first, everyone once, and one unreachable user doesn't stop the rest. */
async function testBroadcast() {
  const db = newDb();
  for (const tgId of [3, 4, 5]) db.insertUser({ tgId, walletId: `w${tgId}`, address: `0x${String(tgId).padStart(40, '0')}` as Address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const setup = async (DIP_ENABLED: 'on' | 'admin', TELEGRAM_DIP_BOT_TOKEN: string | undefined = '3003:dip') => {
    const c = { ...loadConfig(), DIP_ENABLED, TELEGRAM_DIP_BOT_TOKEN, dipFeePpm: 5000n, ADMIN_TELEGRAM_ID: 1 };
    const { bot, finished } = createBot(c, db, new FarmService(c, db), { restart: async () => {} });
    const sent: { to: number; text: string; buttons: string[] }[] = [];
    let tries4 = 0;
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === 'getMe') return { ok: true, result: { id: 9, is_bot: true, first_name: 'T', username: 'test_bot' } } as never;
      if (method === 'sendMessage') {
        const p = payload as { chat_id: number; text: string; reply_markup?: { inline_keyboard: { callback_data?: string; url?: string }[][] } };
        if (p.chat_id === 3) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } as never;
        if (p.chat_id === 4 && tries4++ === 0) return { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0.01 } } as never;
        if (p.chat_id === 5 && down) return { ok: false, error_code: 500, description: 'Internal Server Error' } as never;
        assertValidTelegramHtml(p.text);
        sent.push({ to: p.chat_id, text: p.text, buttons: (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => (b.callback_data ?? b.url)!) });
      }
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as never;
    });
    await bot.init();
    let n = 1;
    const who = (id: number) => ({ from: { id, is_bot: false, first_name: 'U' }, chat: { id, type: 'private' as const, first_name: 'U' } });
    const run = async (id: number) => (sent.length = 0, await bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 1, ...who(id), text: '/broadcast', entities: [{ type: 'bot_command', offset: 0, length: 10 }] } } as never));
    const press = (id: number, data: string) => bot.handleUpdate({ update_id: n++, callback_query: { id: String(n), from: who(id).from, chat_instance: 'c', data, message: { message_id: n, date: 1, chat: who(id).chat, text: 'x' } } } as never);
    return { sent, run, press, finished };
  };
  let down = true;
  for (const off of [await setup('admin'), await setup('on', '')]) {
    await off.run(1);
    assert.match(off.sent[0].text, /not switched on/, 'never announced while users cannot use it');
    await off.press(1, 'bc:go');
    await off.finished();
    assert.ok(off.sent.length === 2 && /not switched on/.test(off.sent[1].text), 'also not with an old button');
  }

  const t = await setup('on');
  await t.run(2);
  await t.press(2, 'bc:go');
  await t.finished();
  assert.equal(t.sent.length, 0, 'other users get no answer and send nothing');
  await t.run(1);
  assert.match(t.sent[0].text, /INKCOME has a second bot[\s\S]*Fee: 0\.5% of each purchase and sale\.[\s\S]*@inkcome_mm_bot[\s\S]*You can lose money/);
  assert.deepEqual([t.sent[0].buttons, t.sent[1].buttons], [['https://t.me/inkcome_mm_bot'], ['bc:go', 'bc:cancel']]);
  assert.match(t.sent[1].text, /5 users/);
  assert.ok(t.sent.every((m) => m.to === 1), 'only a preview so far');
  await t.press(1, 'bc:cancel');
  assert.equal(db.notAnnounced('dip-bot-live').length, 5);

  t.sent.length = 0;
  await Promise.all([t.press(1, 'bc:go'), t.press(1, 'bc:go')]);
  await t.finished();
  const got = () => t.sent.filter((m) => /has a second bot/.test(m.text)).map((m) => m.to);
  assert.deepEqual(got(), [1, 2, 4], 'once each, also after a double tap; 4 after waiting as Telegram asked');
  assert.match(t.sent.at(-1)!.text, /Sent to <b>3 users[\s\S]*1 user blocked[\s\S]*1 user: sending failed/);
  down = false;
  await t.run(1);
  assert.match(t.sent[1].text, /1 user</, 'only the failed one is left');
  t.sent.length = 0;
  await t.press(1, 'bc:go');
  await t.finished();
  assert.deepEqual(got(), [5]);
  await t.run(1);
  assert.match(t.sent[0].text, /Everyone already got/);
  ok('/broadcast: admin only, preview and confirmation, everyone exactly once');
}

testMath();
testDb();
testTexts();
await testButtons();
await testBroadcast();
console.log('\nYield farming self-test passed');
