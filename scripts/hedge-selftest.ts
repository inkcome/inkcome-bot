// Checks "price protection" without a chain: the rule for the bet, what gets signed for Nado, how Nado's answers are
// read, the database records, the settings and every Telegram message. Nothing is sent anywhere, except one read-only
// question to Ink: whether Nado's own contract computes the same hash for an order as the bot signs.
// Run: npx tsx scripts/hedge-selftest.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hashTypedData, parseEther, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createBot } from '../src/bot.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db, type HedgeRow } from '../src/db.js';
import { minProtectedEth, plan, type HedgeRules, type HedgeStatus, type HedgeView } from '../src/farm/hedge.js';
import type { LpStatus } from '../src/farm/lp.js';
import { FarmService, type HedgeEvent, type HedgeOffer, type HedgeResult } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmWalletClient } from '../src/farm/types.js';
import { hedgeEventText, hedgeIntroText, hedgeStatusText } from '../src/hedge-screens.js';
import { appendix, HttpNado, isTooSmall, NADO, NadoError, offchainExchangeAbi, orderNonce, refusesAnything, orderTypedData, subaccountName, subaccountOf, toStepsX18 } from '../src/nado/client.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const ok = (msg: string) => console.log(`OK  ${msg}`);
const rules: HedgeRules = { lowMargin: 0.1, restoreMargin: 0.2, slippageBps: 30 };
const view = (v: Partial<HedgeView>): HedgeView => ({ targetEth: 0.1, shortEth: 0, equityUsd: 100, price: 1500, minOrderUsd: 100, sizeStep: 0.001, ...v });
const near = (a: number, b: number, msg: string) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

