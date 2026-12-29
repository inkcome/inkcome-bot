// The second Telegram bot (dip funds only) next to the main one, with fake Telegram updates: nothing reaches Telegram,
// Privy or Ink. Both bots work on the same users, wallets and funds.
// Run: npx tsx scripts/dip-bot-selftest.ts
import assert from 'node:assert/strict';
import { GrammyError, type Bot } from 'grammy';
import { getAddress, parseEther, type Address } from 'viem';
import { createBot } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { createDipBot, dipDepositText, dipHelpText, routeMessages, runDipBot } from '../src/dip-bot.js';
import { COINS, type DipPreset, type FundOptions } from '../src/farm/dip.js';
import { FarmService, type Deposit, type DipEvent, type DipOffer } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { drive } from './lib/drive.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const eth = parseEther;
const ok = (msg: string) => console.log(`OK  ${msg}`);
const [NEW, FARMER, BOTH] = [501, 502, 503];
const WALLET: Address = getAddress('0x00000000000000000000000000000000000f00d5');
const coin = COINS.inkcome;

async function main() {
  // Privy is a stand-in: every new user gets a wallet from here, and its requests are counted.
  let made = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('privy')) throw new Error(`unexpected request to ${new URL(url).host}`);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'POST') made++;
    const wallet = { id: `new-${made}`, address: WALLET, chain_type: 'ethereum' };
    return new Response(JSON.stringify(method === 'POST' ? wallet : { data: [], next_cursor: null }), { headers: { 'content-type': 'application/json' } });
  };

  const cfg = { ...loadConfig(), DRY_RUN: false, ADMIN_TELEGRAM_ID: 999, DIP_ENABLED: 'on' as 'on' | 'off' | 'admin', LP_ENABLED: 'off' as const, DIP_AVERAGE_DAYS: 1, DIP_CRASH_STOP_PERCENT: 50 };
  const db = new Db(':memory:');
  const farm = new FarmService(cfg, db);
  // The chain is a stand-in: a wallet with 0.5 ETH and a coin that can be traded.
  const offer: DipOffer = { coin, name: 'INKCOME', kind: 'hookit', price: 1.6e-8, impactMinPercent: 0.1, impactMaxPercent: 1.3, oldEnough: true, historyDays: 3, heldCoins: 0n, freeWei: eth('0.4'), minWei: eth('0.01'), maxWei: eth('0.4'), testWei: eth('0.0005'), feePercent: 0.5 };
  const openedWith: { preset: DipPreset; options: FundOptions }[] = [];
  Object.assign(farm, {
    portfolio: async () => ({ eth: eth('0.5'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n }),
    prices: async () => ({ eth: 1500, stable: 1 }),
    lpStatus: async () => null,
    rememberBalances: async () => {},
    dipOffer: async () => offer,
    dipFundStatus: async (f: { id: number }) => {
      const fund = db.getDipFund(f.id)!;
      return { coin, rules: farm.dipFundRules(fund.preset, fund.options), wallet: WALLET, ethWei: eth('0.5'), cashWei: fund.cashWei, spendableWei: fund.cashWei, gasReserveWei: 0n, coinsHeld: 0n, market: { price: 1, steady: 1, average: 1, readyAt: null }, decision: { kind: 'wait', why: 'no-dip' }, lots: [], totals: db.dipTotals('x', 'x'), loadingHistory: false, retryAt: 0, fund };
    },
    openDipFund: async (u: { tgId: number }, found: DipOffer, wei: bigint, preset: DipPreset, options: FundOptions) => {
      openedWith.push({ preset, options });
      const id = db.createDipFund({ tgId: u.tgId, coin: found.coin.key, address: found.coin.address, symbol: found.coin.symbol, name: found.name, decimals: 18, pool: found.coin.pool, preset, options, cashWei: wei, putInWei: wei, testCostWei: 0n, openedAt: Date.now() });
      return { fund: db.getDipFund(id)!, results: [], testCostWei: 0n };
    },
  });
  const insert = (tgId: number) => db.insertUser({ tgId, walletId: `w${tgId}`, address: WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  insert(FARMER);
  insert(BOTH);

  const mainBot = createBot(cfg, db, farm, { restart: async () => {} });
  const dipBot = createDipBot(cfg, db, farm, '3003:dip');
  const [m, d] = [await drive(mainBot.bot, 'main_test_bot'), await drive(dipBot.bot, 'dip_test_bot')];

  // ---------- Someone new comes through the dip bot ----------
  assert.match((await d.type(NEW, '/menu')).text, /don't have a wallet yet/);
  let s = await d.type(NEW, `/start r_${db.getUser(FARMER)!.refCode}`);
  assert.deepEqual([made, db.getUser(NEW)?.address, db.getUser(NEW)?.referredBy], [1, WALLET, FARMER], 'one wallet, and the invite counts');
  assert.deepEqual([db.isOn(NEW, 'dip'), db.isOn(NEW, 'main'), db.isOn(FARMER, 'dip'), db.isOn(FARMER, 'main')], [true, false, false, true]);
  assert.match(s.text, /Dip funds for Ink coins[\s\S]*ETH: 0\.5 \(\$750\.00\), of which 0\.4995 is free for a new fund[\s\S]*None yet/);
  assert.ok(!s.text.includes('INKCOME bot'), 'someone who only uses this bot hears nothing about the other');
  assert.ok(!s.buttons.some((b) => /farming|Strategy|Points|hook/i.test(b.text)), 'and sees dip funds only');
  assert.ok(d.said.length >= 1);
  await Promise.all([d.type(777, '/start'), m.type(777, '/start')]);
  assert.equal(db.userCount(), 4, 'starting in both bots at once makes one user');
  for (const data of ['m:farm', 'm:strategy', 'm:lp', 'dip:own']) assert.equal(await d.tap(NEW, data), undefined, `${data} does nothing in this bot`);
  for (const text of ['/farm', '/run', '/strategy', '/backup', '/dipfund', 'hello']) assert.equal(await d.type(NEW, text), undefined, `${text} is not answered`);
  ok('a new user in the dip bot: one wallet, the invite link, a menu with dip funds only');

  // ---------- Opening a fund with one's own numbers ----------
  await d.type(NEW, '/menu');
  await d.press(NEW, 'Open a fund');
  await d.type(NEW, coin.address);
  await d.type(NEW, '0.2');
  s = await d.press(NEW, 'Balanced');
  assert.match(s.text, /Open this fund\?[\s\S]*Style: ⚖️ Balanced\. [\s\S]*In one fall it spends at most 50% of its ETH/);
  s = await d.press(NEW, 'Change the rule');
  assert.equal(s.buttons.filter((b) => b.callback_data?.startsWith('do:new:')).length, 9, 'eight numbers and the profits');
  await d.press(NEW, 'Dip:');
  s = await d.press(NEW, '35%');
  assert.match(s.text, /Dip: 35% \(yours\)/);
  await d.press(NEW, 'Sell at');
  assert.match((await d.type(NEW, 'a lot')).text, /Please reply with a percentage/);
  assert.match((await d.type(NEW, '4000')).text, /a number from 5 to 1000/);
  s = await d.type(NEW, '45%');
  assert.match(s.text, /Sell at: \+45% \(yours\)/, 'after two answers that could not be used, the third is taken');
  await d.press(NEW, 'Average');
  await d.press(NEW, '30 days');
  await d.press(NEW, 'Profits');
  await d.press(NEW, 'Stop-loss');
  await d.press(NEW, '-50%');
  s = await d.press(NEW, 'Done');
  assert.match(s.text, /with your own numbers\. It buys when the price is 35% or more under its 30-day average, sells a purchase when the price is 45% above[\s\S]*Stop-loss: [\s\S]*50% under[\s\S]*profit of each sale becomes free[\s\S]*younger than 30 days/);
  s = await d.press(NEW, 'Open the fund');
  assert.match(s.text, /dip fund is open[\s\S]*starts trading once the coin has 30 days/);
  assert.deepEqual(openedWith, [{ preset: 'balanced', options: { dipPercent: 35, averageDays: 30, sellAtPercent: 45, stopLossPercent: 50, profits: 'free' } }], 'the fund is opened with exactly what was shown');
  const id = db.openDipFunds(NEW)[0].id;
  // The buttons of an opening that is over do nothing any more.
  for (const data of ['do:new', 'do:done', 'do:new:dipPercent:25', 'do:new:reset', 'df:go']) assert.match((await d.tap(NEW, data)).text, /This expired/, data);
  ok('opening a fund with its own numbers: buttons and typed values, wrong ones explained, opened with exactly what was confirmed');

  // ---------- Changing an open fund ----------
  s = await d.tap(NEW, `df:show:${id}`);
  s = await d.press(NEW, 'Pause buying');
  assert.deepEqual([db.getDipFund(id)!.options.buying, /Buying is paused|no dip|Waiting/i.test(s.text)], [false, true]);
  await d.press(NEW, 'Buy again');
  assert.equal(db.getDipFund(id)!.options.buying, undefined);
  await d.press(NEW, 'Fine-tune');
  await d.press(NEW, 'Crash stop');
  await d.press(NEW, 'off');
  assert.equal(db.getDipFund(id)!.options.crashStopPercent, 100);
  await d.press(NEW, 'Pause:');
  await d.type(NEW, '45');
  assert.equal(db.getDipFund(id)!.options.tradeEveryMinutes, 45);
  // A number typed after leaving the screen is not taken for an answer.
  await d.press(NEW, 'At most');
  await d.press(NEW, 'Back');
  assert.equal(await d.type(NEW, '0.01'), undefined);
  assert.equal(db.getDipFund(id)!.options.maxBuyEth, undefined);
  await d.tap(NEW, `do:${id}`);
  await d.press(NEW, "style's numbers");
  assert.deepEqual(db.getDipFund(id)!.options, { profits: 'free' }, 'back to the style; where profits go stays');
  // Forged or old buttons: nobody else's fund, no value outside the limits, no unknown option.
  await d.type(FARMER, '/menu');
  for (const data of [`do:${id}`, `do:${id}:dipPercent:10`, `do:${id}:buying:off`, `do:${id}:reset`, `do:${id}:dipPercent`]) assert.doesNotMatch((await d.tap(FARMER, data)).text, /The rule of your/, data);
  assert.match((await d.tap(NEW, `do:${id}:dipPercent:99`)).text, /a number from 5 to 90/);
  for (const data of [`do:${id}:toString`, `do:${id}:constructor:5`]) assert.equal(await d.tap(NEW, data), undefined);
  assert.deepEqual(db.getDipFund(id)!.options, { profits: 'free' });
  ok("an open fund: pause, numbers, back to the style; nobody changes someone else's fund, and no value outside the limits gets in");

  // ---------- The same fund, wallet and typed answers in both bots ----------
  s = await m.type(NEW, '/menu');
  assert.ok(db.isOn(NEW, 'main'), 'once they write to the main bot, it can write to them');
  assert.ok(s.buttons.some((b) => b.text.includes('Start airdrop farming')));
  assert.match((await m.press(NEW, 'Dip funds')).text, /\$INKCOME: 0\.2 ETH waiting/);
  assert.match((await d.type(NEW, '/menu')).text, /same wallet as in the INKCOME bot/);
  s = await d.press(NEW, 'Withdraw');
  assert.ok(s.buttons.some((b) => b.text.startsWith('💯 Everything') && !b.text.includes('Tydro')), 'no word about Tydro to someone who has nothing there');
  await d.tap(NEW, 'wd:eth');
  assert.match((await d.type(NEW, '0.01')).text, /address to send to/);
  await d.tap(NEW, 'df:new'); // starts something else: the withdrawal is over
  assert.match((await d.type(NEW, '0x000000000000000000000000000000000000dEaD')).text, /Open|fund|INKCOME/i);
  assert.match((await d.tap(NEW, 'wd:go')).text, /withdrawal expired/, 'a typed address for a new fund never becomes the address of a withdrawal');
  assert.match((await d.type(NEW, '/export')).text, /full control of this wallet/);
  assert.match((await d.type(NEW, '/referrals')).text, /t\.me\/dip_test_bot\?start=r_/, 'the invite link is for this bot');
  assert.match((await d.type(NEW, '/help')).text, /How it works[\s\S]*Fine-tune/);
  assertValidTelegramHtml(dipHelpText({ ...cfg, dipFeePpm: 0n }));
  ok('one wallet in two bots: a fund opened in one is in the other, and a typed answer goes to the one question that is open');

  // With the dip tool off, or for the admin only, people can still reach what they have.
  cfg.DIP_ENABLED = 'off';
  s = await d.type(NEW, '/menu');
  assert.ok(!s.buttons.some((b) => b.text.includes('Open a fund')) && s.buttons.some((b) => b.text.includes('$INKCOME')));
  assert.match((await d.tap(NEW, `df:show:${id}`)).text, /Your \$INKCOME dip fund/);
  assert.match((await d.type(777, '/menu')).text, /New funds are closed right now/);
  cfg.DIP_ENABLED = 'on';
  ok('with the dip tool off nobody can open a fund, and everyone still reaches the one they have');

  // ---------- Who is told what, and by which bot ----------
  const tell = routeMessages(db, { deposit: mainBot.alerts.deposit, dipEvent: mainBot.dipEvent }, dipBot);
  const told = async (fn: () => Promise<void>) => {
    m.said.length = d.said.length = 0;
    await fn();
    return [m.said.map((x) => x.to), d.said.map((x) => x.to)];
  };
  const gotEth = (tgId: number): Deposit => ({ user: db.getUser(tgId)!, eth: eth('0.05'), usdc: 0n, ethBalance: eth('0.05') });
  const fundEvent = (tgId: number): DipEvent => ({ kind: 'crash-stop', coin, spentWei: eth('0.05'), percent: 50, fund: { ...db.getDipFund(id)!, tgId } });
  insert(601);
  db.insertUser({ tgId: 602, walletId: 'w', address: WALLET, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null }, 'dip');
  await d.type(BOTH, '/menu');
  assert.deepEqual(await told(() => tell.deposit(gotEth(601))), [[601], []]);
  assert.deepEqual(await told(() => tell.deposit(gotEth(602))), [[], [602]], 'someone who only uses the dip bot hears of a deposit there');
  assert.match(d.said[0].text, /Received 0\.05 ETH \(\$75\.00\)\nOpen a dip fund/);
  assert.deepEqual(await told(() => tell.deposit(gotEth(BOTH))), [[BOTH], []]);
  assert.deepEqual(await told(() => tell.dipEvent(fundEvent(601))), [[601], []]);
  assert.deepEqual(await told(() => tell.dipEvent(fundEvent(602))), [[], [602]]);
  assert.deepEqual(await told(() => tell.dipEvent(fundEvent(BOTH))), [[], [BOTH]], 'news of a fund comes from the dip bot');
  const own: DipEvent = { kind: 'crash-stop', coin, spentWei: 1n, percent: 50 };
  assert.deepEqual(await told(() => tell.dipEvent(own)), [[999], []], "INKCOME's own fund: the admin, in the main bot");
  d.refuse(403);
  assert.deepEqual(await told(() => tell.dipEvent(fundEvent(BOTH))), [[BOTH], []], 'blocked the dip bot: the main one tells them');
  await assert.rejects(tell.dipEvent(fundEvent(602)), GrammyError, 'nobody else can: the error goes to the log');
  d.refuse(null);
  assert.deepEqual(await told(() => routeMessages(db, { deposit: mainBot.alerts.deposit, dipEvent: mainBot.dipEvent }, null).dipEvent(fundEvent(BOTH))), [[BOTH], []], 'without a dip bot everything is as before');
  assert.ok(!db.notAnnounced('x').includes(602) && db.notAnnounced('x').includes(BOTH), 'an announcement of the main bot goes to its own users');
  assertValidTelegramHtml(dipDepositText({ eth: 0n, usdc: 2_500_000n }, null));
  ok('messages: each comes from a bot the user has written to, a blocked bot hands over to the other, nothing is told twice');

  // ---------- A dip bot that can't run never stops the main one ----------
  const quiet = [console.error, console.log] as const;
  const log: string[] = [];
  console.error = console.log = (...a: unknown[]) => void log.push(a.join(' '));
  const stub = (...results: (Error | 'run')[]) => {
    let starts = 0;
    let release = () => {};
    const bot = {
      api: { setMyCommands: async () => true }, isRunning: () => true, stop: async () => release(),
      start: async () => {
        const r = results[Math.min(starts++, results.length - 1)];
        if (r !== 'run') throw r;
        await new Promise<void>((done) => (release = done));
      },
    } as unknown as Bot;
    return { bot, starts: () => starts };
  };
  const refused = (code: number) => new GrammyError('x', { ok: false, error_code: code, description: 'no' }, 'getUpdates', {});
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const wrong = stub(refused(401));
  runDipBot(wrong.bot, 5);
  const twice = stub(refused(409), refused(409), 'run');
  const stop = runDipBot(twice.bot, 5);
  const waiting = stub(new Error('network'));
  const stopWaiting = runDipBot(waiting.bot, 60_000);
  await wait(80);
  await Promise.all([stop(), stopWaiting()]);
  await wait(20);
  [console.error, console.log] = quiet;
  assert.equal(wrong.starts(), 1, 'a wrong token is not tried again');
  assert.equal(twice.starts(), 3, 'while an old copy still runs it tries again until it can');
  assert.equal(waiting.starts(), 1, 'a stop ends the waiting too');
  assert.ok(log.some((l) => l.includes('does not accept TELEGRAM_DIP_BOT_TOKEN')));
  ok('a wrong token turns the dip bot off with a line in the log; a conflict is tried again; a stop always works');

  globalThis.fetch = realFetch;
  console.log('\nDip bot self-test passed');
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
