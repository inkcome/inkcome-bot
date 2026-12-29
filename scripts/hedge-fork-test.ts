// "Price protection" end to end on a local fork of Ink mainnet (no real funds).
// Everything on the chain is real: the position on Aero, the swap of the cushion, the deposit into Nado's contract.
// Nado's order matching runs on Nado's own server, so that part is a stand-in: scripts/lib/fake-nado.ts.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) FORK_RPC_URL=http://127.0.0.1:8545 npx tsx scripts/hedge-fork-test.ts
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, http, keccak256, parseEther, toHex, type Address } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { hedgeTiming } from '../src/farm/hedge.js';
import { ethInPosition, readPool, usdPerEth } from '../src/farm/lp.js';
import { FarmService, LP_OUT_BEFORE_MOVE_MS, type HedgeEvent } from '../src/farm/service.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
import { FakeNado } from './lib/fake-nado.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { marketTools, WHALE } from './lib/market.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100; // the fork mines instantly
const { anvil, sendAs } = forkTools(pub);
const { setUpWhale, movePrice } = marketTools(pub);
const began = Date.now();
const ok = (msg: string) => console.log(`OK  ${msg} (${Math.round((Date.now() - began) / 1000)}s)`);
let keys = 0;
const testKey = () => keccak256(toHex(`price protection test account ${keys++}`));
const TREASURY = privateKeyToAccount(testKey()).address;
/** About $630: its ETH is well above Nado's smallest bet, also after the bet has been cut once. */
const DEPOSIT = parseEther('0.4');
const MIN = 60_000;
const token = (t: Address, who: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const price = async () => usdPerEth(await readPool({ pub }));
let startBlock = 0n;

interface Fault { at: number; after: boolean; sent: number }
interface TestUser { account: PrivateKeyAccount; db: Db; farm: FarmService; nado: FakeNado; fault: Fault | null; u: () => ReturnType<Db['getUser']> & object }

const base = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, gasReserveWei: parseEther('0.0005'), swapFeePpm: 0n, feeAddress: TREASURY,
  LP_ENABLED: 'on', LP_FEE_PERCENT: 10, LP_MIN_USD: 50, LP_MAX_USD: 1000, LP_TOTAL_USD: 25_000, LP_RANGE_PERCENT: 15,
  HEDGE_ENABLED: 'on', HEDGE_MARGIN_PERCENT: 25, HEDGE_LOW_MARGIN_PERCENT: 10, HEDGE_RESTORE_MARGIN_PERCENT: 20, HEDGE_SLIPPAGE_BPS: 30, ADMIN_TELEGRAM_ID: 1,
} as const;
type Overrides = { HEDGE_ENABLED?: 'off' | 'admin' | 'on'; DRY_RUN?: boolean; ADMIN_TELEGRAM_ID?: number };

async function newUser(cfg: Overrides = {}, balance = '1'): Promise<TestUser> {
  const account = privateKeyToAccount(testKey());
  await anvil('anvil_setBalance', [account.address, toHex(parseEther(balance))]);
  const db = new Db(':memory:');
  db.insertUser({ tgId: 1, walletId: 'w', address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const farm = new FarmService({ ...base, ...cfg }, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const nado = new FakeNado(pub, startBlock, await price());
  farm.useNado(nado);
  const real = createWalletClient({ account, chain: ink, transport: http(RPC) });
  const t: TestUser = { account, db, farm, nado, fault: null, u: () => db.getUser(1)! };
  // Stops the bot at one transaction: before it is sent, or right after it landed (as if the bot was killed there).
  const wallet = Object.assign(Object.create(real), {
    sendTransaction: async (args: Parameters<typeof real.sendTransaction>[0]) => {
      const f = t.fault;
      const hit = f !== null && ++f.sent === f.at;
      if (hit && !f.after) throw new Error('test stop: nonce too low');
      const hash = await real.sendTransaction(args);
      if (hit) {
        await pub.waitForTransactionReceipt({ hash });
        throw new Error('test stop: already known');
      }
      return hash;
    },
  }) as typeof real;
  const ctxFor = farm.ctxFor.bind(farm);
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet, slippageBps: 100, fetchRewards: async () => ({ usdc: null, points: null }) });
  farm.prices = async () => ({ eth: await price(), stable: 1 });
  return t;
}

/** A user with an open position. */
async function withPosition(cfg: Overrides = {}, balance = '1', deposit = DEPOSIT): Promise<TestUser> {
  const t = await newUser(cfg, balance);
  await t.farm.openLp(t.u(), deposit);
  assert.equal(t.db.currentLp(1)!.step, 'open');
  return t;
}
const protectedUser = async () => {
  const t = await withPosition();
  assert.equal((await t.farm.hedgeOn(t.u())).note?.kind, 'on');
  return t;
};

const actions = (r: { results: { action: string }[] }) => r.results.map((x) => x.action);
const kinds = (events: HedgeEvent[]) => events.map((e) => e.kind);
const inside = async (t: TestUser) => (await ethInPosition({ pub }, t.db.currentLp(1)!)).eth;
const bet = async (t: TestUser) => (await t.nado.account(t.account.address)).shortEth;
const wallet = async (t: TestUser) => ({ eth: await pub.getBalance({ address: t.account.address }), weth: await token(ADDR.WETH, t.account.address), usdt0: await token(ADDR.USDT0, t.account.address) });
/** Nado pays out: the stand-in says how much, a whale sends the real USDT0. */
async function deliver(t: TestUser): Promise<bigint> {
  const amount = t.nado.delivered(t.account.address);
  if (amount > 0n) await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [t.account.address, amount] }) });
  return amount;
}
/** Everything the user has, in dollars: wallet, position, Nado, and what Nado still owes. */
async function worthUsd(t: TestUser): Promise<number> {
  const [p, w, status] = await Promise.all([price(), wallet(t), t.farm.lpStatus(t.u())]);
  const placed = status && status.row.tokenId !== null ? status.valueWei + status.waitingFeesWei : 0n;
  return (Number(w.eth + w.weth + placed) / 1e18) * p + Number(w.usdt0) / 1e6 + t.nado.equity(t.account.address) + Number(t.nado.owed(t.account.address)) / 1e6;
}
const close = (a: number, b: number, share: number, msg: string) => assert.ok(Math.abs(a / b - 1) <= share, `${msg}: ${a} vs ${b}`);

