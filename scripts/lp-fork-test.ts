// "Yield farming" end to end on a local fork of Ink mainnet (no real funds).
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) FORK_RPC_URL=http://127.0.0.1:8545 npx tsx scripts/lp-fork-test.ts
// Add "flows" or "stops" to run one half (each half needs its own anvil to run side by side).
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, formatEther, http, keccak256, parseEther, toHex, type Address } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { aeroPositionsAbi, erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { readPool, usdPerEth } from '../src/farm/lp.js';
import { FarmService, LP_OUT_BEFORE_MOVE_MS } from '../src/farm/service.js';
import { supplyEthToTydro } from '../src/farm/actions.js';
import { DEFAULT_STRATEGY } from '../src/farm/types.js';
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
/** The same accounts in every run, so anvil's cache of a pinned block also covers them. */
const testKey = () => keccak256(toHex(`earn fees test account ${keys++}`));
const TREASURY = privateKeyToAccount(testKey()).address;
const DEPOSIT = parseEther('0.2');
const near = (a: bigint, b: bigint, tolerance: bigint, msg: string) =>
  assert.ok((a > b ? a - b : b - a) <= tolerance, `${msg}: ${formatEther(a)} vs ${formatEther(b)} (allowed ${formatEther(tolerance)})`);
const token = (t: Address, who: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [who] });

/** Runs `fn` for every item, a few at a time: the fork fetches new state from a real RPC, which has its limits. */
let slots = 10;
const waiting: (() => void)[] = [];
async function each<T, R>(items: T[], fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  return Promise.all(items.map(async (x, i) => {
    if (slots > 0) slots--;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await fn(x, i);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else slots++;
    }
  }));
}

// ---------- Users ----------

interface Fault { at: number; after: boolean; sent: number }
interface TestUser { account: PrivateKeyAccount; db: Db; farm: FarmService; fault: Fault | null; oracle: number | null; u: () => ReturnType<Db['getUser']> & object }

const base = { ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, gasReserveWei: parseEther('0.0005'), swapFeePpm: 0n, feeAddress: TREASURY, LP_ENABLED: 'on', LP_FEE_PERCENT: 10, LP_MIN_USD: 50, LP_MAX_USD: 500, LP_TOTAL_USD: 25_000, LP_RANGE_PERCENT: 15 } as const;