function testRule() {
  // Opening: the whole bet in one order, rounded down to Nado's step.
  let o = plan(view({ targetEth: 0.1004 }), rules)!;
  near(o.eth, -0.1, 'sells what the position holds');
  assert.deepEqual([o.reduceOnly, o.why], [false, 'follow']);
  // The smallest bet is 1.3 times Nado's smallest order ($130): under that, none.
  assert.equal(plan(view({ targetEth: 0.086 }), rules), null, '$129: no bet');
  assert.ok(plan(view({ targetEth: 0.087 }), rules), '$130.50 is enough');

  // Following: only when the bet is off by at least the smallest order.
  assert.equal(plan(view({ targetEth: 0.169, shortEth: 0.1 }), rules), null, 'off by $103.50: left alone');
  o = plan(view({ targetEth: 0.18, shortEth: 0.1 }), rules)!;
  near(o.eth, -0.08, 'grows');
  assert.equal(o.reduceOnly, false);
  o = plan(view({ targetEth: 0.1, shortEth: 0.2 }), rules)!;
  near(o.eth, 0.1, 'shrinks');
  assert.deepEqual([o.reduceOnly, o.why], [true, 'follow'], 'buying back can only make the bet smaller');
  // A bet that is there is kept down to 1.1 times the smallest order ($110), so it doesn't come and go at the edge…
  assert.equal(plan(view({ targetEth: 0.08, shortEth: 0.087 }), rules), null, 'a position with $120 of ETH keeps its bet');
  assert.equal(plan(view({ targetEth: 0.08, shortEth: 0 }), rules), null, 'but gets no new one');
  // …and under that it ends, in one order for all of it.
  o = plan(view({ targetEth: 0.073, shortEth: 0.1 }), rules)!;
  near(o.eth, 0.1, 'ends, although the position still holds $109.50 of ETH');
  assert.deepEqual([o.reduceOnly, o.why], [true, 'end']);
  // Back and forth across the edge: one bet placed, one ended, not one per look.
  let [edge, orders] = [0, 0];
  for (const target of [0.0865, 0.0875, 0.0865, 0.0875, 0.08, 0.0875, 0.074, 0.0725, 0.0865, 0.0725, 0.0875]) {
    const step = plan(view({ targetEth: target, shortEth: edge }), rules);
    if (step) [edge, orders] = [Math.round((edge - step.eth) * 1000) / 1000, orders + 1];
  }
  assert.deepEqual([orders, edge], [3, 0.087], 'placed, ended once it was well under, placed again');
  // Also when what is left of the bet is itself under the smallest order: the executor then makes it big enough first.
  o = plan(view({ targetEth: 0, shortEth: 0.05 }), rules)!;
  near(o.eth, 0.05, 'a rest of $75');
  assert.equal(plan(view({ targetEth: 0, shortEth: 0 }), rules), null);
  assert.equal(plan(view({ targetEth: 0.0004, shortEth: 0.0004 }), rules), null);

  // The cushion: the bet is never made bigger than it carries…
  o = plan(view({ targetEth: 1, equityUsd: 60 }), rules)!;
  near(o.eth, -0.2, '$60 carries a $300 bet');
  assert.equal(plan(view({ targetEth: 1, shortEth: 0.2, equityUsd: 60 }), rules), null, 'and no further');
  assert.equal(plan(view({ targetEth: 1, shortEth: 0, equityUsd: 25 }), rules), null, 'a cushion too small for the smallest bet');
  // …and is cut when the cushion has become thin, back to where it is a fifth of the bet.
  assert.equal(plan(view({ targetEth: 0.2, shortEth: 0.2, equityUsd: 31 }), rules), null, '10.3% of the bet: still fine');
  o = plan(view({ targetEth: 0.2, shortEth: 0.2, equityUsd: 29 }), rules)!;
  near(o.eth, 0.104, 'cut to what $29 carries');
  assert.deepEqual([o.reduceOnly, o.why], [true, 'thin']);
  // What a thin cushion still carries is under the smallest bet: the bet ends. It can always be cut, down to nothing.
  o = plan(view({ targetEth: 0.15, shortEth: 0.15, equityUsd: 22 }), rules)!;
  near(o.eth, 0.15, '$22 carries $110, which is no bet');
  assert.equal(o.why, 'thin');
  for (let bet = 0.087; bet < 1; bet += 0.013) {
    const cut = plan(view({ targetEth: bet, shortEth: bet, equityUsd: bet * 1500 * 0.099 }), rules);
    assert.ok(cut && cut.eth * 1500 >= 100 && cut.why === 'thin', `a thin cushion under a bet of ${bet.toFixed(3)} ETH is always cut by a valid order`);
  }
  // A thin cushion and a position that wants even less: plain following.
  o = plan(view({ targetEth: 0.09, shortEth: 0.2, equityUsd: 29 }), rules)!;
  near(o.eth, 0.11, 'the smaller of the two');
  assert.equal(o.why, 'follow');
  // Nothing left of the cushion: the bet ends.
  o = plan(view({ targetEth: 0.2, shortEth: 0.2, equityUsd: -5 }), rules)!;
  near(o.eth, 0.2, 'all of it');
  assert.equal(o.why, 'thin');
  // A long position is never the bot's: it is sold back to the bet the position needs.
  o = plan(view({ targetEth: 0.1, shortEth: -0.1 }), rules)!;
  near(o.eth, -0.2, 'sells through zero');
  assert.equal(o.reduceOnly, false);
  // Broken numbers from Nado never become an order.
  assert.equal(plan(view({ price: 0 }), rules), null);
  assert.equal(plan(view({ sizeStep: 0 }), rules), null);

  // Many made-up moves at one price: the bet is nothing or at least the smallest bet, every change is a valid
  // order, and it is never further from the position than one smallest order (or one smallest bet, when it is nothing).
  let [short, seed] = [0, 7];
  const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  for (let i = 0; i < 5000; i++) {
    const v = view({ targetEth: rand() * 0.4, shortEth: short, equityUsd: 500, price: 1500 });
    const order = plan(v, rules);
    if (order) {
      assert.ok(Math.abs(order.eth) * v.price >= v.minOrderUsd, 'never an order under the minimum');
      short = Math.round((short - order.eth) * 1000) / 1000;
    }
    assert.ok(short === 0 || short * v.price >= 110, `a bet of $${(short * v.price).toFixed(0)}`);
    assert.ok(Math.abs(short - v.targetEth) * v.price <= (short === 0 ? 130 : 105) + 1.5, `off by $${(Math.abs(short - v.targetEth) * v.price).toFixed(0)}`);
  }
  near(minProtectedEth({ minOrderUsd: 100, price: 1500 }), (100 * 1.3 * 1.15) / 1500, 'the smallest position');
  ok('the rule: opens, follows in steps of the smallest order, is nothing or a bet that can be closed, stays within the cushion, always cuts a thin one');
}