// ---------- Tests ----------

async function testWhoMay() {
  const none = await newUser();
  assert.equal((await none.farm.hedgeOffer(none.u())).blocked, 'position');
  await assert.rejects(none.farm.hedgeOn(none.u()), /no longer possible/, 'no position, no protection');
  assert.equal(await none.farm.hedgeStatus(none.u()), null);

  const small = await withPosition({}, '1', parseEther('0.1'));
  const offer = await small.farm.hedgeOffer(small.u());
  assert.equal(offer.blocked, 'small', `a position with ${offer.betEth} ETH in it is under Nado's smallest order`);
  await assert.rejects(small.farm.hedgeOn(small.u()), /no longer possible/);

  const poor = await withPosition({}, '0.41');
  const short = await poor.farm.hedgeOffer(poor.u());
  assert.equal(short.blocked, 'eth');
  assert.ok(short.freeWei < short.marginWei, 'not enough free ETH for the cushion');
  await assert.rejects(poor.farm.hedgeOn(poor.u()), /no longer possible/);

  const off = await withPosition({ HEDGE_ENABLED: 'off' });
  assert.equal(off.farm.hedgeAllowed(1), false);
  await assert.rejects(off.farm.hedgeOn(off.u()), /can't be switched on/);
  const admin = await newUser({ HEDGE_ENABLED: 'admin' });
  assert.deepEqual([admin.farm.hedgeAllowed(1), admin.farm.hedgeAllowed(999)], [true, false], 'only the admin');
  for (const t of [none, small, poor, off]) assert.equal(t.nado.orders.length, 0);
  assert.deepEqual([none, small, poor, off].map((t) => t.db.currentHedge(1)), [null, null, null, null]);
  ok('who may: needs an open position that is big enough and free ETH for the cushion; off and admin-only');
}

async function testDryRun() {
  const t = await withPosition();
  const dry = new FarmService({ ...base, DRY_RUN: true }, t.db);
  (dry as unknown as { pub: typeof pub }).pub = pub;
  dry.useNado(t.nado);
  dry.ctxFor = t.farm.ctxFor;
  dry.prices = t.farm.prices;
  const before = await wallet(t);
  await assert.rejects(dry.hedgeOn(t.u()), /Test mode/);
  t.db.createHedge({ tgId: 1, marginWei: parseEther('0.05'), baseWeth: 0n, baseUsdt0: 0n });
  assert.deepEqual(await dry.checkHedges(), [], 'a protection is not looked at in test mode');
  await assert.rejects(dry.hedgeOff(t.u()), /Test mode/);
  assert.deepEqual(await wallet(t), before, 'nothing left the wallet');
  assert.equal(t.nado.orders.length, 0, 'and nothing was sent to Nado');
  ok('test mode: nothing is sent to the chain or to Nado');
}

async function testOnFollowOff(start: number) {
  const t = await withPosition();
  const [worth0, lp0, w0] = [await worthUsd(t), (await t.farm.lpStatus(t.u()))!, await wallet(t)];
  const on = await t.farm.hedgeOn(t.u());
  assert.deepEqual(actions(on), ['Wrap ETH', 'Approve WETH for Aero', 'Aero: swap WETH -> USDT0', 'Approve USDT0 for Nado', 'Nado: deposit USDT0'], on.note?.note ?? '');
  assert.equal(on.note?.kind, 'on');
  let row = t.db.currentHedge(1)!;
  const account = await t.nado.account(t.account.address);
  assert.equal(row.step, 'open');
  assert.equal(account.usdt0, Number(row.marginUsdt0) / 1e6, 'Nado holds exactly what the bot wrote down');
  close(Number(row.marginUsdt0) / 1e6, ((Number(lp0.valueWei) / 1e18) * start) / 4, 0.02, 'the cushion is a quarter of the position');
  assert.ok(Math.abs(account.shortEth - (await inside(t))) <= 0.001, `the bet (${account.shortEth}) is the ETH in the position (${await inside(t)})`);
  assert.deepEqual(t.nado.orders.map((o) => [o.filled, o.reduceOnly]), [[true, false]], 'one order, signed by the wallet and filled');
  const w = await wallet(t);
  assert.deepEqual([w.weth, w.usdt0], [w0.weth, w0.usdt0], 'nothing of the cushion stayed behind in the wallet');
  close(await worthUsd(t), worth0, 0.005, 'switching on costs next to nothing');
  const shown = (await t.farm.hedgeStatus(t.u()))!;
  assert.ok(shown.shortEth === account.shortEth && shown.marginShare! > 0.4, 'the screen shows the bet and a healthy cushion');
  await assert.rejects(t.farm.hedgeOn(t.u()), /already on/);
  assert.deepEqual(await t.farm.checkHedges(), [], 'nothing to do');
  assert.equal(t.nado.orders.length, 1);
  ok('switching on: the cushion goes to Nado, the bet is the ETH in the position');

  // ETH falls 8%: the position now holds more ETH, so the bet grows. Together they hardly move in dollars.
  // Only the position and Nado are compared: the user's spare ETH in the wallet falls with ETH either way.
  const lpUsd = async (at: number) => (Number((await t.farm.lpStatus(t.u()))!.valueWei) / 1e18) * at;
  const before = { lp: await lpUsd(start), nado: t.nado.equity(t.account.address) };
  await movePrice(start * 0.92);
  t.nado.price = start * 0.92;
  assert.deepEqual(await t.farm.checkHedges(), [], 'following is silent');
  assert.equal(t.nado.orders.length, 2);
  assert.ok(t.nado.orders[1].eth < 0 && t.nado.orders[1].filled, 'sold more');
  assert.ok(Math.abs((await bet(t)) - (await inside(t))) <= 0.001, 'the bet follows the position');
  const after = { lp: await lpUsd(start * 0.92), nado: t.nado.equity(t.account.address) };
  const lostAlone = before.lp - after.lp;
  const lost = lostAlone - (after.nado - before.nado);
  assert.ok(lostAlone > 10, `the position alone lost $${lostAlone.toFixed(2)}`);
  assert.ok(Math.abs(lost) < lostAlone / 3, `with protection the user lost $${lost.toFixed(2)}, the position alone $${lostAlone.toFixed(2)}`);
  ok(`ETH fell 8%: the position alone lost $${lostAlone.toFixed(2)}, with protection the user lost $${lost.toFixed(2)}`);

  // ETH rises above where it started: less ETH in the position, so part of the bet is bought back.
  await movePrice(start * 1.03);
  t.nado.price = start * 1.03;
  assert.deepEqual(await t.farm.checkHedges(), []);
  assert.equal(t.nado.orders.length, 3);
  assert.ok(t.nado.orders[2].eth > 0 && t.nado.orders[2].reduceOnly, 'bought back, and only ever smaller');
  assert.ok(Math.abs((await bet(t)) - (await inside(t))) <= 0.001);
  assert.equal(t.db.currentHedge(1)!.trades, 3, 'the first bet and two changes');

  // The cushion gets thin (as after a long rise): the bet is cut and the user is told, once.
  await movePrice(start * 0.92);
  t.nado.price = start * 0.92;
  assert.deepEqual(await t.farm.checkHedges(), [], 'bigger again, silently');
  const thin = await bet(t);
  t.nado.lose(t.account.address, t.nado.equity(t.account.address) - 0.08 * thin * t.nado.price);
  assert.deepEqual(kinds(await t.farm.checkHedges()), ['thin']);
  const cut = await bet(t);
  assert.ok(cut > 0 && cut < thin, `smaller: ${thin} to ${cut}`);
  close(t.nado.equity(t.account.address) / (cut * t.nado.price), 0.2, 0.05, 'the cushion is a fifth of the bet again');
  assert.deepEqual(await t.farm.checkHedges(), [], 'and it is left there: the bet is not made bigger than the cushion carries');
  assert.ok(t.db.currentHedge(1)!.reducedAt !== null);
  ok('ETH rose: the bet shrinks with the position; a thin cushion cuts it and the user is told once');

  // Switching off: the bet ends at once, the cushion comes back later.
  await movePrice(start);
  t.nado.price = start;
  const off = await t.farm.hedgeOff(t.u());
  assert.equal(off.note?.kind, 'requested');
  row = t.db.currentHedge(1)!;
  assert.equal(row.step, 'withdrawing');
  assert.equal(await bet(t), 0, 'no bet left');
  assert.ok(t.nado.owed(t.account.address) > 0n && row.expectUsdt0 === t.nado.owed(t.account.address), 'Nado sends what was asked for: everything but its 1 USDT0');
  assert.ok((await t.nado.account(t.account.address)).usdt0 < 0.01, 'and nothing is left there');
  await assert.rejects(t.farm.hedgeOff(t.u()), /already being switched off/);
  await assert.rejects(t.farm.hedgeOn(t.u()), /already on, or still being switched off/);
  const now = Date.now();
  assert.deepEqual(await t.farm.checkHedges(now + 5 * MIN), [], 'not here yet: waits');
  const ethBefore = (await wallet(t)).eth;
  const sent = await deliver(t);
  const events = await t.farm.checkHedges(now + 10 * MIN);
  assert.deepEqual(kinds(events), ['off']);
  assert.equal(events[0].usd, Number(sent) / 1e6, 'the user is told what came back');
  assert.ok(actions(events[0]).includes('Aero: swap USDT0 -> WETH'), actions(events[0]).join(', '));
  const end = await wallet(t);
  assert.deepEqual([end.weth, end.usdt0], [0n, 0n]);
  assert.ok(end.eth > ethBefore, 'it is ETH in the wallet again');
  assert.equal(t.db.currentHedge(1), null);
  assert.equal(await t.farm.hedgeStatus(t.u()), null);
  assert.deepEqual(await t.farm.checkHedges(now + 20 * MIN), []);
  ok('switching off: the bet ends at once, the cushion arrives later and becomes ETH');

  // On again, then the position is closed with protection on: the protection ends with it.
  assert.equal((await t.farm.hedgeOn(t.u())).note?.kind, 'on');
  const closed = await t.farm.closeLp(t.u());
  assert.match(closed.note ?? '', /Price protection is ending too/);
  assert.equal(t.db.currentLp(1), null);
  assert.equal(t.db.currentHedge(1)!.step, 'withdrawing');
  assert.equal(await bet(t), 0, 'no bet without a position');
  await deliver(t);
  assert.deepEqual(kinds(await t.farm.checkHedges(Date.now() + MIN)), ['off']);
  const done = await wallet(t);
  assert.deepEqual([done.weth, done.usdt0], [0n, 0n], 'all of it is ETH again');
  ok('closing the position ends its protection too');
  return t;
}

async function testRangeMove(start: number) {
  const t = await protectedUser();
  // The price leaves the range. While the cushion is on its way back, the range is not moved.
  await t.farm.hedgeOff(t.u());
  await movePrice(start * 0.8);
  t.nado.price = start * 0.8;
  let now = Date.now();
  assert.deepEqual(await t.farm.checkLps(now), []);
  assert.deepEqual(await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS + MIN), [], 'the range waits for the cushion');
  assert.equal(t.db.currentLp(1)!.step, 'open');
  await deliver(t);
  assert.deepEqual(kinds(await t.farm.checkHedges(now + LP_OUT_BEFORE_MOVE_MS + 2 * MIN)), ['off']);
  assert.deepEqual((await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS + 3 * MIN)).map((e) => e.kind), ['moved']);

  // Protection on a position whose range then moves: the bet follows the new range.
  await movePrice(start * 0.82);
  t.nado.price = start * 0.82;
  assert.equal((await t.farm.hedgeOn(t.u())).note?.kind, 'on');
  await movePrice(start);
  t.nado.price = start;
  now = Date.now() + 3 * 60 * MIN;
  assert.deepEqual(await t.farm.checkHedges(now), [], 'above the range the position holds no ETH: the bet ends, silently');
  assert.equal(await bet(t), 0);
  assert.equal(t.db.currentHedge(1)!.step, 'open', 'the protection stays on');
  assert.deepEqual(await t.farm.checkLps(now), []);
  assert.deepEqual((await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS + MIN)).map((e) => e.kind), ['moved']);
  assert.deepEqual(await t.farm.checkHedges(now + LP_OUT_BEFORE_MOVE_MS + 2 * MIN), []);
  assert.ok((await bet(t)) > 0 && Math.abs((await bet(t)) - (await inside(t))) <= 0.001, 'a bet again, on the new range');
  ok('a range that moves: it waits for a cushion on its way, and the bet follows the new range');
}