async function newUser(cfg: Partial<Omit<typeof base, 'LP_ENABLED' | 'DRY_RUN' | 'LP_TOTAL_USD'>> & { LP_ENABLED?: 'off' | 'admin' | 'on'; DRY_RUN?: boolean; LP_TOTAL_USD?: number } = {}, balance = '1'): Promise<TestUser> {
  const account = privateKeyToAccount(testKey());
  await anvil('anvil_setBalance', [account.address, toHex(parseEther(balance))]);
  const db = new Db(':memory:');
  db.insertUser({ tgId: 1, walletId: 'w', address: account.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const farm = new FarmService({ ...base, ...cfg }, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const real = createWalletClient({ account, chain: ink, transport: http(RPC) });
  const t: TestUser = { account, db, farm, fault: null, oracle: null, u: () => db.getUser(1)! };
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
  farm.prices = async () => ({ eth: t.oracle ?? usdPerEth(await readPool({ pub })), stable: 1 });
  return t;
}
const nftCount = (t: TestUser) => pub.readContract({ address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi, functionName: 'balanceOf', args: [t.account.address] });
const actions = (r: { results: { action: string }[] }) => r.results.map((x) => x.action);
/** Everything the user has, in ETH: wallet, position and gas already spent. For checking that nothing disappears. */
async function worth(t: TestUser): Promise<bigint> {
  const p = await readPool({ pub });
  const [eth, weth, usdt0, status] = await Promise.all([pub.getBalance({ address: t.account.address }), token(ADDR.WETH, t.account.address), token(ADDR.USDT0, t.account.address), t.farm.lpStatus(t.u())]);
  const placed = status && status.row.tokenId !== null ? status.valueWei + status.waitingFeesWei : 0n;
  return eth + weth + BigInt(Math.floor(Number(usdt0) * p.sqrt * p.sqrt)) + placed;
}
const gasSpent = (t: TestUser) => t.db.totals(1).gasWei;

// ---------- Tests ----------

async function testLimits() {
  const t = await newUser();
  await assert.rejects(t.farm.openLp(t.u(), parseEther('0.001')), /no longer possible/, 'too small');
  await assert.rejects(t.farm.openLp(t.u(), parseEther('0.9')), /no longer possible/, 'above the user limit');
  const offer = await t.farm.lpOffer(t.u());
  assert.ok(Math.abs(Number(formatEther(offer.maxWei)) * offer.ethUsd - 500) < 0.01, 'at most $500');
  assert.equal(offer.full, false);

  const poor = await newUser({}, '0.0305');
  assert.equal((await poor.farm.lpOffer(poor.u())).maxWei, parseEther('0.03'), 'the gas reserve is never offered');

  const off = await newUser({ LP_ENABLED: 'off' });
  assert.equal(off.farm.lpAllowed(1), false);
  await assert.rejects(off.farm.openLp(off.u(), DEPOSIT), /closed right now/);
  const admin = await newUser({ LP_ENABLED: 'admin' });
  assert.equal(admin.farm.lpAllowed(999), false, 'only the admin');

  // Room for one: two users of the same bot press the button at the same moment.
  const a = await newUser({ LP_TOTAL_USD: 400 });
  const second = privateKeyToAccount(testKey());
  a.db.insertUser({ tgId: 2, walletId: 'w2', address: second.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  await anvil('anvil_setBalance', [second.address, toHex(parseEther('1'))]);
  const mine = a.farm.ctxFor;
  a.farm.ctxFor = (u) => (u.tgId === 1 ? mine(u) : { ...mine(u), address: second.address, wallet: createWalletClient({ account: second, chain: ink, transport: http(RPC) }) });
  const both = await Promise.allSettled([a.farm.openLp(a.db.getUser(1)!, DEPOSIT), a.farm.openLp(a.db.getUser(2)!, DEPOSIT)]);
  assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected'], 'only one of them fits');
  assert.equal(a.db.currentLps().length, 1);
  ok('limits: per user, for all users together (also at the same moment), gas reserve, off and admin-only');
}

async function testDryRun() {
  const t = await newUser({ DRY_RUN: true });
  const r = await t.farm.openLp(t.u(), DEPOSIT);
  assert.ok(r.results.length > 0 && r.results.every((x) => !x.hash && x.dryRun), 'only simulated');
  assert.equal(t.db.currentLp(1), null);
  assert.equal(await pub.getTransactionCount({ address: t.account.address }), 0);
  assert.deepEqual(await t.farm.checkLps(), []);
  ok('test mode never sends a transaction');
}

/** Opens a position, partly with ETH from Tydro, next to WETH and USDT0 that are not part of it. */
async function testOpenRoundClose() {
  const t = await newUser({}, '0.3');
  const me = t.account.address;
  await supplyEthToTydro(t.farm.ctxFor(t.u()), parseEther('0.15'));
  await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [me, 3_000_000n] }) });
  await sendAs(WHALE, { to: ADDR.WETH, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [me, parseEther('0.001')] }) });

  const opened = await t.farm.openLp(t.u(), DEPOSIT);
  assert.ok(actions(opened).includes('Tydro: withdraw WETH') && actions(opened).includes('Wrap ETH'), 'uses the wallet first, then Tydro');
  assert.ok((await pub.getBalance({ address: me })) < base.gasReserveWei + parseEther('0.0001'), 'the wallet part was used up to the gas reserve');
  for (const r of opened.results) {
    const [tx, receipt] = await Promise.all([pub.getTransaction({ hash: r.hash! }), pub.getTransactionReceipt({ hash: r.hash! })]);
    assert.ok(tx.gas * 10n >= receipt.gasUsed * 14n, `${r.action}: spare gas, because an estimate can come out too low`);
  }
  const s = (await t.farm.lpStatus(t.u()))!;
  assert.ok(s.earning && s.row.step === 'open' && s.row.tokenId !== null);
  near(s.valueWei, DEPOSIT, DEPOSIT / 100n, 'position is worth the deposit');
  // Other tests trade in the same pool at this moment, which moves the price a tiny bit.
  near(s.heldWei, s.row.depositWei, DEPOSIT / 10_000n, 'comparison starts level');
  assert.ok(s.rangeUsd!.low < s.usdPerEth * 0.89 && s.rangeUsd!.high > s.usdPerEth * 1.13, 'about 15% each way');
  assert.ok((await token(ADDR.USDT0, me)) >= 3_000_000n && (await token(ADDR.WETH, me)) >= parseEther('0.001'), 'other WETH and USDT0 left alone');
  await assert.rejects(t.farm.openLp(t.u(), DEPOSIT), /already have/);

  // A farming round next to it: uses the wallet's own tokens, never the position.
  await anvil('anvil_setBalance', [me, toHex(parseEther('0.05'))]);
  await t.farm.runUser(t.u(), true);
  const after = (await t.farm.lpStatus(t.u()))!;
  assert.equal(after.row.tokenId, s.row.tokenId);
  near(after.valueWei, s.valueWei, DEPOSIT / 200n, 'a farming round leaves the position alone');

  const ethBefore = await pub.getBalance({ address: me });
  const [w0, u0] = await Promise.all([token(ADDR.WETH, me), token(ADDR.USDT0, me)]);
  await t.farm.closeLp(t.u());
  assert.equal(t.db.currentLp(1), null);
  assert.equal(await nftCount(t), 0n, 'the empty position is deleted');
  near((await pub.getBalance({ address: me })) - ethBefore, DEPOSIT, DEPOSIT / 50n, 'the ETH came back');
  assert.equal(await token(ADDR.WETH, me), w0);
  near(await token(ADDR.USDT0, me), u0, 10_000n, 'other USDT0 still there');
  ok('open (from wallet and Tydro), a farming round next to it, and close: only the position\'s own money is used');
}

