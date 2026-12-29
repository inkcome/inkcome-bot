// End-to-end test of the farming strategy against a local fork of Ink mainnet (no real funds).
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npm run test:fork
// Runs everything; add "strategy" or "rewards" to run one half, or "sending" for sending all ETH (each needs its own
// anvil to run side by side).
import assert from 'node:assert/strict';
import { concat, createPublicClient, createWalletClient, custom, encodeAbiParameters, keccak256, type Hex, formatEther, formatUnits, http, parseEther, toHex, type Address, type PublicClient } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { ink } from 'viem/chains';
import { makePublicClient } from '../src/chain/client.js';
import { ADDR } from '../src/chain/addresses.js';
import { erc20Abi } from '../src/chain/abis.js';
import { getPortfolio, maxSendableEth, nextGmAt, sendEth, sendToken, withdrawEverything } from '../src/farm/actions.js';
import { CycleError, runCycle } from '../src/farm/runner.js';
import { payFee, swapFee } from '../src/farm/fees.js';
import type { WalletRewards } from '../src/chain/merkl.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { FarmService } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmCtx, type FarmState, type Portfolio } from '../src/farm/types.js';
import { forkTools } from './lib/fork.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
const account = privateKeyToAccount(generatePrivateKey());
const wallet = createWalletClient({ account, chain: ink, transport: http(RPC) });
const DAY = 86_400;

const { anvil, warp, fundUsdc, setMerklRoot } = forkTools(pub);
const chainNowMs = async () => Number((await pub.getBlock()).timestamp) * 1000;

const show = (label: string, p: Portfolio) =>
  console.log(`  ${label.padEnd(18)} ETH ${formatEther(p.eth).slice(0, 9).padEnd(9)} USDC ${formatUnits(p.usdc, 6).padEnd(7)} USDC.e ${formatUnits(p.usdcE, 6).slice(0, 7).padEnd(7)} USDT0 ${formatUnits(p.usdt0, 6).slice(0, 6).padEnd(6)} Tydro ${formatEther(p.tydroWeth).slice(0, 8)} ETH + ${formatUnits(p.tydroUsdc, 6).slice(0, 7)} USDC`);

function print(title: string, r: Awaited<ReturnType<typeof runCycle>>) {
  console.log(`\n${title}`);
  for (const x of r.results) console.log(`  tx  ${x.action}${x.note ? `  (${x.note})` : ''}`);
  for (const n of r.notes) console.log(`  note ${n}`);
}
const actions = (r: Awaited<ReturnType<typeof runCycle>>) => r.results.map((x) => x.action);

/** Rewards for two tokens with real Merkle proofs, laid out the way Merkl's contract checks them. */
function rewardTree(user: Address, usdc: bigint, points: bigint): { root: Hex; rewards: WalletRewards } {
  const leaf = (token: Address, amount: bigint) =>
    keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [user, token, amount]));
  const [a, b] = [leaf(ADDR.USDC, usdc), leaf(ADDR.TYDRO_POINTS, points)];
  const root = keccak256(BigInt(a) < BigInt(b) ? concat([a, b]) : concat([b, a]));
  return { root, rewards: { usdc: { earned: usdc, pending: 0n, proofs: [b], root }, points: { earned: points, pending: 0n, proofs: [a], root } } };
}