async function testInterruptions() {
  const cases = [1, 2, 3, 4, 5].flatMap((at) => [false, true].map((after) => ({ at, after })));
  const users: TestUser[] = [];
  for (const _ of cases) users.push(await withPosition());
  await Promise.all(cases.map(async (c, i) => {
    const t = users[i];
    const label = `stopped ${c.after ? 'after' : 'before'} transaction ${c.at}`;
    // Opening a position can leave a few cents of WETH or USDT0 in the wallet: those are not the protection's.
    const [worth0, w0] = [await worthUsd(t), await wallet(t)];
    t.fault = { ...c, sent: 0 };
    await assert.rejects(t.farm.hedgeOn(t.u()), /test stop/, label);
    t.fault = null;
    const events: HedgeEvent[] = [];
    for (let now = Date.now() + MIN; t.db.currentHedge(1)?.step === 'funding'; now += 6 * MIN) {
      events.push(...(await t.farm.checkHedges(now)));
      assert.ok(now < Date.now() + 40 * MIN, `${label}: never finished`);
    }
    const nothingLeft = c.at === 1 && !c.after;
    assert.deepEqual(kinds(events), [nothingLeft ? 'cancelled' : 'on'], label);
    const account = await t.nado.account(t.account.address);
    const row = t.db.getHedge(1)!;
    if (nothingLeft) {
      assert.ok(row.closedAt !== null && !account.exists, `${label}: nothing went to Nado`);
    } else {
      assert.equal(account.usdt0, Number(row.marginUsdt0) / 1e6, `${label}: deposited exactly once`);
      close(account.usdt0, (worth0 - (Number(await pub.getBalance({ address: t.account.address })) / 1e18) * (await price())) / 5, 0.1, `${label}: one cushion, not two`);
      assert.ok(Math.abs(account.shortEth - (await inside(t))) <= 0.001, `${label}: the bet is placed`);
    }
    const w = await wallet(t);
    assert.deepEqual([w.weth, w.usdt0], [w0.weth, w0.usdt0], `${label}: nothing of the cushion stuck in the wallet`);
    close(await worthUsd(t), worth0, 0.005, `${label}: nothing lost`);
  }));
  ok('switching on, stopped before and after each of its 5 transactions: finished or cancelled by itself, never deposited twice');
}