/** Fees, a move in each direction, our share and the referrer's, and the "price is off" guard. Changes the market. */
async function testMoves(start: number) {
  const t = await newUser();
  const friend = privateKeyToAccount(testKey()).address;
  t.db.insertUser({ tgId: 2, walletId: 'w2', address: friend, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  (t.db as unknown as { db: { exec: (s: string) => void } }).db.exec('UPDATE users SET referred_by = 2 WHERE tg_id = 1');
  await t.farm.openLp(t.u(), DEPOSIT);

  for (let i = 0; i < 3; i++) {
    await movePrice(start * 1.08);
    await movePrice(start * 0.93);
  }
  const earned = (await t.farm.lpStatus(t.u()))!;
  assert.ok(earned.waitingFeesWei > 0n && earned.earning, 'trading earned fees');

  let now = Date.now();
  let price = start * 0.75;
  for (const [i, next] of [start * 1.0, null].entries()) {
    await movePrice(price);
    let before = (await t.farm.lpStatus(t.u()))!;
    assert.equal(before.earning, false);
    let [treasury0, friend0, worth0, gas0] = [await pub.getBalance({ address: TREASURY }), await pub.getBalance({ address: friend }), await worth(t), gasSpent(t)];

    assert.deepEqual(await t.farm.checkLps(now), [], 'not moved right away');
    assert.deepEqual(await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS - 1000), [], 'nor before the waiting time is over');
    if (i === 0) {
      // Back inside for a moment: the waiting time starts over.
      await movePrice(start);
      assert.deepEqual(await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS), []);
      assert.equal(t.db.currentLp(1)!.outSince, null);
      await movePrice(price);
      now += 2 * LP_OUT_BEFORE_MOVE_MS;
      assert.deepEqual(await t.farm.checkLps(now), []);
      // Aero's price disagrees with the oracle: don't touch the position.
      t.oracle = price * 1.05;
      const events = await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS);
      assert.deepEqual(events.map((e) => e.kind), ['failed']);
      assert.equal(t.db.currentLp(1)!.tokenId, before.row.tokenId, 'still in place');
      assert.equal(t.db.currentLp(1)!.step, 'open', 'nothing was started, so farming goes on and the range is looked at again');
      assert.deepEqual(await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS + 60_000), [], 'told once, tried again later');
      t.oracle = null;
      now += 2 * 60 * 60 * 1000;
      // The price went back and forth above, which earned more fees.
      before = (await t.farm.lpStatus(t.u()))!;
      [treasury0, friend0, worth0, gas0] = [await pub.getBalance({ address: TREASURY }), await pub.getBalance({ address: friend }), await worth(t), gasSpent(t)];
    }
    const events = await t.farm.checkLps(now + LP_OUT_BEFORE_MOVE_MS);
    assert.deepEqual(events.map((e) => e.kind), ['moved'], events[0]?.note ?? '');
    const s = (await t.farm.lpStatus(t.u()))!;
    assert.ok(s.earning && s.row.moves === i + 1 && s.row.step === 'open' && s.row.holdbackWei === 0n);
    assert.equal(await nftCount(t), 1n);

    const newFees = s.row.feesWei - before.row.feesWei;
    near(newFees, before.waitingFeesWei, before.waitingFeesWei / 100n + 1n, 'fees counted once');
    const [paid, referral] = [(await pub.getBalance({ address: TREASURY })) - treasury0, (await pub.getBalance({ address: friend })) - friend0];
    near(paid + referral, newFees / 10n, 2n, 'our share is 10% of the fees, nothing of the deposit');
    near(referral, (paid + referral) * 30n / 100n, 2n, 'the referrer gets 30% of it');
    assert.equal(t.u().feeOwedWei, 0n);
    near(await worth(t), worth0 - paid - referral - (gasSpent(t) - gas0), DEPOSIT / 200n, 'a move costs only gas, our share and the swap');
    now += 24 * 60 * 60 * 1000;
    if (next) price = start * 1.0;
  }
  ok('fees, moves after ETH falls and rises, the waiting time, the price guard, our 10% and the referral share');

  // Closing works even when the price can't be trusted: the dollars are handed over as they are.
  t.oracle = 1;
  const usdt0 = await token(ADDR.USDT0, t.account.address);
  const closed = await t.farm.closeLp(t.u());
  assert.match(closed.note!, /stayed in USDT0/);
  assert.ok((await token(ADDR.USDT0, t.account.address)) > usdt0 && (await nftCount(t)) === 0n && t.db.currentLp(1) === null);
  ok('closing never depends on the price check');
}

