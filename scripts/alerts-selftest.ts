// Checks points, deposit and low-balance alerts, weekly reports, presets, and upgrading an existing database.
// Reads live Ink and Merkl; sends nothing on-chain and nothing to Telegram.
// Run: npx tsx scripts/alerts-selftest.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther, type Address } from 'viem';
import { createBot, depositText, formatPoints, lowBalanceText, pointsText, reportText } from '../src/bot.js';
import { ADDR } from '../src/chain/addresses.js';
import { readBalances, type WatchedBalances } from '../src/chain/balances.js';
import { makePublicClient } from '../src/chain/client.js';
import { fetchRates, fetchRewards, parseRates, parseRewards } from '../src/chain/merkl.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import type { CycleResult } from '../src/farm/runner.js';
import { FarmService, interestSince, WEEK_MS, type PointsSummary, type WeeklyReport } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, PRESETS, presetOf } from '../src/farm/types.js';
import { createTick } from '../src/scheduler.js';
import { createWatch } from '../src/watcher.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const DAY = 24 * 60 * 60 * 1000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const state = { lastSwapAt: null, lastTydroAt: null };
const addUser = (db: Db, tgId: number, active = true) =>
  db.insertUser({ tgId, walletId: `w${tgId}`, address: addr(tgId), strategy: DEFAULT_STRATEGY, state, active, referredBy: null });
const ok = (msg: string) => console.log(`OK  ${msg}`);