async function testNadoTroubles() {
  hedgeTiming.creditWaitMs = 600;
  hedgeTiming.creditPollMs = 150;

  // Nado is slow to count the deposit.
  const slow = await withPosition();
  slow.nado.slowDeposits = 1000;
  await assert.rejects(slow.farm.hedgeOn(slow.u()), /waiting for Nado/);
  assert.equal(slow.db.currentHedge(1)!.step, 'funding');
  let now = Date.now();
  assert.deepEqual(await slow.farm.checkHedges(now + MIN), [], 'waits');
  assert.equal(slow.nado.orders.length, 0);
  assert.deepEqual(kinds(await slow.farm.checkHedges(now + 31 * MIN)), ['failed'], 'after half an hour the user is told');
  slow.nado.slowDeposits = 0;
  assert.deepEqual(kinds(await slow.farm.checkHedges(now + 45 * MIN)), ['on'], 'and it goes on once Nado has counted it');
  assert.ok((await bet(slow)) > 0);

  // Nado can't be reached: told once, tried again later, and nothing breaks.
  const t = await protectedUser();
  const start = await price();
  await movePrice(start * 0.93);
  t.nado.price = start * 0.93;
  t.nado.down = true;
  now = Date.now();
  assert.deepEqual(kinds(await t.farm.checkHedges(now)), ['failed']);
  assert.deepEqual(await t.farm.checkHedges(now + 5 * MIN), [], 'not again within ten minutes');
  assert.match((await t.farm.closeLp(t.u()).catch((e) => e)).note ?? '', /could not be ended yet/, 'the position can still be closed');
  assert.equal(t.db.currentLp(1), null);
  t.nado.down = false;
  assert.deepEqual(await t.farm.checkHedges(now + 11 * MIN), [], 'back: the bet is ended, the cushion asked for');
  assert.equal(t.db.currentHedge(1)!.step, 'withdrawing');
  assert.equal(await bet(t), 0);
  await deliver(t);
  assert.deepEqual(kinds(await t.farm.checkHedges(now + 12 * MIN)), ['off']);
  await movePrice(start);

  // A request to send the cushion back gets lost: asked again, paid out once.
  const lost = await protectedUser();
  lost.nado.loseWithdrawals = 1;
  await assert.rejects(lost.farm.hedgeOff(lost.u()), /test stop/);
  assert.equal(lost.db.currentHedge(1)!.step, 'withdrawing');
  assert.equal(lost.nado.owed(lost.account.address), 0n, 'Nado never got the request');
  now = Date.now();
  assert.deepEqual(await lost.farm.checkHedges(now + MIN), [], 'not asked again at once');
  assert.deepEqual(await lost.farm.checkHedges(now + 4 * MIN), [], 'asked again');
  const owed = lost.nado.owed(lost.account.address);
  assert.ok(owed > 0n);
  assert.deepEqual(await lost.farm.checkHedges(now + 9 * MIN), [], 'and not a third time');
  assert.equal(lost.nado.owed(lost.account.address), owed);
  await deliver(lost);
  assert.deepEqual(kinds(await lost.farm.checkHedges(now + 10 * MIN)), ['off']);

  // The rest of a bet is under Nado's smallest order: it is made big enough first, then bought back whole.
  const tiny = await protectedUser();
  tiny.nado.minOrderUsd = 400;
  assert.equal((await tiny.farm.hedgeOff(tiny.u())).note?.kind, 'requested');
  assert.deepEqual(tiny.nado.orders.slice(1).map((o) => [o.eth < 0, o.reduceOnly, o.filled]), [[true, false, true], [false, true, true]], 'sold a little more, then bought all of it back');
  assert.equal(await bet(tiny), 0);

  // The cushion arrived and was swapped away before the bot looked (a farming round does that).
  const unseen = await protectedUser();
  await unseen.farm.hedgeOff(unseen.u());
  unseen.nado.delivered(unseen.account.address);
  now = Date.now();
  assert.deepEqual(await unseen.farm.checkHedges(now + 150 * MIN), [], 'still waiting after two and a half hours');
  assert.deepEqual(kinds(await unseen.farm.checkHedges(now + 181 * MIN)), ['unseen'], 'then the record is closed and the user told to look');
  assert.equal(unseen.db.currentHedge(1), null);
  // Nado refuses the country the bot's server is in: orders and withdrawals are refused, looking still works, and a
  // deposit would go through. Before the fix the cushion was deposited, with no way to bet with it or get it back.
  const abroad = await withPosition();
  const had = await wallet(abroad);
  abroad.nado.blockedLocation = true;
  await assert.rejects(abroad.farm.hedgeOn(abroad.u()), /doesn't take bets from the bot's server[\s\S]*location \(US\) is blocked/);
  assert.deepEqual([await wallet(abroad), abroad.db.currentHedge(1), (await abroad.nado.account(abroad.account.address)).exists], [had, null, false], 'nothing left the wallet, and nothing is on Nado');
  abroad.nado.blockedLocation = false;
  assert.equal((await abroad.farm.hedgeOn(abroad.u())).note?.kind, 'on', 'and once Nado takes orders it works');

  ok('trouble with Nado: slow to count a deposit, unreachable, a lost request, a rest too small to close, a cushion the bot never saw arrive, a country Nado refuses');
}