async function testWithdrawEverything() {
  const t = await newUser({}, '0.25');
  await t.farm.openLp(t.u(), DEPOSIT);
  const dest = privateKeyToAccount(testKey()).address;
  t.fault = { at: 1, after: false, sent: 0 };
  await assert.rejects(t.farm.send(t.u(), dest, 'everything'));
  assert.equal(await pub.getBalance({ address: dest }), 0n, 'nothing is sent while the position is still open');
  t.fault = null;
  await t.farm.send(t.u(), dest, 'everything');
  near(await pub.getBalance({ address: dest }), parseEther('0.25') - gasSpent(t), DEPOSIT / 50n, 'all ETH arrived, the position included');
  assert.equal(await nftCount(t), 0n);
  assert.ok((await token(ADDR.WETH, t.account.address)) < 10n ** 13n);
  ok('"Withdraw everything" closes the position first, and sends nothing if that fails');
}

async function testGone() {
  const t = await newUser();
  await t.farm.openLp(t.u(), DEPOSIT);
  const id = t.db.currentLp(1)!.tokenId!;
  const data = encodeFunctionData({ abi: [{ type: 'function', name: 'transferFrom', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], outputs: [] }], functionName: 'transferFrom', args: [t.account.address, WHALE, id] });
  await sendAs(t.account.address, { to: ADDR.AERO_POSITIONS, data });
  assert.deepEqual((await t.farm.checkLps()).map((e) => e.kind), ['gone']);
  assert.equal(t.db.currentLp(1), null);
  assert.deepEqual(await t.farm.checkLps(), []);

  // An RPC that is down must not look like "gone".
  const s = await newUser();
  await s.farm.openLp(s.u(), DEPOSIT);
  const pubOf = s.farm as unknown as { pub: typeof pub };
  const good = pubOf.pub;
  pubOf.pub = makePublicClient('http://127.0.0.1:9');
  await assert.rejects(s.farm.checkLps());
  pubOf.pub = good;
  assert.ok(s.db.currentLp(1)?.tokenId, 'kept');
  ok('a position moved out with the private key is noticed; an RPC outage is not mistaken for that');
}

