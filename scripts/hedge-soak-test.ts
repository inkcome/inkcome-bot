// "Price protection" over a long run on a local fork of Ink (no real funds): three users with protection, and one
// without for comparison, through a market that moves for about two days, 40 minutes at a time. Ranges get moved,
// protections are switched off and on, farming rounds run in between, and Nado pays out late. After every step
// the test checks that nothing is left to do, and at the end that every dollar is accounted for.
// With "chaos", one request to Nado in eight fails, sometimes after Nado has already done what was asked.
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) FORK_RPC_URL=http://127.0.0.1:8545 npx tsx scripts/hedge-soak-test.ts [chaos] [short]
import assert from 'node:assert/strict';
import { createWalletClient, encodeFunctionData, http, keccak256, parseEther, toHex, type Address } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi } from '../src/chain/abis.js';
import { ADDR } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { hedgeTiming, plan } from '../src/farm/hedge.js';
import { ethInPosition, readPool, usdPerEth } from '../src/farm/lp.js';
import { FarmService, type HedgeEvent } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmWalletClient } from '../src/farm/types.js';
import { NadoError, type NadoAccount, type NadoSteps } from '../src/nado/client.js';
import { FakeNado } from './lib/fake-nado.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { marketTools, WHALE } from './lib/market.js';