/** What two more, separate readings of the code found (2026-12-27): each of these went wrong before it was fixed. */
async function testReviewFindings() {
  hedgeTiming.creditWaitMs = 600;
  hedgeTiming.creditPollMs = 150;

  // Switched off while the deposit is still on its way to Nado: the record stays until Nado has counted the money
  // and sent it back. Before the fix it was closed at once, and the cushion was left on Nado with no record.
  const early = await withPosition();
  early.nado.slowDeposits = 1000;
  await assert.rejects(early.farm.hedgeOn(early.u()), /waiting for Nado/);
  await assert.rejects(early.farm.hedgeOff(early.u()), /still on its way to Nado/);
  assert.equal(early.db.currentHedge(1)!.step, 'closing', 'not closed, not forgotten');
  await assert.rejects(early.farm.send(early.u(), privateKeyToAccount(testKey()).address, 'everything'), /price protection/, 'and nothing leaves the wallet meanwhile');
  let now = Date.now();
  assert.deepEqual(await early.farm.checkHedges(now + MIN), [], 'waits');
  early.nado.slowDeposits = 0;
  assert.deepEqual(await early.farm.checkHedges(now + 2 * MIN), [], 'counted: asked back');
  const cushion = early.db.currentHedge(1)!.marginUsdt0;
  assert.deepEqual([early.db.currentHedge(1)!.step, early.nado.owed(early.account.address)], ['withdrawing', cushion - 1_000_000n]);
  await deliver(early);
  const back = await early.farm.checkHedges(now + 3 * MIN);
  assert.deepEqual([kinds(back), back[0].usd], [['off'], Number(cushion - 1_000_000n) / 1e6], 'all of it came back');

  // Nado settles a bet's gain only after the bet has ended: the bot goes back for it.
  const late = await protectedUser();
  late.nado.settleLater = true;
  late.nado.price *= 0.95; // the bet gains about $14
  assert.equal((await late.farm.hedgeOff(late.u())).note?.kind, 'requested');
  const first = await deliver(late);
  now = Date.now();
  assert.deepEqual(await late.farm.checkHedges(now + MIN), [], 'the cushion is back, but the gain is still on Nado: not finished');
  assert.equal(late.db.currentHedge(1)!.step, 'closing');
  assert.deepEqual(await late.farm.checkHedges(now + 3 * MIN), [], "Nado doesn't release it yet: waits");
  late.nado.settle(late.account.address);
  assert.deepEqual(await late.farm.checkHedges(now + 5 * MIN), [], 'released: asked for');
  const second = await deliver(late);
  assert.ok(second > 10_000_000n, `the gain: ${Number(second) / 1e6} USDT0`);
  const both = await late.farm.checkHedges(now + 6 * MIN);
  assert.deepEqual([kinds(both), both[0].usd], [['off'], Number(first + second) / 1e6], 'the user is told the whole amount');

  // A bet's LOSS that Nado settles late leaves USDT0 on Nado after the withdrawal, about as much as was asked for.
  // That must not be taken for "the request never arrived": Nado's own count of accepted requests says it did.
  const lossy = await protectedUser();
  lossy.nado.settleLater = true;
  lossy.nado.price *= 1.3; // the bet loses more than half the cushion
  assert.equal((await lossy.farm.hedgeOff(lossy.u())).note?.kind, 'requested');
  const askedFor = lossy.db.currentHedge(1)!.expectUsdt0;
  assert.ok((await lossy.nado.account(lossy.account.address)).usdt0 > (Number(askedFor) / 1e6) * 0.9, 'more USDT0 is left on Nado than was asked for');
  now = Date.now();
  assert.deepEqual(await lossy.farm.checkHedges(now + 5 * MIN), [], 'waits for it');
  assert.equal(lossy.db.currentHedge(1)!.step, 'withdrawing', 'and does not ask again or give up');
  assert.equal(await deliver(lossy), askedFor);
  const paid = await lossy.farm.checkHedges(now + 6 * MIN);
  assert.deepEqual([kinds(paid), paid[0].usd], [['off'], Number(askedFor) / 1e6]);

  // The deposit's transaction fails after the bot had written down that it sent it. Switching off then must not wait
  // for Nado to count money that never left: the USDT0 is still in the wallet and becomes ETH again.
  const unsent = await withPosition();
  const ethBefore = await pub.getBalance({ address: unsent.account.address });
  unsent.fault = { at: 5, after: false, sent: 0 };
  await assert.rejects(unsent.farm.hedgeOn(unsent.u()), /test stop/);
  unsent.fault = null;
  assert.ok(unsent.db.currentHedge(1)!.depositedAt !== null && (await wallet(unsent)).usdt0 > 100_000_000n, 'written down as sent, and still in the wallet');
  const undone = await unsent.farm.hedgeOff(unsent.u());
  assert.equal(undone.note?.kind, 'off');
  assert.ok(actions(undone).includes('Aero: swap USDT0 -> WETH'), actions(undone).join(', '));
  assert.deepEqual([unsent.db.currentHedge(1), (await wallet(unsent)).usdt0, (await unsent.nado.account(unsent.account.address)).exists], [null, 0n, false], 'closed at once, nothing on Nado, nothing left as USDT0');
  assert.ok(ethBefore - (await pub.getBalance({ address: unsent.account.address })) < parseEther('0.001'), 'and the ETH is back, less the cost of two swaps');
  // The same, but something else takes the USDT0 out of the wallet first: the start is then cancelled by itself.
  const taken = await withPosition();
  taken.fault = { at: 5, after: false, sent: 0 };
  await assert.rejects(taken.farm.hedgeOn(taken.u()), /test stop/);
  taken.fault = null;
  await taken.farm.send(taken.u(), privateKeyToAccount(testKey()).address, { asset: 'usdt0', amount: 'max' });
  now = Date.now();
  assert.deepEqual(await taken.farm.checkHedges(now + MIN), []);
  assert.deepEqual(kinds(await taken.farm.checkHedges(now + 7 * MIN)), ['cancelled'], 'not stuck waiting for Nado');

  // Almost nothing is left of the cushion (under the 3 USDT0 worth asking for, with Nado's fee on top): the
  // protection ends at once. Before the fix it asked, was refused, and asked again for ever.
  const wiped = await protectedUser();
  wiped.nado.lose(wiped.account.address, wiped.nado.equity(wiped.account.address) - 2.7);
  const gone = await wiped.farm.hedgeOff(wiped.u());
  assert.deepEqual([gone.note?.kind, wiped.db.currentHedge(1), await bet(wiped)], ['off', null, 0]);

  // Nado refuses every withdrawal: the user is told, the bot keeps asking, and after six hours it closes the record
  // and says what is left on Nado. "Withdraw everything" is not blocked for ever.
  const paused = await protectedUser();
  paused.nado.refuseWithdrawals = true;
  await assert.rejects(paused.farm.hedgeOff(paused.u()), /Withdrawals are paused/);
  assert.deepEqual([paused.db.currentHedge(1)!.step, await bet(paused)], ['closing', 0], 'the bet is ended; nothing is on its way, so it keeps asking');
  now = Date.now();
  assert.deepEqual(kinds(await paused.farm.checkHedges(now + 5 * MIN)), ['failed']);
  assert.deepEqual(await paused.farm.checkHedges(now + 3 * 60 * MIN), [], 'still asking after three hours, quietly');
  const leftThere = await paused.farm.checkHedges(now + 7 * 60 * MIN);
  assert.deepEqual(kinds(leftThere), ['off']);
  assert.match(leftThere[0].note ?? '', /About \$1\d\d\.\d\d is still on Nado/);
  assert.equal(paused.db.currentHedge(1), null);

  // The cushion arrives, its swap to ETH goes through, and the bot is stopped before the last step (unwrapping).
  // At the next look it finishes that step and reports what came back. Before the fix it no longer saw the cushion.
  const halfSold = await protectedUser();
  await halfSold.farm.hedgeOff(halfSold.u());
  const came = await deliver(halfSold);
  halfSold.fault = { at: 3, after: false, sent: 0 };
  now = Date.now();
  assert.deepEqual(kinds(await halfSold.farm.checkHedges(now + MIN)), ['failed']);
  halfSold.fault = null;
  assert.ok((await wallet(halfSold)).weth > 0n && (await wallet(halfSold)).usdt0 === 0n, 'swapped, not unwrapped');
  const finished = await halfSold.farm.checkHedges(now + 12 * MIN);
  assert.deepEqual([kinds(finished), finished[0].usd, actions(finished[0])], [['off'], Number(came) / 1e6, ['Unwrap WETH']]);
  assert.ok((await wallet(halfSold)).weth < parseEther('0.0001'), 'only the crumb of WETH that opening the position had left');

  // The cushion lands while something else is using the wallet. The bot can't tell it from that flow's own USDT0,
  // so after three hours it stops waiting, and whatever USDT0 the wallet holds becomes ETH.
  const busy = await protectedUser();
  await busy.farm.hedgeOff(busy.u());
  await (busy.farm as unknown as { locked: (id: number, fn: () => Promise<unknown>) => Promise<unknown> }).locked(1, () => deliver(busy));
  now = Date.now();
  assert.deepEqual(await busy.farm.checkHedges(now + 2 * 60 * MIN), [], 'not recognised, so it waits');
  const gaveUp = await busy.farm.checkHedges(now + 181 * MIN);
  assert.deepEqual(kinds(gaveUp), ['unseen']);
  assert.ok(actions(gaveUp[0]).includes('Aero: swap USDT0 -> WETH') && (await wallet(busy)).usdt0 === 0n, 'but it does not stay behind as USDT0');

  // …and if Nado never releases it, the user is told where it is after six hours.
  const stuck = await protectedUser();
  stuck.nado.settleLater = true;
  stuck.nado.price *= 0.95;
  await stuck.farm.hedgeOff(stuck.u());
  await deliver(stuck);
  now = Date.now();
  assert.deepEqual(await stuck.farm.checkHedges(now + MIN), []);
  assert.deepEqual(await stuck.farm.checkHedges(now + 3 * MIN), []);
  assert.deepEqual(await stuck.farm.checkHedges(now + 5 * 60 * MIN), [], 'still waiting after five hours');
  const told = await stuck.farm.checkHedges(now + 7 * 60 * MIN);
  assert.deepEqual(kinds(told), ['off']);
  assert.match(told[0].note ?? '', /still on Nado.*nado\.xyz/, 'says what is left and how to get it');
  // What stays stuck there is not the next protection's: it is neither taken for the new deposit nor waited for again.
  hedgeTiming.creditWaitMs = 600;
  const onAgain = await stuck.farm.hedgeOn(stuck.u());
  assert.ok(onAgain.note?.kind === 'on' && onAgain.note.usd! > 100, 'the new cushion was deposited in full');
  assert.ok(stuck.db.currentHedge(1)!.nadoBaseUsdt0 > 10_000_000n, 'what was left is written down');
  stuck.nado.price = await price();
  await stuck.farm.checkHedges(Date.now());
  await stuck.farm.hedgeOff(stuck.u());
  await deliver(stuck);
  now = Date.now();
  assert.deepEqual(kinds(await stuck.farm.checkHedges(now + MIN)), ['off'], 'switching off again takes minutes, not another six hours');

  // Nado doesn't fill the order that ends the bet: after three looks the user is told, and the bot keeps trying.
  const unfilled = await protectedUser();
  unfilled.nado.fillNothing = true;
  await assert.rejects(unfilled.farm.hedgeOff(unfilled.u()), /not fully closed yet/);
  now = Date.now();
  assert.deepEqual(await unfilled.farm.checkHedges(now + 2 * MIN), [], 'second look: still quiet');
  assert.deepEqual(kinds(await unfilled.farm.checkHedges(now + 4 * MIN)), ['failed'], 'third look: the user is told the bet is still open');
  assert.ok((await bet(unfilled)) > 0 && unfilled.db.currentHedge(1)!.step === 'closing');
  unfilled.nado.fillNothing = false;
  assert.deepEqual(await unfilled.farm.checkHedges(now + 15 * MIN), [], 'filled at the next try');
  assert.deepEqual([await bet(unfilled), unfilled.db.currentHedge(1)!.step], [0, 'withdrawing']);

  // A Nado that takes its fee out of the amount, not on top (not what it does today), is handled too.
  const again = await protectedUser();
  again.nado.feeOnTop = false;
  const off = await again.farm.hedgeOff(again.u());
  assert.equal(off.note?.kind, 'requested', 'asking for all of it is accepted');
  assert.equal(again.nado.owed(again.account.address), again.db.currentHedge(1)!.expectUsdt0 - 1_000_000n, '1 USDT0 less arrives');
  await deliver(again);
  assert.deepEqual(kinds(await again.farm.checkHedges(Date.now() + MIN)), ['off']);

  // Other USDT0 in the wallet that leaves while the cushion is on its way back: the cushion is still recognised.
  const mixed = await protectedUser();
  await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [mixed.account.address, 20_000_000n] }) });
  await mixed.farm.hedgeOff(mixed.u());
  await mixed.farm.send(mixed.u(), privateKeyToAccount(testKey()).address, { asset: 'usdt0', amount: 20_000_000n });
  await deliver(mixed);
  assert.deepEqual(kinds(await mixed.farm.checkHedges(Date.now() + MIN)), ['off'], 'seen, although the wallet holds less USDT0 than when it was asked for');
  ok('found by two more readings: switching off during a deposit, a gain or loss settled late or never, a deposit that never left, a cushion that lands while the wallet is busy, an order Nado leaves unfilled, leftovers on Nado, the fee, other USDT0 in the wallet');
}