/** An RPC server that lags behind says "no such position" about one that is there. Nothing may be given up for that. */
async function testLaggingRpc() {
  const t = await newUser();
  await t.farm.openLp(t.u(), DEPOSIT);
  const id = t.db.currentLp(1)!.tokenId;
  const inner = t.farm as unknown as { pub: typeof pub };
  const answer = (change: (r: { status: string; result?: unknown }[]) => void) => {
    inner.pub = Object.assign(Object.create(pub), {
      multicall: async (args: Parameters<typeof pub.multicall>[0]) => {
        const r = (await pub.multicall(args)) as { status: string; result?: unknown }[];
        if (args.allowFailure) change(r);
        return r;
      },
    });
  };
  const missing = () => answer((r) => void r.splice(3, 1, { status: 'failure' }));
  const now = Date.now();
  missing();
  assert.deepEqual(await t.farm.checkLps(now), []);
  assert.deepEqual(await t.farm.checkLps(now + 60_000), [], 'nor a minute later');
  inner.pub = pub;
  assert.deepEqual(await t.farm.checkLps(now + 120_000), []);
  assert.deepEqual([t.db.currentLp(1)!.tokenId, t.db.currentLp(1)!.missingSince], [id, null], 'found again');
  answer((r) => void r.splice(0, 4, { status: 'success', result: 1n }, r[1], r[2], { status: 'failure' }));
  await t.farm.checkLps(now + 10 * 60_000);
  assert.equal(t.db.currentLp(1)!.missingSince, null, 'an answer from an old block counts for nothing');

  const eth = await pub.getBalance({ address: t.account.address });
  missing();
  await assert.rejects(t.farm.closeLp(t.u()), /still checking/, 'never "closed" when nothing was taken out');
  assert.equal(t.db.currentLp(1)!.tokenId, id);
  inner.pub = pub;
  assert.deepEqual((await t.farm.checkLps(now + 20 * 60_000)).map((e) => e.kind), ['closed'], 'finished by the next check');
  near((await pub.getBalance({ address: t.account.address })) - eth, DEPOSIT, DEPOSIT / 50n, 'the ETH came back');
  ok('a lagging RPC never makes the bot forget a position, or say "closed" too early');
}