const CHAOS = process.argv.includes('chaos');
/** "short" is the version `npm run test:all` runs: 16 hours of market in place of two days. */
const STEPS = process.argv.includes('short') ? 24 : 72;
const STEP_MS = 40 * 60_000;
const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil, sendAs } = forkTools(pub);
const { setUpWhale, movePrice } = marketTools(pub);
const began = Date.now();
const secs = () => `${Math.round((Date.now() - began) / 1000)}s`;
let seed = 20261227;
const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const token = (t: Address, who: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const price = async () => usdPerEth(await readPool({ pub }));
const rules = { lowMargin: 0.1, restoreMargin: 0.2, slippageBps: 30 };

/** Nado on a bad day: a request fails before anything happens, or after Nado has done it and only the answer is lost. */
class ChaosNado extends FakeNado {
  on = false;
  failures = 0;
  private fail(lostAnswer = false): boolean {
    if (!this.on || rand() >= 1 / 8) return false;
    this.failures++;
    if (!lostAnswer) throw new NadoError('Nado answered 503: chaos', null);
    return true;
  }
  override async account(address: Address): Promise<NadoAccount> {
    this.fail();
    return super.account(address);
  }
  override async book() {
    this.fail();
    return super.book();
  }
  override async order(wallet: FarmWalletClient, address: Address, eth: number, limit: number, reduceOnly: boolean, steps: NadoSteps): Promise<void> {
    const lost = rand() < 0.5 && this.fail(true);
    if (!lost) this.fail();
    await super.order(wallet, address, eth, limit, reduceOnly, steps);
    if (lost) throw new NadoError('timeout: chaos, the order went through', null);
  }
  override async withdrawable(address: Address): Promise<bigint> {
    this.fail();
    return super.withdrawable(address);
  }
  override async txNonce(address: Address): Promise<number> {
    this.fail();
    return super.txNonce(address);
  }
  override async withdraw(wallet: FarmWalletClient, address: Address, usdt0: bigint, nonce: number): Promise<void> {
    const lost = rand() < 0.5 && this.fail(true);
    if (!lost) this.fail();
    await super.withdraw(wallet, address, usdt0, nonce);
    if (lost) throw new NadoError('timeout: chaos, the withdrawal went through', null);
  }
}

interface TestUser {
  name: string; account: PrivateKeyAccount; db: Db; farm: FarmService; nado: ChaosNado; u: () => ReturnType<Db['getUser']> & object;
  protect: boolean; deliverAt: number | null; delivered: bigint; events: HedgeEvent[]; switched: number; rounds: number;
  /** What happened to this user's protection, step by step: printed when a check fails. */
  log: string[];
  /** Cushions that landed while something else was using the wallet: the bot may never see those arrive. */
  hidden: number;
}
const base = {
  ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, gasReserveWei: parseEther('0.0005'), swapFeePpm: 0n, feeAddress: privateKeyToAccount(keccak256(toHex('soak treasury'))).address,
  LP_ENABLED: 'on', LP_FEE_PERCENT: 10, LP_MIN_USD: 50, LP_MAX_USD: 2000, LP_TOTAL_USD: 25_000, LP_RANGE_PERCENT: 15,
  HEDGE_ENABLED: 'on', HEDGE_MARGIN_PERCENT: 25, HEDGE_LOW_MARGIN_PERCENT: 10, HEDGE_RESTORE_MARGIN_PERCENT: 20, HEDGE_SLIPPAGE_BPS: 30, ADMIN_TELEGRAM_ID: 1,
} as const;

async function newUser(name: string, deposit: string, protect: boolean, startBlock: bigint): Promise<TestUser> {
  const account = privateKeyToAccount(keccak256(toHex(`price protection soak ${name}`)));
  await anvil('anvil_setBalance', [account.address, toHex(parseEther('2'))]);
  const db = new Db(':memory:');
  // Rounds that say GM and swap (ETH to dollars and back), so USDT0 of another kind passes through the wallet too.
  db.insertUser({ tgId: 1, walletId: 'w', address: account.address, strategy: { ...DEFAULT_STRATEGY, tydro: false, tydroStables: false, claimRewards: false }, state: { lastSwapAt: null, lastTydroAt: null }, active: false, referredBy: null });
  const farm = new FarmService(base, db);
  (farm as unknown as { pub: typeof pub }).pub = pub;
  const nado = new ChaosNado(pub, startBlock, await price());
  farm.useNado(nado);
  const wallet = createWalletClient({ account, chain: ink, transport: http(RPC) });
  const ctxFor = farm.ctxFor.bind(farm);
  farm.ctxFor = (u) => ({ ...ctxFor(u), wallet, slippageBps: 100, fetchRewards: async () => ({ usdc: null, points: null }) });
  farm.prices = async () => ({ eth: await price(), stable: 1 });
  const t: TestUser = { name, account, db, farm, nado, u: () => db.getUser(1)!, protect, deliverAt: null, delivered: 0n, events: [], switched: 0, rounds: 0, log: [], hidden: 0 };
  await farm.openLp(t.u(), parseEther(deposit));
  return t;
}

/** Everything the user has, in dollars. */
async function worthUsd(t: TestUser, p: number): Promise<number> {
  const me = t.account.address;
  const [eth, weth, usdt0, usdcE, status] = await Promise.all([pub.getBalance({ address: me }), token(ADDR.WETH, me), token(ADDR.USDT0, me), token(ADDR.USDC_E, me), t.farm.lpStatus(t.u())]);
  const placed = status ? status.valueWei + status.waitingFeesWei : 0n;
  return (Number(eth + weth + placed) / 1e18) * p + Number(usdt0 + usdcE) / 1e6 + t.nado.equity(me) + Number(t.nado.owed(me)) / 1e6;
}

/** Tries something the way a user's button would: a refusal or a failure is only noted. */
const attempt = async (t: TestUser, what: string, fn: () => Promise<unknown>) => fn().then(() => true, (err) => {
  if (!CHAOS && !/still waiting|on its way|not fully closed|no longer possible|already/.test(String(err?.message))) throw new Error(`${t.name}: ${what} failed: ${err?.message}`);
  return false;
});

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  useInkFees(RPC);
  keepMining(pub);
  hedgeTiming.creditWaitMs = 600;
  hedgeTiming.creditPollMs = 150;
  await setUpWhale();
  const startBlock = await pub.getBlockNumber();
  const start = await price();
  const users = [await newUser('small', '0.3', true, startBlock), await newUser('medium', '0.5', true, startBlock), await newUser('large', '0.9', true, startBlock), await newUser('unprotected', '0.5', false, startBlock)];
  everyone = users;
  const worth0 = new Map<TestUser, number>();
  for (const t of users) {
    worth0.set(t, await worthUsd(t, start));
  }
  console.log(`ETH on Aero: $${start.toFixed(2)}. ${users.length} users, ${STEPS} steps of 40 minutes${CHAOS ? ', with chaos' : ''} (${secs()})`);

  // One clock for buttons and for the watcher's looks.
  let now = Date.now();
  let [p, low, high, moves, step] = [start, start, start, 0, 0];
  for (const t of users) if (t.protect) assert.equal((await t.farm.hedgeOn(t.u(), now)).note?.kind, 'on');
  const deliver = async (t: TestUser) => {
    const amount = t.nado.delivered(t.account.address);
    if (amount > 0n) await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [t.account.address, amount] }) });
    t.delivered += amount;
    t.deliverAt = null;
    if (amount > 0n) t.log.push(`step ${step}: Nado paid out ${Number(amount) / 1e6}`);
  };
  /** One look by the watcher: positions first, then protections. Returns whether Nado failed during it. */
  const look = async (t: TestUser): Promise<boolean> => {
    const failures = t.nado.failures;
    for (const e of await t.farm.checkLps(now)) if (e.kind === 'moved') moves++;
    const events = await t.farm.checkHedges(now);
    t.events.push(...events);
    const row = t.db.currentHedge(1);
    t.log.push(`step ${step}: look -> ${events.map((e) => `${e.kind} ${e.usd ?? ''} ${e.note ?? ''}`).join(', ') || 'nothing'}; now ${row ? `${row.step}, expects ${Number(row.expectUsdt0) / 1e6}, base ${Number(row.baseUsdt0) / 1e6}, tries ${row.sellTries}` : 'no protection'}; wallet USDT0 ${Number(await token(ADDR.USDT0, t.account.address)) / 1e6}`);
    if (!CHAOS) assert.deepEqual(events.filter((e) => e.kind === 'failed').map((e) => e.note), [], `${t.name}: a failure without chaos`);
    return t.nado.failures > failures;
  };

  for (step = 1; step <= STEPS; step++) {
    // A market that wanders between -30% and +30% of where it started, up to 5% a step.
    const next = Math.min(start * 1.3, Math.max(start * 0.7, p * (1 + (rand() - 0.5) * 0.1)));
    // The whale can't trade to a price the market is practically at already (at the edges of the corridor, or a tiny step).
    if (Math.abs(next / (await price()) - 1) > 0.003) {
      await movePrice(next);
      p = next;
    }
    [low, high] = [Math.min(low, p), Math.max(high, p)];
    now += STEP_MS;
    for (const t of users) {
      t.nado.price = p * (1 + (rand() - 0.5) * 0.002);
      t.nado.on = CHAOS;
      if (t.deliverAt !== null && step >= t.deliverAt) await deliver(t);
      const failuresBefore = t.nado.failures;
      await look(t);

      // Now and then the user does something.
      const dice = rand();
      const hedge = t.db.currentHedge(1);
      if (t.protect && dice < 0.08 && hedge?.step === 'open') {
        if (await attempt(t, 'switching off', () => t.farm.hedgeOff(t.u(), now))) t.switched++;
        t.log.push(`step ${step}: switched off, Nado owes ${Number(t.nado.owed(t.account.address)) / 1e6}`);
      } else if (t.protect && dice < 0.3 && !hedge && t.db.currentLp(1)?.step === 'open' && !(await t.farm.hedgeOffer(t.u()).catch(() => ({ blocked: 'eth' }))).blocked) {
        if (await attempt(t, 'switching on', () => t.farm.hedgeOn(t.u(), now))) t.switched++;
      } else if (dice > 0.86 && dice <= 0.9 && hedge?.step === 'withdrawing' && t.nado.owed(t.account.address) > 0n) {
        // Nado pays out at the very moment something else is using the wallet.
        await (t.farm as unknown as { locked: (id: number, fn: () => Promise<unknown>) => Promise<unknown> }).locked(1, () => deliver(t));
        t.hidden++;
        t.log.push(`step ${step}: the payout landed while the wallet was busy`);
      } else if (dice > 0.9) {
        // A round can fail by itself here: this market is only moved on Aero, so far from the start the other
        // exchanges' prices no longer fit and the round refuses its swap. That is the round's business, not the protection's.
        await t.farm.runUser(t.u(), true).catch((err) => t.log.push(`step ${step}: the farming round failed: ${String(err?.message).split('\n')[0]}`));
        t.rounds++;
        t.log.push(`step ${step}: farming round; wallet USDT0 ${Number(await token(ADDR.USDT0, t.account.address)) / 1e6}`);
        await look(t);
      }
      if (t.deliverAt === null && t.nado.owed(t.account.address) > 0n) t.deliverAt = step + 1 + Math.floor(rand() * 3);

      // After a step in which Nado answered every time (looks and buttons alike), nothing is left to do: the bet is
      // where the rule wants it.
      const troubled = t.nado.failures > failuresBefore;
      t.nado.on = false;
      const [row, lp, account] = [t.db.currentHedge(1), t.db.currentLp(1), await t.nado.account(t.account.address)];
      assert.ok(account.shortEth > -1e-9, `${t.name}, step ${step}: a long position of ${-account.shortEth} ETH`);
      assert.equal(t.nado.liquidations, 0, `${t.name}, step ${step}: Nado closed the bet by force`);
      assert.ok(!t.protect || t.db.currentHedges().length <= 1);
      if (!t.protect) assert.ok(row === null && account.shortEth === 0 && !account.exists, 'the user without protection never touches Nado');
      if (row?.step === 'open' && lp?.step === 'open' && lp.tokenId !== null && !troubled) {
        const target = (await ethInPosition({ pub }, lp)).eth;
        const todo = plan({ targetEth: target, shortEth: account.shortEth, equityUsd: account.equityUsd, price: account.price, minOrderUsd: account.minOrderUsd, sizeStep: account.sizeStep }, rules);
        assert.equal(todo, null, `${t.name}, step ${step}: the bet is ${account.shortEth} ETH, the position holds ${target} ETH, and the rule still wants ${JSON.stringify(todo)}`);
      }
      if (!row) assert.ok(account.shortEth === 0, `${t.name}, step ${step}: a bet of ${account.shortEth} ETH without a protection`);
    }
    if (step % 12 === 0) console.log(`    step ${step}: ETH $${p.toFixed(0)} (${((p / start - 1) * 100).toFixed(0)}%), ${moves} range moves, bets ${users.filter((t) => t.protect).map((t) => t.nado.orders.length).join('/')} orders (${secs()})`);
  }

  // The end: Nado behaves again, every protection is switched off, every cushion comes back, every position is closed.
  for (const t of users) {
    t.nado.on = false;
    for (let tries = 0; t.db.currentHedge(1) && tries < 60; tries++) {
      now += 11 * 60_000; // past the wait after a failure
      const row = t.db.currentHedge(1)!;
      if (row.step !== 'withdrawing') await t.farm.hedgeOff(t.u(), now).catch(() => {});
      await deliver(t);
      await look(t);
    }
    assert.equal(t.db.currentHedge(1), null, `${t.name}: a protection that never ended (${t.db.currentHedge(1)?.step})`);
    await deliver(t);
    await t.farm.closeLp(t.u());
    const account = await t.nado.account(t.account.address);
    assert.ok(account.shortEth === 0 && Math.abs(account.equityUsd) < 3 && t.nado.owed(t.account.address) === 0n, `${t.name}: left on Nado: bet ${account.shortEth} ETH, $${account.equityUsd.toFixed(2)}, owed ${t.nado.owed(t.account.address)}`);
    // Opening a position can leave a crumb of WETH, which the next farming round unwraps. More than that is not a crumb.
    assert.ok((await token(ADDR.WETH, t.account.address)) < parseEther('0.0001'), `${t.name}: WETH left in the wallet`);

    // The books: what the records say went to Nado is what Nado counted, and what they say came back is what Nado sent.
    const rows = [];
    for (let id = 1; t.db.getHedge(id); id++) rows.push(t.db.getHedge(id)!);
    const [sent, counted, back] = [rows.reduce((s, r) => s + (r.depositedAt !== null ? r.marginUsdt0 : 0n), 0n), t.nado.counted(t.account.address), rows.reduce((s, r) => s + (r.returnedUsdt0 ?? 0n), 0n)];
    assert.equal(sent, counted, `${t.name}: the records say ${sent} USDT0 went to Nado, Nado counted ${counted}`);
    const off = Math.abs(Number(back - t.delivered)) / 1e6;
    // A cushion that lands while a farming round runs can be swapped before the bot has seen all of it: its record then says what was asked for.
    assert.ok(off <= 0.02 * rows.length + (CHAOS ? 2 : 0.5), `${t.name}: the records say ${Number(back) / 1e6} USDT0 came back, Nado sent ${Number(t.delivered) / 1e6}`);
    // With chaos a start can fail before anything left the wallet, and is then cancelled: that is the right ending for it.
    const unexpected = t.events.filter((e) => !CHAOS && (e.kind === 'cancelled' || e.kind === 'failed'));
    assert.deepEqual(unexpected.map((e) => e.kind), [], `${t.name}: events that should not happen here`);
    const unseen = t.events.filter((e) => e.kind === 'unseen').length;
    assert.ok(unseen <= t.hidden, `${t.name}: ${unseen} cushions were never seen arriving, but only ${t.hidden} landed while the wallet was busy`);
    assert.equal(t.nado.liquidations, 0);
  }

  const end = await price();
  console.log(`\nThe market went from $${start.toFixed(0)} to $${end.toFixed(0)} (${((end / start - 1) * 100).toFixed(0)}%), between $${low.toFixed(0)} and $${high.toFixed(0)}; ${moves} range moves`);
  for (const t of users) {
    const change = (await worthUsd(t, end)) - worth0.get(t)!;
    // The spare ETH in the wallet moves with the market for everyone; what protection changes is the rest.
    const spare = (2 - Number(t.db.getLp(1)!.depositWei) / 1e18) * (end - start);
    const thin = t.events.filter((e) => e.kind === 'thin').length;
    // What the bets themselves made or lost, fees included: everything that came back from Nado less everything that went there.
    let bets = 0;
    for (let id = 1; t.db.getHedge(id); id++) bets += Number((t.db.getHedge(id)!.returnedUsdt0 ?? 0n) - t.db.getHedge(id)!.marginUsdt0) / 1e6;
    const put = (Number(t.db.getLp(1)!.depositWei) / 1e18) * start;
    console.log(`  ${t.name.padEnd(12)} put in $${put.toFixed(0)}; all but the spare ETH: ${change - spare >= 0 ? '+' : ''}$${(change - spare).toFixed(2)}${t.protect ? `, of which the bets ${bets >= 0 ? '+' : ''}$${bets.toFixed(2)}` : ''}${t.protect ? ` | ${t.nado.orders.length} orders, switched ${t.switched} times, ${t.rounds} farming rounds, bet cut ${thin} times, ${rowsOf(t)} protections, ${t.nado.failures} failed requests` : ` | ${t.rounds} farming rounds`}`);
  }
  console.log('  ("All but the spare ETH" also holds what farming rounds and the cushion miss while they sit in dollars: this market moves about 15% a day, far more than a real one.)');
  console.log(`\nPrice protection soak test passed${CHAOS ? ' (chaos)' : ''} (${secs()})`);
}
const rowsOf = (t: TestUser) => {
  let n = 0;
  while (t.db.getHedge(n + 1)) n++;
  return n;
};
let everyone: TestUser[] = [];
main().catch((e) => {
  for (const t of everyone) console.error(`\n--- ${t.name} ---\n${t.log.filter((l) => !/look -> nothing; now open/.test(l)).join('\n')}`);
  console.error(e);
  process.exit(1);
});