async function testSigning() {
  const address: Address = '0x296629Ef20ea73B925B088F72dc16CbCc48E93fC';
  assert.equal(subaccountName(), '0x696e6b636f6d650000000000', '"inkcome", 12 bytes');
  assert.equal(subaccountOf(address), `${address}696e6b636f6d650000000000`);
  assert.equal(appendix(false), 513n, 'version 1, fill now or drop');
  assert.equal(appendix(true), 2561n, 'the same, only ever smaller');
  const nonce = orderNonce(1_800_000_000_000, 77);
  assert.equal(nonce >> 20n, 1_800_000_060_000n, 'Nado may take the order for a minute');
  assert.equal(nonce & 0xfffffn, 77n);
  assert.equal(toStepsX18(0.1234567, 0.001), 123_000_000_000_000_000n);
  assert.equal(toStepsX18(-0.1239, 0.001), -123_000_000_000_000_000n, 'toward zero, so never more than asked');
  assert.equal(toStepsX18(0.07, 0.001), 70_000_000_000_000_000n, 'no rounding error on an exact step');
  assert.equal(toStepsX18(0.0004, 0.001), 0n);

  // The hash the bot signs is the hash Nado's contract on Ink computes for the same order.
  const order = { sender: subaccountOf(address), priceX18: 1500n * 10n ** 18n, amount: -(10n ** 17n), expiration: 4294967295n, nonce, appendix: appendix(true) };
  const mine = hashTypedData(orderTypedData(NADO.ETH_PERP, order));
  const pub = makePublicClient(process.env.INK_RPC_URL || undefined);
  const theirs = await pub.readContract({ address: NADO.OFFCHAIN_EXCHANGE, abi: offchainExchangeAbi, functionName: 'getDigest', args: [NADO.ETH_PERP, order] });
  assert.equal(mine, theirs, "the bot's order hash differs from the one Nado's contract computes");
  ok("signing: account name, order flags, nonce, sizes, and the same order hash as Nado's contract on Ink");
}