/** Aero's swap keeps failing: the way out must still work, for the position and for everything else. */
async function testBrokenSwap() {
  const broken = (t: TestUser) => {
    const ctxFor = t.farm.ctxFor.bind(t.farm);
    t.farm.ctxFor = (u) => {
      const ctx = ctxFor(u);
      const real = ctx.wallet;
      const sendTransaction = async (args: { to?: Address | null }) => {
        if (args.to === ADDR.AERO_ROUTER) throw new Error('swap broken: nonce too low');
        return real.sendTransaction(args as Parameters<typeof real.sendTransaction>[0]);
      };
      return { ...ctx, wallet: Object.assign(Object.create(real), { sendTransaction }) as typeof real };
    };
  };
  const [a, b] = await Promise.all([newUser(), newUser({}, '0.3')]);
  await a.farm.openLp(a.u(), DEPOSIT);
  broken(a);
  await assert.rejects(a.farm.closeLp(a.u()), /swap broken/, 'worth another try first');
  const second = await a.farm.closeLp(a.u());
  assert.match(second.note!, /stayed in USDT0.*didn't work/);
  assert.ok(a.db.currentLp(1) === null && (await nftCount(a)) === 0n && (await token(ADDR.USDT0, a.account.address)) > 50_000_000n);

  await b.farm.openLp(b.u(), DEPOSIT);
  await supplyEthToTydro(b.farm.ctxFor(b.u()), parseEther('0.05'));
  broken(b);
  const dest = privateKeyToAccount(testKey()).address;
  await b.farm.send(b.u(), dest, 'everything');
  assert.ok((await token(ADDR.USDT0, dest)) > 50_000_000n && (await pub.getBalance({ address: dest })) > parseEther('0.18'), 'dollars, ETH and the Tydro part all arrived');
  ok('a swap that keeps failing blocks neither closing nor "Withdraw everything"');
}

async function testGasKept() {
  const t = await newUser({}, '0.3');
  await t.farm.openLp(t.u(), DEPOSIT);
  const dest = privateKeyToAccount(testKey()).address;
  await assert.rejects(t.farm.send(t.u(), dest, { asset: 'eth', amount: parseEther('0.0996') }), /needs 0\.0005 ETH/);
  await t.farm.send(t.u(), dest, { asset: 'eth', amount: 'max' });
  assert.ok((await pub.getBalance({ address: t.account.address })) >= base.gasReserveWei, 'gas for the position stays');
  await t.farm.send(t.u(), dest, 'rest');
  assert.ok(t.db.currentLp(1)?.tokenId, '"the rest" leaves the position');
  await t.farm.closeLp(t.u());
  assert.ok((await pub.getBalance({ address: t.account.address })) > (DEPOSIT * 98n) / 100n, 'and it can still be closed');
  ok('withdrawing all ETH keeps the gas an open position needs');
}

/** The price came back while a move was waiting, and money the user set aside with their own key is not "fees". */
async function testMoveNotNeededAndAside() {
  const t = await newUser();
  await t.farm.openLp(t.u(), DEPOSIT);
  const row = t.db.currentLp(1)!;
  t.db.updateLp(row.id, { step: 'moving' });
  assert.deepEqual(await t.farm.checkLps(), []);
  assert.deepEqual([t.db.currentLp(1)!.step, t.db.currentLp(1)!.tokenId, t.db.currentLp(1)!.moves], ['open', row.tokenId, 0], 'left where it is');

  const liquidity = (await pub.readContract({ address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi, functionName: 'positions', args: [row.tokenId!] }))[7];
  await sendAs(t.account.address, { to: ADDR.AERO_POSITIONS, data: encodeFunctionData({ abi: aeroPositionsAbi, functionName: 'decreaseLiquidity', args: [{ tokenId: row.tokenId!, liquidity: liquidity / 2n, amount0Min: 0n, amount1Min: 0n, deadline: 10n ** 12n }] }) });
  const s = (await t.farm.lpStatus(t.u()))!;
  near(s.valueWei, DEPOSIT, DEPOSIT / 50n, 'still shown as part of the position');
  assert.ok(s.waitingFeesWei < DEPOSIT / 1000n, 'not shown as fees');
  await t.farm.closeLp(t.u());
  assert.ok(t.db.getLp(row.id)!.feesWei < DEPOSIT / 1000n, 'and we take no share of it');
  ok('no needless move when the price is back, and never a share of the deposit');
}

/** USDT0 left in the wallet by a close must not be sold into Velodrome's shallow pool. */
async function testLeftoverDollars() {
  const t = await newUser({}, '0.05');
  const me = t.account.address;
  await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [me, 100_000_000n] }) });
  t.oracle = 1;
  const kept = await t.farm.runUser(t.u(), true);
  assert.ok(kept.notes.some((x) => /USDT0 stays/.test(x)) && (await token(ADDR.USDT0, me)) >= 100_000_000n, 'kept at a bad moment');
  t.oracle = null;
  const all = async () => {
    const [p, own, price] = await Promise.all([t.farm.portfolio(t.u()), worth(t), readPool({ pub })]);
    return own + p.tydroWeth + BigInt(Math.floor(Number(p.usdcE) * price.sqrt * price.sqrt));
  };
  const [before, spent] = [await all(), gasSpent(t)];
  const r = await t.farm.runUser(t.u(), true);
  assert.ok(actions(r).includes('Aero: swap USDT0 -> WETH') && !actions(r).includes('Velodrome: swap USDT0 -> ETH'), actions(r).join(', '));
  assert.ok((await token(ADDR.USDT0, me)) < 10_000n);
  near(await all(), before - (gasSpent(t) - spent), parseEther('0.0007'), 'sold at a fair price (about 1% of $100)');
  ok('bigger USDT0 amounts are swapped back on Aero at a fair price, or kept');
}

/** Stops the bot at every transaction of a flow, before and after it lands, and lets the background check finish it. */
async function testInterruptions(flow: 'open' | 'close' | 'move', users: TestUser[]) {
  let hits = 0;
  await each(users, async (t, i) => {
    const fault: Fault = { at: Math.floor(i / 2) + 1, after: i % 2 === 1, sent: 0 };
    const label = `${flow}, transaction ${fault.at}, ${fault.after ? 'after' : 'before'} landing`;
    const worth0 = await worth(t);
    t.fault = fault;
    const later = Date.now() + 10 * 60 * 60 * 1000;
    if (flow === 'move') {
      await t.farm.checkLps(later - LP_OUT_BEFORE_MOVE_MS);
      await t.farm.checkLps(later);
    } else {
      await (flow === 'open' ? t.farm.openLp(t.u(), DEPOSIT) : t.farm.closeLp(t.u())).catch((err) => assert.match(String(err), /test stop|still checking/, label));
    }
    const hit = fault.sent >= fault.at;
    if (hit) hits++;
    t.fault = null;
    for (let k = 1; k <= 3; k++) await t.farm.checkLps(later + k * 2 * 60 * 60 * 1000);

    const row = t.db.currentLp(1);
    const count = await nftCount(t);
    if (flow === 'close') assert.ok(row === null && count === 0n, `${label}: closed`);
    else if (flow === 'open' && fault.at === 1 && !fault.after) assert.ok(row === null && count === 0n, `${label}: nothing had happened`);
    else assert.ok(row?.step === 'open' && row.tokenId !== null && count === 1n, `${label}: one open position (${row?.step}, ${count})`);
    near(await worth(t), worth0, DEPOSIT / 100n, `${label}: no money lost`);
    if (flow === 'close') assert.ok((await token(ADDR.WETH, t.account.address)) < 10n ** 13n && (await token(ADDR.USDT0, t.account.address)) < 5_000_000n, `${label}: all back in ETH`);
  });
  assert.ok(hits >= 6, `${flow}: only ${hits} interruptions happened`);
  ok(`${flow}: stopped at ${hits} different points, always finished by itself with no money lost`);
}