function testUpgrade() {
  const dir = mkdtempSync(join(tmpdir(), 'farm-upgrade-test-'));
  try {
    // The database as the version now in production creates it.
    const path = join(dir, 'live.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE users (tg_id INTEGER PRIMARY KEY, wallet_id TEXT NOT NULL, address TEXT NOT NULL, strategy TEXT NOT NULL,
      state TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ref_code TEXT, referred_by INTEGER, fee_owed_wei TEXT NOT NULL DEFAULT '0')`);
    const { claimRewards: _new, ...oldStrategy } = { ...DEFAULT_STRATEGY, swapsPerWeek: 4 };
    old.prepare("INSERT INTO users VALUES (7, 'w7', ?, ?, ?, 1, 1, 'abcd1234', NULL, '55')").run(addr(7), JSON.stringify(oldStrategy), JSON.stringify({ lastSwapAt: 5, lastTydroAt: 6 }));
    old.close();
    for (const pass of ['first start', 'restart']) {
      const db = new Db(path);
      const u = db.getUser(7)!;
      assert.deepEqual([u.walletId, u.active, u.feeOwedWei, u.refCode, u.state.lastSwapAt], ['w7', true, 55n, 'abcd1234', 5], `${pass}: user kept`);
      assert.deepEqual(u.strategy, { ...oldStrategy, claimRewards: true }, `${pass}: own settings kept, claiming on`);
      assert.equal(u.lowAlertedAt, null);
      assert.equal(db.reportsDue(Date.now() - WEEK_MS, 10).length, 0, `${pass}: no report right after the update`);
      assert.equal(db.reportsDue(Date.now() + 1000, 10).length, 1, `${pass}: first report comes a week later`);
      db.close();
    }
    ok('existing database upgrades in place: users, settings and fees kept, no message burst after the update');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testMerklParsing() {
  const hash = `0x${'ab'.repeat(32)}`;
  const reward = (address: string, amount: string, pending = '0') => ({ token: { address, symbol: 'USDC' }, amount, pending, proofs: [hash], root: hash });
  const r = parseRewards([
    { chain: { id: 8453 }, rewards: [reward(ADDR.USDC, '999')] },
    { chain: { id: 57073 }, rewards: [reward('0x4d8452d040A6ad28fa0421a95bB944425D137881', '777'), reward(ADDR.USDC, '5', '2'), reward(ADDR.TYDRO_POINTS, '9')] },
  ]);
  assert.equal(r.usdc?.earned, 5n, 'the other token called "USDC" and other chains are ignored');
  assert.equal(r.usdc?.pending, 2n);
  assert.equal(r.points?.earned, 9n);
  assert.deepEqual(parseRewards([]), { usdc: null, points: null }, 'new wallet');
  assert.throws(() => parseRewards({ error: 'x' }));
  assert.throws(() => parseRewards([{ chain: { id: 57073 }, rewards: [reward(ADDR.USDC, '-5')] }]), 'nonsense amounts are refused');

  const opp = (aToken: string, tvl: number, apr: number, points: string) => ({ explorerAddress: aToken, type: 'AAVE_NET_LENDING', apr, tvl, rewardsRecord: { breakdowns: [{ token: { address: ADDR.TYDRO_POINTS }, amount: points }] } });
  const rates = parseRates([opp(ADDR.TYDRO_AWETH, 1000, 0, parseEther('5').toString()), opp(ADDR.TYDRO_AUSDC, 2000, 4.2, parseEther('5').toString())]);
  assert.deepEqual(rates, { ethPointsPer100: 0.5, usdcPointsPer100: 0.25, usdcApr: 4.2 });
  assert.equal(parseRates([]), null, 'no live campaigns: rates left out');
  ok('Merkl answers: right tokens only, nonsense refused, missing campaigns handled');
}

function testInterest() {
  const before = { eth: 0n, usdc: 0n, aWeth: parseEther('1'), aUsdc: 100_000_000n, block: 1n, tydroAt: 0 };
  const now = { ...before, aWeth: parseEther('1.000001'), aUsdc: 100_010_000n, block: 2n };
  assert.deepEqual(interestSince(before, now, DAY), { eth: parseEther('0.000001'), usdc: 10_000n });
  assert.deepEqual(interestSince(before, { ...now, aUsdc: 150_000_000n, aWeth: 0n }, DAY), { eth: 0n, usdc: 0n }, "the user's own supplies and withdrawals aren't interest");
  ok('interest counts growth on Tydro, not money moved in or out');
}

async function testDeposits() {
  const cfg = { ...loadConfig(), DRY_RUN: false, gasReserveWei: parseEther('0.0005') };
  const db = new Db(':memory:');
  const farm = new FarmService(cfg, db);
  let chain: Omit<WatchedBalances, 'block'> = { eth: parseEther('0.01'), usdc: 0n, aWeth: 0n, aUsdc: 0n };
  let block = 100n;
  let during: (() => Promise<void>) | null = null;
  const inside = farm as unknown as { pub: unknown; locked<T>(id: number, fn: () => Promise<T>): Promise<T>; lastTxBlock: Map<number, bigint> };
  inside.pub = {
    multicall: async () => {
      const answer = [block, chain.eth, chain.usdc, chain.aWeth, chain.aUsdc];
      const hook = during;
      during = null;
      await hook?.();
      return answer;
    },
  };
  const arrived = async () => (await farm.checkDeposits()).map((d) => [d.eth, d.usdc]);
  addUser(db, 1);

  assert.deepEqual(await arrived(), [], 'first look only remembers');
  block++;
  chain = { ...chain, eth: chain.eth + parseEther('0.05'), usdc: 20_000_000n };
  assert.deepEqual(await arrived(), [[parseEther('0.05'), 20_000_000n]], 'deposit seen');
  assert.deepEqual(await arrived(), [], 'told once');
  block++;
  chain = { ...chain, eth: chain.eth + 700_000_000_000n, usdc: chain.usdc + 10_000n };
  assert.deepEqual(await arrived(), [], 'referral payouts and dust stay quiet');

  // The bot swaps back to ETH and claims USDC: more in the wallet, but not a deposit.
  await inside.locked(1, async () => {
    block++;
    inside.lastTxBlock.set(1, block);
    chain = { ...chain, eth: chain.eth + parseEther('0.02'), usdc: chain.usdc + 5_000_000n };
    assert.deepEqual(await arrived(), [], 'skipped while the bot is working');
  });
  assert.deepEqual(await arrived(), [], "the bot's own swaps and claims are not deposits");

  // A round that starts and ends while the balances are being read.
  during = () => inside.locked(1, async () => { chain = { ...chain, eth: chain.eth - parseEther('0.03') }; block++; });
  assert.deepEqual(await arrived(), [], 'outdated reading thrown away');
  assert.deepEqual(await arrived(), [], 'and no false alert afterwards');

  // An RPC server that is behind reports the balance from before the last transaction.
  const current = { chain, block };
  block -= 2n;
  chain = { ...chain, eth: chain.eth + parseEther('0.03') };
  assert.deepEqual(await arrived(), [], 'old block ignored');
  ({ chain, block } = current);

  // Low balance ends when enough ETH arrives.
  block++;
  chain = { ...chain, eth: parseEther('0.0004') };
  await arrived();
  db.setLowAlerted(1, 123);
  await arrived();
  assert.equal(db.getUser(1)!.lowAlertedAt, 123, 'still low');
  block++;
  chain = { ...chain, eth: parseEther('0.002') };
  assert.equal((await arrived()).length, 1);
  assert.equal(db.getUser(1)!.lowAlertedAt, null, 'farming can resume');

  // Interest between two rounds ends up in the report.
  chain = { ...chain, aUsdc: 100_000_000n };
  await farm.rememberBalances(1);
  db.setBalances(1, { ...db.getBalances(1)!, tydroAt: Date.now() - DAY });
  block++;
  chain = { ...chain, aUsdc: 100_010_000n };
  await inside.locked(1, async () => {});
  assert.equal(db.earningsSince(1, 0).interest_usdc, 10_000n);
  ok('deposits: one message each; bot actions, dust, old blocks and overlapping rounds never cause a false one');
}

async function testScheduler() {
  const db = new Db(':memory:');
  addUser(db, 1);
  addUser(db, 2);
  let low = true;
  const ran: number[] = [];
  const messages: string[] = [];
  const done: CycleResult = { results: [{ action: 'Ink: daily GM', hash: `0x${'aa'.repeat(32)}`, costWei: 1n, dryRun: false }], notes: [], state };
  const tick = createTick({
    db,
    farm: { isDue: () => true, isBusy: () => false, runUser: async (u) => { ran.push(u.tgId); return u.tgId === 1 && low ? { results: [], notes: ['low'], state, lowBalance: true } : done; } },
    onResult: async (id) => void messages.push(`result ${id}`),
    onError: async (id) => void messages.push(`error ${id}`),
    onLowBalance: async (u) => { messages.push(`low ${u.tgId}`); throw new Error('user blocked the bot'); },
  });
  await tick();
  await tick();
  await tick();
  assert.deepEqual(messages, ['low 1', 'result 2', 'result 2', 'result 2'], 'one low-balance message; others unaffected');
  assert.equal(ran.filter((id) => id === 1).length, 1, 'the empty wallet is not checked again every tick');
  low = false;
  db.setLowAlerted(1, null); // what the deposit check does
  messages.length = 0;
  await tick();
  assert.deepEqual(messages, ['result 1', 'result 2'], 'farming resumes after a deposit');
  ok('low balance: one message, no more checks every 5 minutes, resumes after a deposit');
}

async function testReports() {
  const db = new Db(':memory:');
  for (const id of [1, 2, 3, 4]) addUser(db, id, id !== 4);
  for (const id of [1, 2, 4]) db.logResults(id, [{ action: 'Ink: daily GM', hash: `0x${'aa'.repeat(32)}`, costWei: 1n, dryRun: false }]);
  const sent: number[] = [];
  const report: WeeklyReport = { activity: db.activitySince(1, 0), earnings: db.earningsSince(1, 0), points: null };
  const watch = createWatch({
    db,
    farm: { checkDeposits: async () => [], weeklyReport: async () => report },
    onDeposit: async () => {},
    onReport: async (u) => { sent.push(u.tgId); if (u.tgId === 1) throw new Error('user blocked the bot'); },
  });
  await watch();
  assert.deepEqual(sent, [], 'nobody is due in their first week');
  for (const id of [1, 2, 3, 4]) db.setLastReport(id, Date.now() - WEEK_MS - 1);
  await watch();
  await watch();
  assert.deepEqual(sent, [1, 2], 'sent once each; skips users without activity (3) and paused users (4)');

  const now = Date.now();
  db.savePoints(1, 3, now - 9 * DAY);
  db.savePoints(1, 4, now - 8 * DAY);
  db.savePoints(1, 6, now - 2 * DAY);
  assert.equal(db.pointsBefore(1, now - WEEK_MS)?.points, 4, 'compares with a week ago');
  assert.equal(db.pointsBefore(1, now - 30 * DAY)?.points, 3, 'or the oldest value');
  assert.equal(db.pointsBefore(2, now), null);
  db.logResults(2, [{ action: 'Tydro: claim rewards', hash: `0x${'bb'.repeat(32)}`, costWei: 1n, dryRun: false, claimedUsdc: 300_000n }]);
  db.logResults(2, [{ action: 'Tydro: claim rewards', costWei: 0n, dryRun: true, claimedUsdc: 300_000n }]);
  assert.equal(db.earningsSince(2, 0).reward_usdc, 300_000n, 'simulated claims are not counted as earned');
  ok('weekly report: once a week to farming users only; one failure does not block the rest');
}

function testMessages() {
  const prices = { eth: 1500, stable: 1 };
  const rates = { ethPointsPer100: 0.0083, usdcPointsPer100: 0.00497, usdcApr: 4.17 };
  const full: PointsSummary = { points: 12.345, gained: { points: 0.56, days: 7 }, usdcClaimed: 1_200_000n, usdcReady: 5n, usdcPending: 30_000n, rates };
  const empty: PointsSummary = { points: 0, gained: null, usdcClaimed: 0n, usdcReady: 0n, usdcPending: 0n, rates: null };
  const tiny: PointsSummary = { ...full, points: 0.00001, gained: { points: 0.00001, days: 1 } };
  const oneDay = { activity: { txCount: 0, gasWei: 0n, activeDays: 0, actions: [] }, earnings: { interest_eth: 0n, interest_usdc: 0n, reward_usdc: 0n }, points: { ...full, gained: { points: 1.75, days: 1 } } };
  assert.match(reportText(oneDay, null), /\(\+1\.75 in 1 day\)/);
  assert.match(pointsText(oneDay.points, true), /\+1\.75 in the last day/);
  const activity = { txCount: 9, gasWei: 100n, activeDays: 6, actions: ['Ink: daily GM', 'Tydro: supply ETH', 'Uniswap: swap ETH -> USDC.e'] };
  const portfolio = { eth: parseEther('0.0004'), weth: 0n, usdc: 0n, usdcE: 0n, usdt0: 0n, tydroWeth: 1n, tydroUsdc: 0n };
  const db = new Db(':memory:');
  addUser(db, 1, true);
  addUser(db, 2, false);
  const reserve = parseEther('0.0005');
  const deposit = (id: number, ethBalance: bigint) => ({ user: db.getUser(id)!, eth: parseEther('0.000001'), usdc: 20_000_000n, ethBalance });
  const all = [
    pointsText(full, true), pointsText(full, false), pointsText(empty, true), pointsText(tiny, true),
    reportText({ activity, earnings: { interest_eth: 5n, interest_usdc: 5n, reward_usdc: 310_000n }, points: full }, prices),
    reportText({ activity: { txCount: 0, gasWei: 0n, activeDays: 0, actions: [] }, earnings: { interest_eth: 0n, interest_usdc: 0n, reward_usdc: 0n }, points: null }, null),
    depositText(deposit(1, reserve * 2n), reserve, prices), depositText(deposit(2, reserve * 2n), reserve, null), depositText(deposit(1, 0n), reserve, prices),
    lowBalanceText(addr(1), portfolio, reserve),
  ];
  for (const m of all) assertValidTelegramHtml(m);
  assert.ok(all[0].includes('12.35') && all[0].includes('+0.56 in the last 7 days') && all[0].includes('1.7× more points'));
  assert.ok(all[4].includes('6 of 7') && all[4].includes('Tydro, Uniswap, Daily GM') && all[4].includes('0.31 USDC'));
  assert.ok(all[7].includes('Start airdrop farming') && all[8].includes('for gas'));
  assert.equal(formatPoints(0.008312), '0.0083');
  ok('all new messages are valid Telegram HTML');
  const plain = (s: string) => s.replace(/<\/?[^>]+>/g, '').replace(/&lt;/g, '<');
  console.log(`\n${[all[0], all[4], all[6], all[9]].map(plain).join('\n\n----------\n\n')}\n`);
}

async function testButtons() {
  for (const [name, s] of Object.entries(PRESETS)) assert.equal(presetOf({ ...s }), name);
  assert.equal(presetOf({ ...DEFAULT_STRATEGY, dailyGm: false }), null, 'changed settings are "Custom"');

  const cfg = { ...loadConfig(), DRY_RUN: true };
  const db = new Db(':memory:');
  addUser(db, 1);
  const { bot } = createBot(cfg, db, new FarmService(cfg, db), { restart: async () => {} });
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: method === 'getMe' ? { id: 1, is_bot: true, first_name: 'T', username: 'test_bot' } : { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } } as never;
  });
  await bot.init();
  let id = 1;
  const chat = { id: 1, type: 'private' as const, first_name: 'U' };
  const from = { id: 1, is_bot: false, first_name: 'U' };
  const press = async (data: string) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: id++, callback_query: { id: String(id), from, chat_instance: '1', data, message: { message_id: 1, date: 1, chat, text: 'x' } } });
    for (const c of calls) if (typeof c.payload.text === 'string' && c.method !== 'answerCallbackQuery') assertValidTelegramHtml(c.payload.text);
    return calls.map((c) => String(c.payload.text ?? '')).join('\n');
  };
  assert.match(await press('m:strategy'), /Strategy: ⚖️ Balanced/);
  assert.match(await press('ps:active'), /Strategy: 🔥 Active/);
  assert.deepEqual(db.getUser(1)!.strategy, PRESETS.active);
  await press('ps:custom');
  assert.deepEqual(db.getUser(1)!.strategy, PRESETS.active, 'opening Customize changes nothing');
  assert.match(await press('st:claim'), /Strategy: 🔧 Custom/);
  assert.equal(db.getUser(1)!.strategy.claimRewards, false);
  assert.match(await press('ps:balanced'), /Balanced/);
  assert.deepEqual(db.getUser(1)!.strategy, DEFAULT_STRATEGY);
  assert.match(await press('m:points'), /Your Tydro Ink Points|can't be read right now/);
  assert.match(await press('m:report'), /Your last 7 days/);
  ok('presets, Customize, points and report buttons work in the simulated bot');
}

async function testLive() {
  const pub = makePublicClient(process.env.INK_RPC_URL || undefined);
  const holder = ADDR.TYDRO_AUSDC; // holds Tydro's USDC, so it has a balance to compare
  const [[many], usdc] = await Promise.all([
    readBalances(pub, [holder, ...Array.from({ length: 149 }, (_, i) => addr(i + 1))]).then((b) => { assert.equal(b.length, 150); return b; }),
    pub.readContract({ address: ADDR.USDC, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }] as const, functionName: 'balanceOf', args: [holder] }),
  ]);
  assert.ok(many.block > 0n && many.usdc > 0n, 'live balances read in batches');
  assert.ok(Math.abs(Number(many.usdc - usdc)) <= Number(usdc) * 0.05, 'same balance as a direct read');
  ok('150 wallets read from live Ink in 2 requests');

  const rates = await fetchRates();
  console.log(rates ? `OK  live Tydro rates: $100 of ETH ${formatPoints(rates.ethPointsPer100)} points/day, USDC ${formatPoints(rates.usdcPointsPer100)} points/day and ${rates.usdcApr.toFixed(2)}% a year` : 'NOTE  Merkl lists no live Tydro rates right now (the bot leaves them out)');
  try {
    assert.deepEqual(await fetchRewards(addr(0x1234567)), { usdc: null, points: null });
    ok('live rewards lookup for an unused wallet');
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    console.log(`NOTE  Merkl can't be reached right now: ${err instanceof Error ? err.message : err}`);
  }
}

async function main() {
  testUpgrade();
  testMerklParsing();
  testInterest();
  await testDeposits();
  await testScheduler();
  await testReports();
  testMessages();
  await testButtons();
  await testLive();
}
main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