async function testHttp() {
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = { account, signTypedData: (args: Parameters<typeof account.signTypedData>[0]) => account.signTypedData(args) } as unknown as FarmWalletClient;
  const steps = { sizeStep: 0.001, priceStep: 0.01 };
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  let answer: (body: Record<string, unknown>) => unknown = () => ({});
  const nado = new HttpNado({ gateway: 'https://nado.test/v1', chainId: 57073, endpoint: NADO.ENDPOINT }, (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, headers: init.headers as Record<string, string> });
    const res = answer(body);
    return new Response(typeof res === 'string' ? res : JSON.stringify(res), { status: 200 });
  }) as typeof fetch);
  const x18 = (n: number) => String(BigInt(Math.round(n * 1e6)) * 10n ** 12n);
  const info = (o: { exists?: boolean; usdt0?: number; perp?: number; healths?: number[] }) => ({
    status: 'success',
    data: {
      exists: o.exists ?? true,
      healths: (o.healths ?? [80, 90, 100]).map((h) => ({ health: x18(h) })),
      spot_balances: [{ product_id: 0, balance: { amount: x18(o.usdt0 ?? 100) } }, { product_id: 3, balance: { amount: '0' } }],
      perp_balances: [{ product_id: 2, balance: { amount: x18(5) } }, { product_id: 4, balance: { amount: x18(o.perp ?? -0.123) } }],
      perp_products: [{ product_id: 4, oracle_price_x18: x18(1574.69), book_info: { size_increment: x18(0.001), price_increment_x18: x18(0.01), min_size: x18(100) } }],
    },
  });

  answer = () => info({});
  const a = await nado.account(account.address);
  assert.deepEqual([a.exists, a.usdt0, a.shortEth, a.equityUsd, a.untilLiquidationUsd, a.minOrderUsd, a.sizeStep, a.priceStep], [true, 100, 0.123, 100, 90, 100, 0.001, 0.01]);
  assert.equal(a.price, 1574.69, "Nado's reference price");
  assert.equal(JSON.stringify(calls[0].body), JSON.stringify({ type: 'subaccount_info', subaccount: subaccountOf(account.address) }));
  assert.equal(calls[0].url, 'https://nado.test/v1/query');
  assert.match(calls[0].headers['Accept-Encoding'], /gzip/, 'Nado refuses requests without it');
  answer = () => info({ exists: false, usdt0: 0, perp: 0, healths: [0, 0, 0] });
  assert.deepEqual([(await nado.account(account.address)).exists, (await nado.account(account.address)).shortEth], [false, 0], 'an account that was never used');
  answer = () => ({ status: 'success', data: { exists: true, healths: [], spot_balances: [], perp_balances: [], perp_products: [] } });
  await assert.rejects(nado.account(account.address), /ETH market/, 'no ETH market in the answer');

  answer = () => ({ status: 'success', data: { product_id: 4, bid_x18: x18(1574.77), ask_x18: x18(1574.78) } });
  assert.deepEqual(await nado.book(), { bid: 1574.77, ask: 1574.78 });
  answer = () => ({ status: 'success', data: { product_id: 4, bid_x18: '0', ask_x18: x18(1574.78) } });
  await assert.rejects(nado.book(), /no usable prices/, 'an empty book');

  // An order: signed by the wallet, for the bot's compartment, in whole steps and whole cents.
  calls.length = 0;
  answer = () => ({ status: 'success', data: { digest: '0x' } });
  await nado.order(wallet, account.address, -0.1239, 1570.004, false, steps);
  const sent = calls[0].body.place_order as { product_id: number; order: Record<string, string>; signature: `0x${string}` };
  assert.equal(calls[0].url, 'https://nado.test/v1/execute');
  assert.equal(sent.product_id, 4);
  assert.deepEqual([sent.order.sender, sent.order.amount, sent.order.priceX18, sent.order.appendix], [subaccountOf(account.address), '-123000000000000000', '1570000000000000000000', '513']);
  const typed = orderTypedData(4, { sender: sent.order.sender as `0x${string}`, priceX18: BigInt(sent.order.priceX18), amount: BigInt(sent.order.amount), expiration: BigInt(sent.order.expiration), nonce: BigInt(sent.order.nonce), appendix: BigInt(sent.order.appendix) });
  const { verifyTypedData } = await import('viem');
  assert.ok(await verifyTypedData({ address: account.address, ...typed, signature: sent.signature }), 'signed by the wallet, over exactly what was sent');
  await nado.order(wallet, account.address, 0.2, 1580, true, steps);
  assert.equal((calls[1].body.place_order as typeof sent).order.appendix, '2561');
  await nado.order(wallet, account.address, 0.0004, 1580, true, steps);
  assert.equal(calls.length, 2, 'less than one step is no order');
  // Sizes and prices go in the steps Nado names, whatever they are.
  await nado.order(wallet, account.address, -0.12345, 1570.126, false, { sizeStep: 0.0001, priceStep: 0.05 });
  const fine = (calls[2].body.place_order as typeof sent).order;
  assert.deepEqual([fine.amount, fine.priceX18], ['-123400000000000000', '1570150000000000000000']);
  await assert.rejects(nado.order(wallet, account.address, -0.1, 1570, false, { sizeStep: 0, priceStep: 0.01 }), /no order steps/);
  calls.length = 2;

  // Nado's refusals keep their number, so the bot can tell "too small" from the rest.
  answer = () => ({ status: 'failure', error: 'Invalid order size: too small', error_code: 2094 });
  const small = await nado.order(wallet, account.address, -0.01, 1570, false, steps).catch((e) => e);
  assert.ok(small instanceof NadoError && isTooSmall(small) && /too small/.test(small.message));
  answer = () => ({ status: 'failure', error: 'Insufficient account health.', error_code: 2006 });
  assert.equal(isTooSmall(await nado.order(wallet, account.address, -0.1, 1570, false, steps).catch((e) => e)), false);
  answer = () => '<html>502 Bad Gateway</html>';
  await assert.rejects(nado.account(account.address), /Nado answered 200: <html>502/, 'an answer that is no JSON');

  // Taking money out: Nado counts with 18 decimals, USDT0 has 6.
  answer = () => ({ status: 'success', data: { max_withdrawable: x18(79.123456) } });
  assert.equal(await nado.withdrawable(account.address), 79_123_456n);
  assert.equal(calls.at(-1)!.body.spot_leverage, 'false', 'never more than is there: no borrowing');
  calls.length = 0;
  answer = (b) => (b.type === 'nonces' ? { status: 'success', data: { tx_nonce: '7', order_nonce: '1' } } : { status: 'success' });
  assert.equal(await nado.txNonce(account.address), 7, "Nado's count of this wallet's accepted requests");
  await nado.withdraw(wallet, account.address, 79_123_456n, 7);
  const w = calls[1].body.withdraw_collateral as { tx: Record<string, unknown>; signature: `0x${string}` };
  assert.deepEqual(w.tx, { sender: subaccountOf(account.address), productId: 0, amount: '79123456', nonce: '7' });
  assert.ok(await verifyTypedData({
    address: account.address, domain: { name: 'Nado', version: '0.0.1', chainId: 57073, verifyingContract: NADO.ENDPOINT },
    types: { WithdrawCollateral: [{ name: 'sender', type: 'bytes32' }, { name: 'productId', type: 'uint32' }, { name: 'amount', type: 'uint128' }, { name: 'nonce', type: 'uint64' }] },
    primaryType: 'WithdrawCollateral', message: { sender: subaccountOf(account.address), productId: 0, amount: 79_123_456n, nonce: 7n }, signature: w.signature,
  }), 'the withdrawal is signed by the wallet, for Nado\'s Endpoint');
  ok('requests to Nado: account, prices, orders, refusals, withdrawals, each signed by the wallet');
}