async function testWithdrawEverything() {
  const t = await protectedUser();
  const dest = privateKeyToAccount(testKey()).address;
  await assert.rejects(t.farm.send(t.u(), dest, 'everything'), /price protection is being switched off first/);
  assert.equal(await pub.getBalance({ address: dest }), 0n, 'nothing was sent yet');
  assert.equal(t.db.currentHedge(1)!.step, 'withdrawing');
  assert.ok(t.db.currentLp(1), 'the position is still there');
  await assert.rejects(t.farm.send(t.u(), dest, 'everything'), /switched off first/, 'still on its way');
  await deliver(t);
  assert.deepEqual(kinds(await t.farm.checkHedges(Date.now() + MIN)), ['off']);
  await t.farm.send(t.u(), dest, 'everything');
  assert.ok((await pub.getBalance({ address: dest })) > parseEther('0.98'), 'then everything goes out');
  assert.equal(t.db.currentLp(1), null);
  ok('"withdraw everything" waits for the cushion, then sends all of it');
}

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);
  await setUpWhale();
  startBlock = await pub.getBlockNumber();
  const start = await price();
  console.log(`ETH on Aero: $${start.toFixed(2)}`);

  await testWhoMay();
  await testDryRun();
  await testInterruptions();
  await testWithdrawEverything();
  await testReviewFindings();
  // From here the price moves, so these run one after the other.
  await testOnFollowOff(start);
  await testRangeMove(start);
  await testNadoTroubles();
  console.log('\nPrice protection fork test passed');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