const many = (n: number) => Promise.all(Array.from({ length: n }, () => newUser()));
const opened = async (n: number) => {
  const users = await many(n);
  await each(users, (t) => t.farm.openLp(t.u(), DEPOSIT));
  return users;
};

/** Waits for all of them, so one run shows every failure. */
async function all(tests: Promise<unknown>[]) {
  const failed = (await Promise.allSettled(tests)).flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  for (const f of failed) {
    // Says why a transaction reverted: the fork is gone once the test ends.
    const stuck = /transaction with hash "(0x[0-9a-f]{64})"/.exec(String(f?.message))?.[1] as `0x${string}` | undefined;
    if (stuck) {
      const [tx, receipt, block, pool] = await Promise.all([pub.getTransaction({ hash: stuck }).catch(() => null), pub.getTransactionReceipt({ hash: stuck }).catch(() => null), pub.getBlock(), anvil('txpool_status', [])]);
      const nonce = tx && (await pub.getTransactionCount({ address: tx.from }));
      f.message = `${String(f.message).split('\n')[0]} [${receipt ? `mined by now, in block ${receipt.blockNumber}` : tx ? `still waiting: nonce ${tx.nonce}, account at ${nonce}, offers ${tx.maxFeePerGas}, base fee ${block.baseFeePerGas}` : 'unknown to the fork'}; pool ${JSON.stringify(pool)}]`;
    }
    const hash = /reverted on-chain \(tx (0x[0-9a-f]{64})\)/.exec(String(f?.message))?.[1] as `0x${string}` | undefined;
    if (!hash) continue;
    const [tx, receipt] = await Promise.all([pub.getTransaction({ hash }), pub.getTransactionReceipt({ hash })]);
    const again = await pub.call({ account: tx.from, to: tx.to, data: tx.input, value: tx.value }).then(() => 'works', (err) => err.shortMessage ?? String(err));
    f.message += ` [used ${receipt.gasUsed} of ${tx.gas} gas; the same call now: ${again}]`;
  }
  if (failed.length) throw new AggregateError(failed, failed.map((f) => `  - ${String(f?.message ?? f).split('\n')[0]}`).join('\n'));
}

async function main() {
  const part = process.argv[2];
  assert.ok(part === undefined || part === 'flows' || part === 'stops', 'use "flows", "stops" or nothing');
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);
  await setUpWhale();
  const start = usdPerEth(await readPool({ pub }));
  console.log(`ETH on Aero: $${start.toFixed(2)}`);

  if (part !== 'stops') await all([testLimits(), testDryRun(), testOpenRoundClose(), testWithdrawEverything(), testGone(), testLaggingRpc(), testBrokenSwap(), testGasKept(), testMoveNotNeededAndAside(), testLeftoverDollars()]);
  let movers: TestUser[] = [];
  if (part !== 'flows') {
    await all([
      opened(16).then((users) => (movers = users)),
      many(18).then((users) => testInterruptions('open', users)),
      opened(10).then((users) => testInterruptions('close', users)),
    ]);
  }
  // From here the price moves, so nothing else may run next to it.
  if (movers.length) {
    await movePrice(start * 0.75);
    await testInterruptions('move', movers);
    await movePrice(start);
  }
  if (part !== 'stops') await testMoves(start);
  console.log(`\nYield farming fork test passed${part ? ` (${part})` : ''}`);
}
main().catch((e) => {
  console.error(e instanceof AggregateError ? `FAILED:\n${e.message}` : e);
  process.exit(1);
});