function testRecords() {
  const db = new Db(':memory:');
  for (const tgId of [1, 2]) db.insertUser({ tgId, walletId: `w${tgId}`, address: `0x${String(tgId).padStart(40, '0')}` as Address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const id = db.createHedge({ tgId: 1, marginWei: 5n * 10n ** 16n, baseWeth: 3n, baseUsdt0: 4n });
  assert.throws(() => db.createHedge({ tgId: 1, marginWei: 1n, baseWeth: 0n, baseUsdt0: 0n }), /UNIQUE/, 'one at a time per user');
  const other = db.createHedge({ tgId: 2, marginWei: 1n, baseWeth: 0n, baseUsdt0: 0n });
  let row = db.getHedge(id)!;
  assert.deepEqual(
    [row.step, row.marginWei, row.marginUsdt0, row.baseWeth, row.baseUsdt0, row.nadoBaseUsdt0, row.depositedAt, row.creditedAt, row.expectUsdt0, row.requestedAt, row.trades, row.reducedAt, row.lateTold, row.sellTries, row.closedAt, row.returnedUsdt0],
    ['funding', 5n * 10n ** 16n, 0n, 3n, 4n, 0n, null, null, 0n, null, 0, null, false, 0, null, null],
  );
  db.updateHedge(id, { step: 'withdrawing', marginUsdt0: 79_000_000n, depositedAt: 5, creditedAt: 6, expectUsdt0: 78_000_000n, requestedAt: 9, requestNonce: 4, trades: 3, reducedAt: 8, lateTold: true, sellTries: 2 });
  row = db.getHedge(id)!;
  assert.deepEqual([row.creditedAt, row.requestNonce], [6, 4]);
  assert.deepEqual([row.step, row.marginUsdt0, row.depositedAt, row.expectUsdt0, row.requestedAt, row.trades, row.reducedAt, row.lateTold, row.sellTries], ['withdrawing', 79_000_000n, 5, 78_000_000n, 9, 3, 8, true, 2]);
  db.updateHedge(id, {});
  assert.deepEqual(db.currentHedges().map((h) => h.id), [id, other]);
  db.updateHedge(id, { closedAt: 10, returnedUsdt0: 77_000_000n });
  assert.equal(db.currentHedge(1), null, 'a closed one is history');
  assert.equal(db.getHedge(id)!.returnedUsdt0, 77_000_000n);
  const next = db.createHedge({ tgId: 1, marginWei: 1n, baseWeth: 0n, baseUsdt0: 0n, nadoBaseUsdt0: 7_000_000n });
  assert.ok(next > other, 'and the next one can start');
  assert.equal(db.getHedge(next)!.nadoBaseUsdt0, 7_000_000n, 'what was on Nado before it is written down');

  // Settings: nothing has to be set (or it may be left empty), then only the admin can switch protection on.
  // Whatever .env on this computer says is left out here. Numbers that make no sense stop the start.
  const names = ['HEDGE_ENABLED', 'HEDGE_MARGIN_PERCENT', 'HEDGE_LOW_MARGIN_PERCENT', 'HEDGE_RESTORE_MARGIN_PERCENT', 'HEDGE_SLIPPAGE_BPS'];
  const empty = Object.fromEntries(names.map((k) => [k, '']));
  const code = `import('./src/config.js').then((m) => { ${'for (const k of JSON.parse(process.env.UNSET)) delete process.env[k]; '}const c = m.loadConfig(); console.log('STARTED', ${names.map((k) => `c.${k}`).join(', ')}); })`;
  const tryStart = (env: Record<string, string>, unset: string[] = []) => spawnSync('npx', ['tsx', '-e', code], { encoding: 'utf8', env: { ...process.env, ...empty, ...env, UNSET: JSON.stringify(unset) } });
  for (const [what, r] of [['not set', tryStart({}, names)], ['left empty', tryStart({})]] as const) assert.match(r.stdout, /STARTED admin 25 10 20 30/, `${what}: ${r.stderr.slice(0, 300)}`);
  assert.match(tryStart({ HEDGE_ENABLED: 'on', HEDGE_MARGIN_PERCENT: '40' }).stdout, /STARTED on 40 10 20 30/);
  assert.match(tryStart({ HEDGE_ENABLED: 'off' }).stdout, /STARTED off/);
  for (const [bad, name] of [[{ HEDGE_ENABLED: 'yes' }, 'HEDGE_ENABLED'], [{ HEDGE_MARGIN_PERCENT: '5' }, 'HEDGE_MARGIN_PERCENT'], [{ HEDGE_RESTORE_MARGIN_PERCENT: '10' }, 'HEDGE_RESTORE_MARGIN_PERCENT']] as const) {
    const r = tryStart(bad);
    assert.ok(r.status !== 0 && !r.stdout.includes('STARTED') && r.stderr.includes(name), `${JSON.stringify(bad)} must stop the start and name ${name}: ${r.stderr.slice(0, 200)}`);
  }

  // Which of Nado's refusals mean "nothing from this bot", and which are only about one order.
  for (const code of [1000, 1002, 1003, 1004, 2021, 2028, 2068, null]) assert.ok(refusesAnything(new NadoError('x', code)), `${code}`);
  for (const code of [2006, 2024, 2064, 2094]) assert.ok(!refusesAnything(new NadoError('x', code)), `${code}`);
  assert.ok(refusesAnything(new Error('fetch failed')), 'and so does not reaching it');
  ok('records: one protection per user, every field kept, closed ones are history; settings');
}

function testTexts() {
  const user = { tgId: 1 } as HedgeEvent['user'];
  const offer: HedgeOffer = { blocked: null, marginWei: 5n * 10n ** 16n, freeWei: 10n ** 17n, betEth: 0.1234, minBetEth: 0.0997, ethUsd: 1574.5 };
  const cfg = { HEDGE_MARGIN_PERCENT: 25 };
  const row = (patch: Partial<HedgeRow>): HedgeRow => ({
    id: 1, tgId: 1, step: 'open', marginWei: 5n * 10n ** 16n, marginUsdt0: 79_000_000n, baseWeth: 0n, baseUsdt0: 0n, nadoBaseUsdt0: 0n, depositedAt: 1, creditedAt: 1, expectUsdt0: 78_100_000n, requestedAt: 2, requestNonce: 0,
    trades: 3, reducedAt: null, missingSince: null, lateTold: false, sellTries: 0, openedAt: 1, closedAt: null, returnedUsdt0: null, ...patch,
  });
  const status = (patch: Partial<HedgeStatus>, r: Partial<HedgeRow> = {}): HedgeStatus => ({ row: row(r), shortEth: 0.123, equityUsd: 81.5, marginShare: 0.42, price: 1574.5, ...patch });
  const lines = () => '• <a href="https://x/0xab">Nado: deposit USDT0</a>';
  const event = (kind: HedgeEvent['kind'], usd?: number, results: HedgeEvent['results'] = []): HedgeEvent => ({ user, kind, usd, note: 'a < b & "c"', results });
  const texts = [
    hedgeIntroText(offer, cfg), hedgeIntroText({ ...offer, blocked: 'position' }, cfg), hedgeIntroText({ ...offer, blocked: 'small' }, cfg), hedgeIntroText({ ...offer, blocked: 'eth', freeWei: 1n }, cfg),
    hedgeStatusText(status({})), hedgeStatusText(status({ marginShare: 0.12 })), hedgeStatusText(status({ shortEth: 0, marginShare: null })), hedgeStatusText(status({ equityUsd: -3 })),
    ...(['funding', 'closing', 'withdrawing'] as const).map((step) => hedgeStatusText(status({}, { step }))),
    ...(['on', 'cancelled', 'thin', 'off', 'unseen', 'failed'] as const).map((k) => hedgeEventText(event(k, 78.1, [{ action: 'x', costWei: 1n, dryRun: false }]), lines)),
    hedgeEventText({ ...event('thin'), ended: true }, lines), hedgeStatusText(status({ shortEth: 0, marginShare: null }, { reducedAt: 5 })),
    hedgeEventText(event('off', 0), lines), hedgeEventText({ user, kind: 'on', results: [] }, lines),
  ];
  for (const t of texts) {
    assertValidTelegramHtml(t);
    assert.ok(!/undefined|NaN|null|Infinity/.test(t), t);
    assert.ok(t.length < 4096);
  }
  assert.match(hedgeIntroText({ ...offer, blocked: 'small' }, cfg), /about \$\d+0 or more/, 'says how big a position has to be');
  assert.match(hedgeStatusText(status({ marginShare: 0.12 })), /getting thin/);
  assert.doesNotMatch(hedgeStatusText(status({})), /getting thin/);
  assert.match(hedgeStatusText(status({ equityUsd: -3 })), /Cushion on Nado: <b>\$0<\/b>/, 'a cushion is never shown below zero');
  ok('messages: every screen and event is valid Telegram text, also with awkward characters');
}

/** Presses the buttons of the real bot, with a stand-in for the wallet, the chain and Nado. */
async function testButtons() {
  const db = new Db(':memory:');
  for (const tgId of [1, 2]) db.insertUser({ tgId, walletId: `w${tgId}`, address: `0x${String(tgId).padStart(40, '0')}` as Address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const cfg = { ...loadConfig(), DRY_RUN: false, LP_ENABLED: 'on' as const, HEDGE_ENABLED: 'admin' as const, HEDGE_MARGIN_PERCENT: 25, ADMIN_TELEGRAM_ID: 1 };
  const farm = new FarmService(cfg, db);
  const position: LpStatus = {
    row: { id: 1, tgId: 1, step: 'open', tokenId: 7n, tickLower: 0, tickUpper: 100, depositWei: parseEther('0.4'), entryPrice: 1570, baseWeth: 0n, baseUsdt0: 0n, exitFeesWei: 0n, holdbackWei: 0n, feesWei: 0n, moves: 0, outSince: null, missingSince: null, openedAt: 1, closedAt: null, returnedWei: null },
    valueWei: parseEther('0.4'), waitingFeesWei: 0n, heldWei: parseEther('0.4'), earning: true, usdPerEth: 1570, rangeUsd: { low: 1350, high: 1800 },
  };
  const offer: HedgeOffer = { blocked: null, marginWei: parseEther('0.1'), freeWei: parseEther('0.5'), betEth: 0.185, minBetEth: 0.095, ethUsd: 1570 };
  const row = (step: HedgeRow['step']): HedgeRow => ({
    id: 1, tgId: 1, step, marginWei: parseEther('0.1'), marginUsdt0: 157_000_000n, baseWeth: 0n, baseUsdt0: 0n, nadoBaseUsdt0: 0n, depositedAt: 1, creditedAt: 1, expectUsdt0: 156_000_000n, requestedAt: 2, requestNonce: 0,
    trades: 1, reducedAt: null, missingSince: null, lateTold: false, sellTries: 0, openedAt: 1, closedAt: null, returnedUsdt0: null,
  });
  let current: HedgeStatus | null = null;
  let [fail, nadoDown, blocked] = [false, false, null as HedgeOffer['blocked']];
  const calls: string[] = [];
  Object.assign(farm, {
    prices: async () => ({ eth: 1570, stable: 1 }),
    portfolio: async () => ({ eth: parseEther('0.5'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 0n, tydroUsdc: 0n }),
    lpStatus: async () => position,
    hedgeOffer: async () => ({ ...offer, blocked }),
    hedgeStatus: async () => { if (nadoDown) throw new Error('Nado answered 503: a < b'); return current; },
    hedgeOn: async (): Promise<HedgeResult> => { calls.push('on'); if (fail) throw new Error('x < y'); current = { row: row('open'), shortEth: 0.185, equityUsd: 157, marginShare: 0.54, price: 1570 }; return { results: [], note: { kind: 'on', usd: 157 } }; },
    hedgeOff: async (): Promise<HedgeResult> => { calls.push('off'); if (fail) throw new Error('x < y'); current = { row: row('withdrawing'), shortEth: 0, equityUsd: 0, marginShare: null, price: 1570 }; return { results: [], note: { kind: 'requested', usd: 156 } }; },
  });
  const { bot, hedgeEvent, finished } = createBot(cfg, db, farm, { restart: async () => {} });
  const sent: { to: number; text: string; buttons: string[] }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as { chat_id?: number; text?: string; reply_markup?: { inline_keyboard: { callback_data?: string }[][] } };
    if (method === 'sendMessage' || method === 'editMessageText') sent.push({ to: p.chat_id!, text: p.text!, buttons: (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data!) });
    if (method === 'getMe') return { ok: true, result: { id: 9, is_bot: true, first_name: 'T', username: 'test_bot' } } as never;
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: 0, type: 'private' } } } as never;
  });
  await bot.init();
  let n = 1;
  const press = async (id: number, data: string) => {
    sent.length = 0;
    await bot.handleUpdate({ update_id: n++, callback_query: { id: String(n), from: { id, is_bot: false, first_name: 'U' }, chat_instance: 'c', data, message: { message_id: n, date: 1, chat: { id, type: 'private', first_name: 'U' }, text: 'x' } } } as never);
    await finished();
    for (const m of sent) assertValidTelegramHtml(m.text);
    return sent.at(-1)!;
  };

  // Who sees the switch: the admin, on the screen of the position.
  assert.deepEqual((await press(1, 'm:lp')).buttons, ['lp:show', 'lp:close', 'hg:show']);
  assert.deepEqual((await press(2, 'm:lp')).buttons, ['lp:show', 'lp:close'], 'other users do not see it');
  assert.match((await press(2, 'hg:show')).text, /can't be switched on/, 'and an old button does not get around it');
  assert.doesNotMatch((await press(1, 'm:lp')).text, /Price protection/, 'nothing about protection while there is none');

  // Switching on: the explanation first, then a confirmation that expires and works once.
  const intro = await press(1, 'hg:show');
  assert.deepEqual(intro.buttons, ['hg:go', 'lp:show']);
  assert.match(intro.text, /What you give up[\s\S]*Cushion: 0\.1 ETH \(\$157\.00\)[\s\S]*against 0\.185 ETH/);
  assert.match((await press(1, 'lp:show')).text, /Yield farming/);
  blocked = 'small';
  assert.deepEqual((await press(1, 'hg:show')).buttons, ['lp:show'], 'no button when it is not possible');
  assert.match((await press(1, 'hg:go')).text, /expired/, 'and an earlier confirmation no longer counts');
  blocked = null;
  assert.match((await press(1, 'hg:go')).text, /expired/, 'nothing happens without reading the explanation first');
  assert.deepEqual(calls, []);
  await press(1, 'hg:show');
  fail = true;
  assert.match((await press(1, 'hg:go')).text, /x &lt; y[\s\S]*Nothing went to Nado/);
  // The same failure after a record was made (the deposit may have gone out), with Nado unreachable: no "nothing went".
  await press(1, 'hg:show');
  const stuck = db.createHedge({ tgId: 1, marginWei: 1n, baseWeth: 0n, baseUsdt0: 0n });
  nadoDown = true;
  const stopped = (await press(1, 'hg:go')).text;
  assert.match(stopped, /x &lt; y[\s\S]*finishes this or cancels it/);
  assert.doesNotMatch(stopped, /Nothing went to Nado/);
  nadoDown = false;
  db.updateHedge(stuck, { closedAt: 1 });
  fail = false;
  assert.match((await press(1, 'hg:go')).text, /expired/, 'a failed try needs a new confirmation');
  await press(1, 'hg:show');
  assert.match((await press(1, 'hg:go')).text, /Price protection is on[\s\S]*\$157\.00 went to Nado/);
  assert.match((await press(1, 'hg:go')).text, /expired/, 'a second tap does not switch on twice');
  assert.deepEqual(calls, ['on', 'on', 'on']);

  // On: shown with the position, and it can be switched off after a confirmation.
  assert.match((await press(1, 'm:lp')).text, /Yield farming[\s\S]*Price protection is on[\s\S]*0\.185 ETH[\s\S]*\$157\.00/);
  assert.deepEqual((await press(1, 'hg:show')).buttons, ['hg:off', 'lp:show']);
  assert.deepEqual((await press(1, 'hg:off')).buttons, ['hg:offgo', 'lp:show']);
  // A switching-off that fails: what the user is told next depends on how far it got, by the bot's own records.
  fail = true;
  const ending = db.createHedge({ tgId: 1, marginWei: 1n, baseWeth: 0n, baseUsdt0: 0n });
  db.updateHedge(ending, { step: 'open' });
  assert.match((await press(1, 'hg:offgo')).text, /Switching off stopped[\s\S]*x &lt; y[\s\S]*Protection is still on/, 'it never started to end: nothing retries by itself');
  db.updateHedge(ending, { step: 'closing' });
  assert.match((await press(1, 'hg:offgo')).text, /Switching off stopped[\s\S]*x &lt; y[\s\S]*keeps trying/);
  db.updateHedge(ending, { closedAt: 1 });
  assert.match((await press(1, 'hg:offgo')).text, /Switching off stopped[\s\S]*nothing to switch off/);
  fail = false;
  assert.match((await press(1, 'hg:offgo')).text, /bet is ended[\s\S]*\$156\.00 is on its way back/);
  assert.match((await press(1, 'm:lp')).text, /Price protection is off[\s\S]*on its way back from Nado/);
  assert.deepEqual((await press(1, 'hg:show')).buttons, ['lp:show'], 'nothing to press while the cushion is on its way');
  current = { ...current!, row: row('closing') };
  assert.deepEqual((await press(1, 'hg:show')).buttons, ['hg:off', 'lp:show'], 'a switching-off that got stuck can be tried again');

  // Nado can't be read: the position is still shown, and the protection screen says so.
  nadoDown = true;
  const shown = await press(1, 'm:lp');
  assert.match(shown.text, /Yield farming[\s\S]*Price protection can't be read right now/);
  assert.ok(shown.buttons.includes('lp:close'), 'the position can still be closed');
  assert.match((await press(1, 'hg:show')).text, /can't be read right now: Nado answered 503: a &lt; b/);
  nadoDown = false;

  // What the watcher reports reaches the user as a message with a way back to the position.
  for (const kind of ['on', 'cancelled', 'thin', 'off', 'unseen', 'failed'] as const) {
    sent.length = 0;
    await hedgeEvent({ user: db.getUser(1)!, kind, usd: 12.5, note: 'a < b', results: [] });
    await finished();
    assert.deepEqual([sent.length, sent[0].to, sent[0].buttons], [1, 1, ['m:lp']], kind);
    assertValidTelegramHtml(sent[0].text);
  }
  ok('buttons: only for who may, explanation and confirmation before switching on, no double tap, switching off, Nado unreadable, messages from the watcher');
}

async function main() {
  testRule();
  await testSigning();
  await testHttp();
  testRecords();
  testTexts();
  await testButtons();
  console.log('\nPrice protection self-test passed');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