async function testRewards(base: Omit<FarmCtx, 'wallet' | 'address' | 'dryRun'>) {
  const user = privateKeyToAccount(generatePrivateKey());
  await anvil('anvil_setBalance', [user.address, `0x${parseEther('0.01').toString(16)}`]);
  const usdc = 3_000_000n; // 3 USDC
  const points = parseEther('2.5');
  const balance = (token: Address, who: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  if ((await balance(ADDR.USDC, ADDR.MERKL_DISTRIBUTOR)) < usdc * 2n) await fundUsdc(ADDR.MERKL_DISTRIBUTOR, usdc * 2n);
  assert.ok((await balance(ADDR.TYDRO_POINTS, ADDR.MERKL_DISTRIBUTOR)) >= points, 'Merkl holds points to pay out');

  const { root, rewards } = rewardTree(user.address, usdc, points);
  const ctx: FarmCtx = { ...base, address: user.address, wallet: createWalletClient({ account: user, chain: ink, transport: http(RPC) }), dryRun: false, fetchRewards: async () => rewards };
  const s = { ...DEFAULT_STRATEGY, dailyGm: false, tydro: false, swapsPerWeek: 0 };
  const fresh: FarmState = { lastSwapAt: null, lastTydroAt: null };

  // Proofs for a root that isn't live yet: nothing is sent, and the round carries on.
  let r = await runCycle(ctx, s, fresh, await chainNowMs(), true);
  assert.deepEqual(actions(r), [], 'no claim before the rewards root is live');

  await setMerklRoot(root);
  const dry = await runCycle({ ...ctx, dryRun: true }, s, fresh, await chainNowMs(), true);
  assert.ok(actions(dry).includes('Tydro: claim rewards') && dry.results.every((x) => !x.hash), 'test mode only simulates the claim');
  assert.equal(await balance(ADDR.TYDRO_POINTS, user.address), 0n);

  r = await runCycle(ctx, s, fresh, await chainNowMs(), true);
  print('Claim Tydro rewards:', r);
  assert.deepEqual(actions(r), ['Tydro: claim rewards', 'Approve USDC for Tydro', 'Tydro: supply USDC'], 'claimed USDC goes straight back to work');
  assert.equal(r.results[0].claimedUsdc, usdc);
  assert.equal(r.results[0].claimedPoints, points);
  assert.equal(await balance(ADDR.TYDRO_POINTS, user.address), points, 'points arrived in the wallet');
  // Tydro rounds down twice, on the way in and when reading the balance: that can take 2 units (0.000002 USDC).
  assert.ok((await getPortfolio(ctx)).tydroUsdc >= usdc - 2n, 'claimed USDC is earning on Tydro');

  // Same answer from Merkl's API again (it lags): the contract says it's all claimed, so nothing is sent.
  r = await runCycle(ctx, s, fresh, await chainNowMs(), true);
  assert.deepEqual(actions(r), [], 'never claims twice');

  // Merkl unreachable: the rest of the round still runs.
  const offline: FarmCtx = { ...ctx, fetchRewards: async () => { throw new Error('Merkl is down'); } };
  r = await runCycle(offline, { ...s, dailyGm: true }, fresh, await chainNowMs(), true);
  assert.deepEqual(actions(r), ['Ink: daily GM'], 'a failed claim does not stop the round');
  assert.ok(r.notes.some((n) => n.includes('tries again tomorrow')));
  console.log("Rewards claimed once through Merkl's contract, re-supplied, and never block a round: OK");
}

/**
 * anvil, but answering fee questions the way Alchemy does on the real Ink (the live bot's RPC): asked to fill in a
 * transaction, it says twice the base fee plus the tip, and viem adds 20% to that. That is more than viem's own estimate,
 * which the public RPC leaves it with, and it is what the network wants to see in the wallet on top of the amount.
 */
function likeAlchemy() {
  return custom({
    async request({ method, params }: { method: string; params: unknown }) {
      const ask = (m: string, p: unknown) => pub.request({ method: m as never, params: p as never }) as Promise<Hex>;
      const [tip, base] = [1_000_000n, (await pub.getBlock()).baseFeePerGas!];
      if (method === 'eth_maxPriorityFeePerGas') return toHex(tip);
      if (method === 'eth_gasPrice') return toHex(base + tip);
      if (method !== 'eth_fillTransaction') return ask(method, params);
      const [tx] = params as [Record<string, Hex>];
      const gas = tx.gas ?? (await ask('eth_estimateGas', [tx]));
      return { raw: '0x', tx: { type: '0x2', chainId: toHex(ink.id), accessList: [], input: tx.data ?? '0x', maxFeePerGas: toHex(2n * base + tip), maxPriorityFeePerGas: toHex(tip), ...tx, gas } };
    },
  }, { retryCount: 0 });
}

/** Sending all ETH leaves enough for the highest fee the transaction may cost, or the network refuses it. */
async function testSendingAll(base: Omit<FarmCtx, 'wallet' | 'address' | 'dryRun'>) {
  // What Ink charged on 2026-12-29. Set again before each send, because anvil lowers it with every empty block.
  const inkBaseFee = async () => {
    await anvil('anvil_setNextBlockBaseFeePerGas', [toHex(5_300_000)]);
    await anvil('evm_mine', []);
  };
  const newWallet = async (balance: string): Promise<FarmCtx> => {
    const user = privateKeyToAccount(generatePrivateKey());
    await anvil('anvil_setBalance', [user.address, toHex(parseEther(balance))]);
    await inkBaseFee();
    return { ...base, pub: createPublicClient({ chain: ink, transport: likeAlchemy() }) as PublicClient, address: user.address, wallet: createWalletClient({ account: user, chain: ink, transport: likeAlchemy() }), dryRun: false };
  };
  const someone = () => privateKeyToAccount(generatePrivateKey()).address as Address;
  const left = (ctx: FarmCtx) => pub.getBalance({ address: ctx.address });
  const DUST = parseEther('0.000001');

  let [ctx, to] = [await newWallet('0.0005'), someone()];
  await sendEth(ctx, to, 'max');
  assert.ok((await left(ctx)) < DUST, 'max: only dust stays');
  assert.equal((await pub.getBalance({ address: to })) > parseEther('0.0005') - DUST, true, 'max: the rest arrived');

  [ctx, to] = [await newWallet('0.0005'), someone()];
  assert.deepEqual((await withdrawEverything(ctx, to)).map((x) => x.action), ['Send ETH']);
  assert.ok((await left(ctx)) < DUST, 'everything: only dust stays');

  // The most the bot says can be sent, typed as a number.
  [ctx, to] = [await newWallet('0.0005'), someone()];
  const most = await maxSendableEth(ctx, to);
  await sendEth(ctx, to, most - most / 1_000_000n);
  assert.ok((await left(ctx)) < DUST, 'the most, as a number: only dust stays');

  // An address that is a contract, which needs more gas than a plain wallet.
  ctx = await newWallet('0.0005');
  await sendEth(ctx, ADDR.WETH, 'max');
  assert.ok((await left(ctx)) < DUST * 2n, 'to a contract: only dust stays');
  console.log("Sending all ETH through an RPC with Alchemy's fee answers: OK");
}

/** "Withdraw everything" through the bot's service: waiting rewards leave with the rest, and never block it. */
async function testWithdrawWithRewards(base: Omit<FarmCtx, 'wallet' | 'address' | 'dryRun'>) {
  for (const merklWorks of [true, false]) {
    const user = privateKeyToAccount(generatePrivateKey());
    await anvil('anvil_setBalance', [user.address, `0x${parseEther('0.01').toString(16)}`]);
    await fundUsdc(user.address, 5_000_000n);
    const { root, rewards } = rewardTree(user.address, 1_000_000n, parseEther('0.1'));
    await setMerklRoot(root);
    if (merklWorks) await fundUsdc(ADDR.MERKL_DISTRIBUTOR, 1_000_000n);

    const db = new Db(':memory:');
    db.insertUser({ tgId: 1, walletId: 'w', address: user.address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: true, referredBy: null });
    const cfg = { ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, gasReserveWei: base.gasReserveWei, swapFeePpm: 0n, feeAddress: null };
    const farm = new FarmService(cfg, db);
    const ctxFor = farm.ctxFor.bind(farm);
    farm.ctxFor = (u) => ({
      ...ctxFor({ ...u }),
      wallet: createWalletClient({ account: user, chain: ink, transport: http(RPC) }),
      slippageBps: 100,
      fetchRewards: async () => { if (!merklWorks) throw new Error('Merkl is down'); return rewards; },
    });
    assert.deepEqual(await farm.checkDeposits(), []);
    const dest = privateKeyToAccount(generatePrivateKey()).address;
    const sent = (await farm.send(db.getUser(1)!, dest, 'everything')).map((x) => x.action);
    assert.equal(sent.includes('Tydro: claim rewards'), merklWorks);
    const got = await pub.readContract({ address: ADDR.USDC, abi: erc20Abi, functionName: 'balanceOf', args: [dest] });
    assert.equal(got, merklWorks ? 6_000_000n : 5_000_000n, 'all USDC arrived');
    assert.ok((await pub.getBalance({ address: dest })) > parseEther('0.009'), 'ETH arrived');
    assert.equal(db.earningsSince(1, 0).reward_usdc, merklWorks ? 1_000_000n : 0n);
    assert.equal(db.getUser(1)!.active, false);
    assert.deepEqual(await farm.checkDeposits(), [], 'a withdrawal is not reported as a deposit');
    assert.ok(db.getBalances(1)!.eth < parseEther('0.0001'), 'new balances remembered');
  }
  console.log('Withdraw everything: collects waiting rewards first, and still works when Merkl is down: OK');
}

async function rewardsHalf(base: Omit<FarmCtx, 'wallet' | 'address' | 'dryRun'>) {
  await testRewards(base);
  await testWithdrawWithRewards(base);
}

async function main() {
  const part = process.argv[2];
  assert.ok(part === undefined || part === 'strategy' || part === 'rewards' || part === 'sending', 'use "strategy", "rewards", "sending" or nothing');
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  const base = { pub, gasReserveWei: parseEther('0.0005'), slippageBps: 100, fetchRewards: async (): Promise<WalletRewards> => ({ usdc: null, points: null }) };
  if (part === 'rewards') {
    await rewardsHalf(base);
    console.log('\nFork test passed (rewards half)');
    return;
  }
  if (part === 'sending') {
    await testSendingAll(base);
    console.log('\nFork test passed (sending)');
    return;
  }
  await anvil('anvil_setBalance', [account.address, `0x${parseEther('0.1').toString(16)}`]);
  await fundUsdc(account.address, 20_000_000n);
  console.log(`Test wallet ${account.address}: 0.1 ETH + 20 USDC on the fork`);

  const ctx: FarmCtx = { ...base, address: account.address, wallet, dryRun: false };
  const dry: FarmCtx = { ...base, address: account.address, wallet, dryRun: true };
  const s = DEFAULT_STRATEGY;
  let state: FarmState = { lastSwapAt: null, lastTydroAt: null };
  show('start', await getPortfolio(ctx));

  const d = await runCycle(dry, s, state, await chainNowMs(), true);
  print('Dry run of round 1 (simulated only):', d);
  assert.ok(d.results.every((x) => !x.hash), 'dry run must not send anything');

  // Round 1: GM, Tydro ETH to 75%, Tydro USDC, swap on Uniswap
  let r = await runCycle(ctx, s, state, await chainNowMs(), true);
  state = r.state;
  print('Round 1:', r);
  let p = await getPortfolio(ctx);
  show('after round 1', p);
  assert.ok(actions(r).includes('Ink: daily GM'), 'GM sent');
  assert.ok((await nextGmAt(ctx)) > (await chainNowMs()), 'GM cooldown recorded on-chain');
  assert.ok(p.tydroWeth > parseEther('0.07'), '~75% of ETH on Tydro');
  assert.ok(p.tydroUsdc >= 19_999_000n, 'USDC supplied on Tydro');
  assert.ok(p.usdcE > 0n && state.lastVenue === 'uniswap', 'first swap on Uniswap');

  // Platform fee 0.1% (1000 ppm) of the round's swap, 30% to a referrer
  const fee = swapFee(r.results, 1000n);
  const swapped = r.results.find((x) => x.action.startsWith('Uniswap'))!.feeBaseWei!;
  assert.equal(fee, swapped / 1000n, 'fee is 0.1% of the swap');
  const treasury = privateKeyToAccount(generatePrivateKey()).address;
  const referrer = privateKeyToAccount(generatePrivateKey()).address;
  const paid = await payFee(ctx, fee, treasury, referrer, 30);
  assert.equal(await pub.getBalance({ address: referrer }), (fee * 30n) / 100n, 'referrer got 30%');
  assert.equal(await pub.getBalance({ address: treasury }), fee - (fee * 30n) / 100n, 'platform got the rest');
  assert.equal(paid.toTreasury + paid.toReferrer, fee);
  console.log(`  fee  ${formatEther(fee)} ETH on a ${formatEther(swapped)} ETH swap: ${formatEther(paid.toReferrer)} to referrer, ${formatEther(paid.toTreasury)} to platform`);
  const noRef = await payFee(ctx, fee, treasury, null, 30);
  assert.equal(noRef.toReferrer, 0n, 'no referrer: all to platform');
  await assert.rejects(payFee(ctx, parseEther('10'), treasury, null, 30), /Not enough ETH/, 'fee larger than balance is refused');

  // Same moment: nothing due, GM on cooldown
  r = await runCycle(ctx, s, state, await chainNowMs(), false);
  print('Right after (nothing should run):', r);
  assert.equal(r.results.length, 0);

  // +3.5 days (2 swaps/week): GM again, Tydro check, swap USDC.e back
  await warp(3.5 * DAY);
  r = await runCycle(ctx, s, state, await chainNowMs(), false);
  state = r.state;
  print('Round 2, 3.5 days later:', r);
  p = await getPortfolio(ctx);
  show('after round 2', p);
  assert.ok(actions(r).includes('Ink: daily GM'), 'GM again after cooldown');
  assert.equal(p.usdcE, 0n, 'USDC.e swapped back');

  // +3.5 days: next swap goes to Velodrome
  await warp(3.5 * DAY);
  r = await runCycle(ctx, s, state, await chainNowMs(), false);
  state = r.state;
  print('Round 3, 7 days in:', r);
  p = await getPortfolio(ctx);
  show('after round 3', p);
  assert.ok(actions(r).includes('Velodrome: swap ETH -> USDT0') && state.lastVenue === 'velodrome', 'second swap on Velodrome');
  assert.ok(p.usdt0 > 0n);

  // +3.5 days: USDT0 swapped back on Velodrome
  await warp(3.5 * DAY);
  r = await runCycle(ctx, s, state, await chainNowMs(), false);
  state = r.state;
  print('Round 4, 10.5 days in:', r);
  p = await getPortfolio(ctx);
  show('after round 4', p);
  assert.equal(p.usdt0, 0n, 'USDT0 swapped back');

  // Partial sends, then exit everything
  const friend = privateKeyToAccount(generatePrivateKey()).address as Address;
  await sendEth(ctx, friend, parseEther('0.001'));
  assert.equal(await pub.getBalance({ address: friend }), parseEther('0.001'), 'partial ETH send');
  await assert.rejects(sendToken(ctx, 'usdcE', friend, 1n), /No USDC.e|Not enough/, 'sending a token you lack must fail');

  const dest = privateKeyToAccount(generatePrivateKey()).address as Address;
  const w = await withdrawEverything(ctx, dest);
  console.log('\nWithdraw everything:');
  for (const x of w) console.log(`  tx  ${x.action}`);
  p = await getPortfolio(ctx);
  show('wallet after', p);
  const gotEth = await pub.getBalance({ address: dest });
  const gotUsdc = await pub.readContract({ address: ADDR.USDC, abi: erc20Abi, functionName: 'balanceOf', args: [dest] });
  console.log(`  destination received ${formatEther(gotEth)} ETH and ${formatUnits(gotUsdc, 6)} USDC`);
  assert.equal(p.tydroWeth + p.tydroUsdc, 0n, 'nothing left on Tydro');
  assert.ok(p.eth < parseEther('0.0001'), 'wallet empty apart from gas dust');
  assert.ok(gotUsdc >= 20_000_000n, 'all USDC (plus any interest) returned');
  assert.ok(gotEth > parseEther('0.096'), 'ETH returned minus swap fees, gas and the 0.001 test send');

  // Small wallet (0.005 ETH), Tydro 75%, GM and USDC off: the swap must still happen at the minimum size
  const small = privateKeyToAccount(generatePrivateKey());
  await anvil('anvil_setBalance', [small.address, `0x${parseEther('0.005').toString(16)}`]);
  const smallCtx: FarmCtx = { ...base, address: small.address, wallet: createWalletClient({ account: small, chain: ink, transport: http(RPC) }), dryRun: false };
  r = await runCycle(smallCtx, { ...DEFAULT_STRATEGY, dailyGm: false, tydroStables: false }, { lastSwapAt: null, lastTydroAt: null }, await chainNowMs(), true);
  print('Small wallet (0.005 ETH):', r);
  assert.ok(actions(r).some((a) => a.startsWith('Uniswap')), 'small wallet still swaps');
  assert.ok(actions(r).includes('Tydro: supply ETH'), 'small wallet still supplies Tydro');

  // Lagging RPC: the first send fails the way a stale server makes it fail ("STF"); it must be retried with the same nonce.
  const flaky = privateKeyToAccount(generatePrivateKey());
  await anvil('anvil_setBalance', [flaky.address, `0x${parseEther('0.01').toString(16)}`]);
  const realWallet = createWalletClient({ account: flaky, chain: ink, transport: http(RPC) });
  const nonces: (number | undefined)[] = [];
  let failNext = 1;
  const flakyWallet = Object.assign(Object.create(realWallet), {
    sendTransaction: async (args: Parameters<typeof realWallet.sendTransaction>[0]) => {
      nonces.push(args.nonce);
      if (failNext-- > 0) throw new Error('Execution reverted with reason: STF.');
      return realWallet.sendTransaction(args);
    },
  }) as typeof realWallet;
  const flakyCtx: FarmCtx = { ...base, address: flaky.address, wallet: flakyWallet, dryRun: false };
  await sendEth(flakyCtx, privateKeyToAccount(generatePrivateKey()).address, parseEther('0.001'));
  assert.equal(nonces.length, 2, 'retried once');
  assert.equal(nonces[0], nonces[1], 'retry reused the same nonce');
  console.log('\nLagging RPC: send failed with STF, retried with the same nonce: OK');

  // A round that fails partway still reports what went through (here: GM, then every swap fails for good).
  failNext = 0;
  const brokenSwaps = Object.assign(Object.create(realWallet), {
    sendTransaction: async (args: Parameters<typeof realWallet.sendTransaction>[0]) => {
      if (args.to?.toLowerCase() === ADDR.UNI_V3_SWAP_ROUTER02.toLowerCase()) throw new Error('Execution reverted with reason: STF.');
      return realWallet.sendTransaction(args);
    },
  }) as typeof realWallet;
  const brokenCtx: FarmCtx = { ...base, address: flaky.address, wallet: brokenSwaps, dryRun: false };
  await assert.rejects(
    runCycle(brokenCtx, { ...DEFAULT_STRATEGY, tydro: false, tydroStables: false }, { lastSwapAt: null, lastTydroAt: null }, await chainNowMs(), true),
    (err: unknown) => {
      assert.ok(err instanceof CycleError, 'CycleError');
      assert.deepEqual(err.partial.results.map((x) => x.action), ['Ink: daily GM'], 'partial result keeps the GM');
      assert.ok(err.partial.state.lastGmAt, 'partial state records the GM');
      assert.ok(!err.partial.state.lastSwapAt, 'failed swap is not marked done, so it is retried');
      return true;
    },
  );
  console.log('Failed round keeps the GM that went through, leaves the swap to retry: OK');

  // WETH left over from an interrupted round is unwrapped at the start of the next one.
  const wethCtx: FarmCtx = { ...base, address: flaky.address, wallet: realWallet, dryRun: false };
  const wrapHash = await realWallet.sendTransaction({ to: ADDR.WETH, value: parseEther('0.0005') });
  await pub.waitForTransactionReceipt({ hash: wrapHash });
  r = await runCycle(wethCtx, { ...DEFAULT_STRATEGY, dailyGm: false, tydro: false, tydroStables: false, swapsPerWeek: 0 }, { lastSwapAt: null, lastTydroAt: null }, await chainNowMs(), true);
  assert.deepEqual(actions(r), ['Unwrap WETH'], 'leftover WETH unwrapped');
  assert.equal((await getPortfolio(wethCtx)).weth, 0n);
  console.log('Leftover WETH unwrapped at the start of the round: OK');

  if (!part) {
    await testSendingAll(base);
    await rewardsHalf(base);
  }
  console.log('\nFork test passed');
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
