// INKCOME's hook in the bot, on a local fork of Ink (no real funds): the hook as a swap route, its fees reaching the
// dip fund's wallet, the fund turning them into ETH, and the 🪝 screen. The contract is deployed on the fork with the
// owner's real deployment script.
// Needs Foundry (anvil and forge).
// 1) In another terminal: anvil --fork-url https://rpc-gel.inkonchain.com --chain-id 57073
// 2) npx tsx scripts/hook-fork-test.ts
import assert from 'node:assert/strict';
import { createWalletClient, encodeAbiParameters, encodeFunctionData, formatEther, formatUnits, http, keccak256, parseAbiParameters, parseEther, toHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { dataProviderAbi, erc20Abi, inkcomeHookAbi, permit2Abi, v4QuoterAbi, veloRouterAbi, wethAbi } from '../src/chain/abis.js';
import { ADDR, AEGIS_POOL, HOOK_MAX_SWAP_WEI, HOOK_POOL, INKCOME_HOOK, VELO_MAX_SWAP_WEI } from '../src/chain/addresses.js';
import { makePublicClient } from '../src/chain/client.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { veloQuote } from '../src/farm/actions.js';
import { swapFee } from '../src/farm/fees.js';
import { aeroQuoteUsdt0, gasPriceNow, HOOK_NOTE, hookQuote, hookSwapEthForUsdt0, readHook, ROUTE_GAS } from '../src/farm/hook.js';
import { readPool, usdPerEth } from '../src/farm/lp.js';
import { runCycle } from '../src/farm/runner.js';
import { DIP_UNWRAP_FROM_WEI, FarmService } from '../src/farm/service.js';
import { DEFAULT_STRATEGY, type FarmCtx, type FarmState, type FarmWalletClient, type Strategy, type TxResult } from '../src/farm/types.js';
import { hookText } from '../src/hook-screens.js';
import { forkTools, keepMining, useInkFees } from './lib/fork.js';
import { deployHook, hasForge } from './lib/hook.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

const RPC = process.env.FORK_RPC_URL ?? 'http://127.0.0.1:8545';
const pub = makePublicClient(RPC);
pub.pollingInterval = 100;
const { anvil, warp, sendAs } = forkTools(pub);
const FAUCET: Address = '0x00000000000000000000000000000000Fa0ce700';
/** The smallest contract that refuses every call. */
const BROKEN: Hex = '0x5f5ffd';

const base = {
  pub,
  gasReserveWei: parseEther('0.0005'),
  slippageBps: 100,
  fetchRewards: async () => ({ usdc: null, points: null }),
  // Aero's own price stands in for the oracle: nothing in this test moves that pool far.
  ethUsd: async () => usdPerEth(await readPool({ pub })),
};
/** Only swaps, so each round is easy to read. */
const SWAPS: Strategy = { ...DEFAULT_STRATEGY, dailyGm: false, tydro: false, tydroStables: false, claimRewards: false };
/** A wallet whose next swap is the USDT0 one. */
const USDT0_TURN: FarmState = { lastSwapAt: null, lastTydroAt: null, lastVenue: 'uniswap' };

async function wallet(ethAmount: string, hookRoute = true): Promise<FarmCtx> {
  const account = privateKeyToAccount(generatePrivateKey());
  await anvil('anvil_setBalance', [account.address, toHex(parseEther(ethAmount))]);
  return { ...base, address: account.address, wallet: createWalletClient({ account, chain: ink, transport: http(RPC) }), dryRun: false, hookRoute };
}
const round = async (ctx: FarmCtx, state: FarmState) => runCycle(ctx, SWAPS, state, Number((await pub.getBlock()).timestamp) * 1000, true);
const actions = (r: { results: TxResult[] }) => r.results.map((x) => x.action);
const token = (t: Address, who: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const usdt0 = (who: Address) => token(ADDR.USDT0, who);
const eth = (who: Address) => pub.getBalance({ address: who });
const FUND = INKCOME_HOOK.FUND;
/** What the hook had paid and what the fund's wallet held before this test: a copy of Ink comes with the real numbers. */
const start = { fees: 0n, weth: 0n };
/** WETH the hook has paid to the dip fund's wallet during this test, by the hook's own counter. */
const paid = async () => (await readHook(pub))!.totalFeesWei - start.fees;
/** The same, by what really arrived in the wallet. */
const arrived = async () => (await token(ADDR.WETH, FUND)) - start.weth;
const gasOf = async (results: TxResult[]) => {
  let gas = 0n;
  for (const r of results) if (r.hash) gas += (await pub.getTransactionReceipt({ hash: r.hash })).gasUsed;
  return gas;
};
const quoteOn = async (poolKey: typeof AEGIS_POOL | typeof HOOK_POOL, zeroForOne: boolean, amount: bigint) =>
  (await pub.simulateContract({ address: ADDR.UNI_V4_QUOTER, abi: v4QuoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey, zeroForOne, exactAmount: amount, hookData: '0x' }] })).result[0];
async function fundUsdt0(to: Address, amount: bigint) {
  const [reserve] = await pub.readContract({ address: ADDR.TYDRO_DATA_PROVIDER, abi: dataProviderAbi, functionName: 'getReserveTokensAddresses', args: [ADDR.USDT0] });
  await anvil('anvil_setBalance', [reserve, toHex(parseEther('1'))]);
  await sendAs(reserve, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) });
}
/** Replaces a contract's code for the length of `fn`. */
async function broken<T>(contract: Address, fn: () => Promise<T>): Promise<T> {
  const code = await pub.getCode({ address: contract });
  await anvil('anvil_setCode', [contract, BROKEN]);
  try {
    return await fn();
  } finally {
    await anvil('anvil_setCode', [contract, code]);
  }
}
/** The local chain also charges Ink's small L1 data fee, which the receipt it gives doesn't list: allow for it. */
const L1_FEE_ROOM = 100_000_000_000_000n; // 0.0001 ETH
const about = (a: bigint, b: bigint, msg: string) => assert.ok(a >= b && a - b < L1_FEE_ROOM, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
/**
 * Two prices for the same swap taken a few blocks apart: the same to within 0.1%. The Aegis pool sets its own fee and
 * it can change from block to block (seen on a copy of Ink from 2026-12-10). The contracts' own tests check the exact
 * amounts inside one transaction.
 */
const same = (a: bigint, b: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) * 1000n <= b, `${msg}: ${a} vs ${b}`);
/** `same`, for an amount of ETH that also had the L1 data fee taken from it. */
const sameEth = (a: bigint, b: bigint, msg: string) => assert.ok((a > b ? a - b : b - a) <= b / 1000n + L1_FEE_ROOM, `${msg}: ${formatEther(a)} vs ${formatEther(b)}`);
const pct = (a: bigint, b: bigint) => `${((Number(a) / Number(b) - 1) * 100).toFixed(2)}%`;
const ok = (msg: string) => console.log(`OK  ${msg}`);
/** Gas really used by each route, to compare with the numbers the bot decides with. */
const measured: Partial<Record<keyof typeof ROUTE_GAS, bigint>> = {};

/** What the bot should decide for ETH -> USDT0, worked out here from the same quotes. */
async function hookWinsSelling(amount: bigint) {
  const hookIn = amount > HOOK_MAX_SWAP_WEI ? HOOK_MAX_SWAP_WEI : amount;
  const veloIn = amount > VELO_MAX_SWAP_WEI ? VELO_MAX_SWAP_WEI : amount;
  const [hook, velo, gasPrice] = await Promise.all([hookQuote({ pub }, 'eth', hookIn), veloQuote({ pub }, ADDR.WETH, ADDR.USDT0, veloIn), gasPriceNow(pub)]);
  assert.ok(hook !== null, 'the hook quotes');
  const perEth = (out: bigint, into: bigint, gas: bigint) => (out * 10n ** 18n) / (into + gas * gasPrice);
  const [hookRate, veloRate] = [perEth(hook, hookIn, ROUTE_GAS.hookSell), perEth(velo, veloIn, ROUTE_GAS.veloSell)];
  return { wins: hookRate >= veloRate, hookIn, hook, text: `hook ${formatUnits(hookRate, 6)} USDT0 per ETH, Velodrome ${formatUnits(veloRate, 6)} (hook ${pct(hookRate, veloRate)})` };
}
/** The same for USDT0 -> ETH against the route the bot would use otherwise. */
async function hookWinsBuying(amount: bigint, usual: 'velodrome' | 'aero') {
  const [hook, other, gasPrice] = await Promise.all([
    hookQuote({ pub }, 'usdt0', amount),
    usual === 'aero' ? aeroQuoteUsdt0({ pub }, amount) : veloQuote({ pub }, ADDR.USDT0, ADDR.WETH, amount),
    gasPriceNow(pub),
  ]);
  if (hook === null) return { wins: false, text: "the hook can't take this amount" };
  const [hookNet, otherNet] = [hook - ROUTE_GAS.hookBuy * gasPrice, other - (usual === 'aero' ? ROUTE_GAS.aeroBuy : ROUTE_GAS.veloBuy) * gasPrice];
  return { wins: hookNet >= otherNet, text: `hook ${formatEther(hookNet)} ETH after gas, ${usual === 'aero' ? 'Aero' : 'Velodrome'} ${formatEther(otherNet)} (hook ${pct(hookNet, otherNet)})` };
}

async function main() {
  assert.equal(await pub.getChainId(), 57073, 'fork must report chain id 57073 (start anvil with --chain-id 57073)');
  if (!hasForge()) {
    // Like the other fork tests without anvil: nothing to run on.
    console.log('Skipped: forge is not installed (https://getfoundry.sh), so the contracts cannot be put on the fork.');
    return;
  }
  useInkFees(RPC);
  keepMining(pub);
  await anvil('anvil_setBalance', [FAUCET, toHex(parseEther('100'))]);

  // ---------- 1. Before the hook is on Ink: switched on, the bot behaves exactly as today ----------
  // Once it is on the real Ink, a copy of it has it from the start, and this part has nothing to look at.
  const onInkAlready = ((await pub.getCode({ address: INKCOME_HOOK.HOOK })) ?? '0x') !== '0x';
  let r: Awaited<ReturnType<typeof round>>;
  if (!onInkAlready) {
    assert.equal(await readHook(pub), null, 'no hook yet');
    assert.equal(await hookQuote({ pub }, 'eth', parseEther('0.01')), null, 'no quote yet');
    const early = await wallet('0.0205');
    r = await round(early, USDT0_TURN);
    assert.deepEqual(actions(r), ['Velodrome: swap ETH -> USDT0']);
    assert.ok(!r.notes.includes(HOOK_NOTE));
  }
  const cfg = { ...loadConfig(), INK_RPC_URL: RPC, DRY_RUN: false, ADMIN_TELEGRAM_ID: 1, feeAddress: null, swapFeePpm: 0n };
  // The dip fund's wallet is the one the hook pays. On this copy of Ink, anvil signs for it; the real one is Privy's.
  await anvil('anvil_impersonateAccount', [FUND]);
  const fundWallet = createWalletClient({ account: FUND, chain: ink, transport: http(RPC) }) as unknown as FarmWalletClient;
  /** A bot with the dip fund on. It gets a short price memory, so its first look doesn't read a week of history. */
  const service = (over: Partial<typeof cfg> & { HOOK_ENABLED: 'off' | 'admin' | 'on' }, wallet: { wallet: FarmWalletClient; address: Address } = { wallet: fundWallet, address: FUND }) => {
    const farm = new FarmService({ ...cfg, DIP_ENABLED: 'admin', DIP_AVERAGE_DAYS: 0.05, ...over }, new Db(':memory:'));
    (farm as unknown as { pub: typeof pub }).pub = pub;
    farm.dipFundWallet = async () => wallet;
    return farm;
  };
  const farm = service({ HOOK_ENABLED: 'on' });
  assertValidTelegramHtml(hookText(null, null));
  assert.match(hookText(null, null), /isn't on Ink yet/);
  if (!onInkAlready) {
    assert.equal(await farm.hookStatus(), null);
    ok('before the hook is on Ink, a switched-on bot swaps on Velodrome as today');
  } else {
    console.log('NOTE the hook is on Ink already, so "before it is on Ink" was not tested');
  }

  // ---------- 2. The owner's deployment script, and the address the bot has ----------
  await deployHook(pub, RPC);
  const hook = { address: INKCOME_HOOK.HOOK, abi: inkcomeHookAbi } as const;
  const poolId = keccak256(encodeAbiParameters(parseAbiParameters('address, address, uint24, int24, address'), [HOOK_POOL.currency0, HOOK_POOL.currency1, HOOK_POOL.fee, HOOK_POOL.tickSpacing, HOOK_POOL.hooks]));
  assert.equal((await pub.readContract({ ...hook, functionName: 'fund' })).toLowerCase(), FUND.toLowerCase(), "the hook's fees go to the dip fund's wallet the bot knows");
  assert.equal(FUND, '0x296629Ef20ea73B925B088F72dc16CbCc48E93fC', "which is the wallet on the fund's screen in the live bot");
  assert.equal(await pub.readContract({ ...hook, functionName: 'poolId' }), poolId, 'the bot swaps in the one pool the hook serves');
  assert.equal(await pub.readContract({ ...hook, functionName: 'MAX_WETH_PER_SWAP' }), HOOK_MAX_SWAP_WEI);
  assert.equal(await pub.readContract({ ...hook, functionName: 'FEE_DIVISOR' }), 500n);
  start.fees = (await readHook(pub))!.totalFeesWei;
  start.weth = await token(ADDR.WETH, FUND);
  if (!onInkAlready) assert.equal(start.fees, 0n, 'a new hook has paid nothing');
  ok('the deployment script put the hook at the address in src/chain/addresses.ts, with the fund and the limits the bot expects');

  // ---------- 3. The quote the bot decides with is the Aegis pool's, minus 0.2% ----------
  const some = parseEther('0.05');
  same((await hookQuote({ pub }, 'eth', some))!, await quoteOn(AEGIS_POOL, false, some - some / 500n), 'selling ETH');
  const aegisBuys = await quoteOn(AEGIS_POOL, true, 50_000_000n);
  same((await hookQuote({ pub }, 'usdt0', 50_000_000n))!, aegisBuys - aegisBuys / 500n, 'buying ETH');
  assert.equal(await hookQuote({ pub }, 'eth', HOOK_MAX_SWAP_WEI + 1n), null, 'over the limit: no quote, so no swap');
  ok("the hook's quote is the Aegis pool's price minus 0.2%, both ways");

  // ---------- 4. Velodrome only (hook off for this wallet): today's behaviour, and its gas ----------
  const plain = await wallet('0.0205', false);
  r = await round(plain, USDT0_TURN);
  assert.deepEqual(actions(r), ['Velodrome: swap ETH -> USDT0']);
  assert.ok(r.results[0].feeBaseWei! > 0n && !r.notes.includes(HOOK_NOTE));
  measured.veloSell = await gasOf(r.results);
  r = await round(plain, r.state);
  assert.deepEqual(actions(r), ['Approve USDT0 for Velodrome', 'Velodrome: swap USDT0 -> ETH']);
  measured.veloBuy = await gasOf(r.results);
  assert.equal(await paid(), 0n);
  ok('a wallet without the hook swaps on Velodrome there and back, as today');

  // ---------- 5. A small wallet (0.002 ETH per swap): the hook against Velodrome, both ways ----------
  const small = await wallet('0.0205');
  let expected = await hookWinsSelling(parseEther('0.002'));
  console.log(`    0.002 ETH -> USDT0: ${expected.text}`);
  const dry = await round({ ...small, dryRun: true }, USDT0_TURN);
  assert.ok(dry.results.length > 0 && dry.results.every((x) => !x.hash && x.dryRun), 'test mode only simulates');
  assert.deepEqual(actions(dry), [expected.wins ? 'INKCOME hook: swap ETH -> USDT0' : 'Velodrome: swap ETH -> USDT0']);
  assert.deepEqual([await eth(small.address), await usdt0(small.address), await paid()], [parseEther('0.0205'), 0n, 0n], 'and nothing moved');

  let ethBefore = await eth(small.address);
  r = await round(small, USDT0_TURN);
  let usedHook = actions(r).includes('INKCOME hook: swap ETH -> USDT0');
  assert.equal(usedHook, expected.wins, 'the cheaper route was used');
  let hookSells = 0;
  let hookBuys = 0;
  if (usedHook) {
    hookSells++;
    assert.deepEqual(actions(r), ['INKCOME hook: swap ETH -> USDT0']);
    same(await usdt0(small.address), expected.hook, 'the wallet got the quoted USDT0');
    about(ethBefore - (await eth(small.address)) - r.results[0].costWei, expected.hookIn, 'and paid exactly the amount, plus gas');
    assert.equal(await paid(), expected.hookIn / 500n, 'the hook paid exactly 0.2%');
    assert.equal(await arrived(), expected.hookIn / 500n, "and it is in the dip fund's wallet, as WETH");
    assert.ok(r.notes.includes(HOOK_NOTE), 'the user is told');
    assert.equal(swapFee(r.results, 1000n), 0n, 'no platform fee on top of the 0.2%');
    measured.hookSell = await gasOf(r.results);
  }
  assert.equal(r.state.lastVenue, 'velodrome', 'either way it was the USDT0 turn');

  const held = await usdt0(small.address);
  const back = await hookWinsBuying(held, 'velodrome');
  console.log(`    ${formatUnits(held, 6)} USDT0 -> ETH: ${back.text}`);
  r = await round(small, r.state);
  assert.equal(actions(r).includes('INKCOME hook: swap USDT0 -> ETH'), back.wins, 'the cheaper route was used on the way back');
  assert.equal(await usdt0(small.address), 0n, 'all USDT0 swapped back');
  if (back.wins) hookBuys++;
  ok('a small wallet: the bot picks the cheaper of the hook and Velodrome each way, and test mode sends nothing');

  // ---------- 5b. Velodrome's price turns against the user: the way back goes through the hook ----------
  // Its pool is small and its price drifts. Here someone buys ETH there first, so USDT0 gets less ETH on Velodrome.
  const beforeWhale = await anvil('evm_snapshot', []);
  const WHALE: Address = '0x00000000000000000000000000000000fa0ce702';
  await anvil('anvil_setBalance', [WHALE, toHex(parseEther('1'))]);
  await fundUsdt0(WHALE, 40_000_000n);
  await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.VELO_ROUTER, 40_000_000n] }) });
  await sendAs(WHALE, { to: ADDR.VELO_ROUTER, data: encodeFunctionData({ abi: veloRouterAbi, functionName: 'swapExactTokensForETH', args: [40_000_000n, 0n, [{ from: ADDR.USDT0, to: ADDR.WETH, stable: false }], WHALE, 2n ** 64n] }) });
  const holder = await wallet('0.01');
  await fundUsdt0(holder.address, 3_000_000n);
  const viaHook = await hookWinsBuying(3_000_000n, 'velodrome');
  console.log(`    3 USDT0 -> ETH after that: ${viaHook.text}`);
  assert.ok(viaHook.wins, 'now the hook gives more ETH than Velodrome');
  const dryBack = await round({ ...holder, dryRun: true }, { ...USDT0_TURN, lastVenue: 'velodrome' });
  assert.deepEqual(actions(dryBack), ['Approve USDT0 for Permit2', 'Permit2: approve USDT0 for Uniswap', 'INKCOME hook: swap USDT0 -> ETH']);
  assert.ok(dryBack.results.every((x) => !x.hash && x.dryRun), 'test mode sends no approvals and no swap');
  assert.equal(await usdt0(holder.address), 3_000_000n);
  assert.equal(await pub.getTransactionCount({ address: holder.address }), 0);

  const quoted = (await hookQuote({ pub }, 'usdt0', 3_000_000n))!;
  ethBefore = await eth(holder.address);
  const feesBefore = await paid();
  r = await round(holder, { ...USDT0_TURN, lastVenue: 'velodrome' });
  assert.deepEqual(actions(r), ['Approve USDT0 for Permit2', 'Permit2: approve USDT0 for Uniswap', 'INKCOME hook: swap USDT0 -> ETH']);
  hookBuys++;
  assert.equal(await usdt0(holder.address), 0n, 'all USDT0 swapped');
  // The quote is a few blocks old by the time the swap goes through, and the Aegis pool's fee can move in between,
  // either way (seen on 2026-12-26: the wallet got a little more than the quote).
  sameEth((await eth(holder.address)) - ethBefore + r.results.reduce((sum, x) => sum + x.costWei, 0n), quoted, 'plain ETH arrived: the quoted amount, less gas');
  assert.equal(await token(ADDR.WETH, holder.address), 0n, 'no WETH left to unwrap');
  // The fee comes out of the WETH bought: the wallet got 499 parts, the fund 1.
  same((await paid()) - feesBefore, quoted / 499n, 'the fund got 0.2% of this swap too');
  assert.equal(await pub.readContract({ address: ADDR.USDT0, abi: erc20Abi, functionName: 'allowance', args: [holder.address, ADDR.PERMIT2] }), 0n, 'nothing stays approved for Permit2');
  const [left] = await pub.readContract({ address: ADDR.PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [holder.address, ADDR.USDT0, ADDR.UNIVERSAL_ROUTER] });
  assert.equal(left, 0n, 'and nothing stays approved for the router');
  assert.ok(r.notes.includes(HOOK_NOTE));
  assert.equal(swapFee(r.results, 1000n), 0n);
  measured.hookBuy = await gasOf(r.results);
  // The same with the router broken: the two approvals are out already, the swap is found to fail, Velodrome does it.
  const holder2 = await wallet('0.01');
  await fundUsdt0(holder2.address, 3_000_000n);
  r = await broken(ADDR.UNIVERSAL_ROUTER, () => round(holder2, { ...USDT0_TURN, lastVenue: 'velodrome' }));
  assert.deepEqual(actions(r), ['Approve USDT0 for Permit2', 'Permit2: approve USDT0 for Uniswap', 'Approve USDT0 for Velodrome', 'Velodrome: swap USDT0 -> ETH']);
  assert.equal(await usdt0(holder2.address), 0n);
  // Back to the market as it really is, for the rest of the test.
  await anvil('evm_revert', [beforeWhale]);
  ok('when Velodrome pays less, USDT0 goes back through the hook: plain ETH arrives, nothing stays approved, and a broken router is noticed in time');

  // ---------- 6. "At least as good", measured: both routes really run from the same starting point ----------
  // Each swap is done with the hook allowed, undone, and done again without it. Whenever the bot chose the hook, the
  // wallet must have ended up with at least as much as on the usual route, with the gas it really paid.
  /** Runs `fn` and then puts the local chain back exactly as it was. */
  const undone = async <T>(fn: () => Promise<T>): Promise<T> => {
    const snap = await anvil('evm_snapshot', []);
    try {
      return await fn();
    } finally {
      await anvil('evm_revert', [snap]);
    }
  };
  const sellBothWays = async () => {
    for (const size of ['0.0002', '0.002', '0.01', '0.1']) {
      const run = (hookRoute: boolean) => undone(async () => {
        // 10% of what is free above the gas reserve is swapped: this makes the swap exactly `size`.
        const w = await wallet(formatEther(parseEther(size) * 10n + base.gasReserveWei), hookRoute);
        const before = await eth(w.address);
        const res = await round(w, USDT0_TURN);
        const spent = before - (await eth(w.address)); // the swap and all gas
        return { hook: actions(res).includes('INKCOME hook: swap ETH -> USDT0'), spent, perEth: ((await usdt0(w.address)) * 10n ** 18n) / spent };
      });
      const [chosen, usual] = [await run(true), await run(false)];
      assert.ok(!usual.hook);
      console.log(`    ${size} ETH -> USDT0: ${chosen.hook ? 'hook' : 'Velodrome'} chosen, ${formatUnits(chosen.perEth, 6)} USDT0 per ETH spent (${formatEther(chosen.spent)} ETH); Velodrome alone ${formatUnits(usual.perEth, 6)} (${formatEther(usual.spent)} ETH)`);
      if (chosen.hook) {
        hookSells++;
        assert.ok(chosen.perEth * 1000n >= usual.perEth * 998n, `${size} ETH: the hook was chosen but really gave less per ETH than Velodrome`);
      } else {
        // The same swap twice; only the gas price differs a little from block to block.
        assert.ok(chosen.perEth * 1000n >= usual.perEth * 998n && usual.perEth * 1000n >= chosen.perEth * 998n, `${size} ETH: when the hook isn't chosen, the result is the usual one`);
      }
    }
  };
  const backBothWays = async () => {
    for (const dollars of ['1', '9', '30']) {
      const amount = BigInt(dollars) * 1_000_000n;
      const run = (hookRoute: boolean) => undone(async () => {
        const w = await wallet('0.01', hookRoute);
        await fundUsdt0(w.address, amount);
        const before = await eth(w.address);
        const res = await round(w, { ...USDT0_TURN, lastVenue: 'velodrome' });
        assert.equal(await usdt0(w.address), 0n, 'all USDT0 swapped back');
        return { hook: actions(res).includes('INKCOME hook: swap USDT0 -> ETH'), gained: (await eth(w.address)) - before }; // after all gas
      });
      const [chosen, usual] = [await run(true), await run(false)];
      assert.ok(!usual.hook);
      console.log(`    ${dollars} USDT0 -> ETH: ${chosen.hook ? 'hook' : amount > 10_000_000n ? 'Aero' : 'Velodrome'} chosen, ${formatEther(chosen.gained)} ETH more in the wallet; the usual route alone ${formatEther(usual.gained)}`);
      if (chosen.hook) {
        hookBuys++;
        assert.ok(chosen.gained >= usual.gained - usual.gained / 500n, `${dollars} USDT0: the hook was chosen but really left less ETH than the usual route`);
      }
    }
  };
  console.log('    the market as it is:');
  await sellBothWays();
  await backBothWays();
  await undone(async () => {
    console.log("    after someone bought ETH on Velodrome's small pool (USDT0 gets less ETH there):");
    await anvil('anvil_setBalance', [WHALE, toHex(parseEther('1'))]);
    await fundUsdt0(WHALE, 40_000_000n);
    await sendAs(WHALE, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.VELO_ROUTER, 40_000_000n] }) });
    await sendAs(WHALE, { to: ADDR.VELO_ROUTER, data: encodeFunctionData({ abi: veloRouterAbi, functionName: 'swapExactTokensForETH', args: [40_000_000n, 0n, [{ from: ADDR.USDT0, to: ADDR.WETH, stable: false }], WHALE, 2n ** 64n] }) });
    await sellBothWays();
    await backBothWays();
  });
  ok('with both routes really run from the same start: whenever the bot chose the hook, the wallet ended up with at least as much');

  // ---------- 7. A medium wallet (0.05 ETH per swap): the whole amount goes through the hook ----------
  const medium = await wallet('0.5005');
  const amount = parseEther('0.05');
  console.log(`    0.05 ETH -> USDT0: ${(await hookWinsSelling(amount)).text} (Velodrome would only take 0.002 ETH)`);
  // That line is the market as it is today. Velodrome's small pool has a price of its own, which can also be better
  // than the market's on some days. So that the rest doesn't depend on the day, others now sell ETH there.
  await anvil('anvil_setBalance', [WHALE, toHex(parseEther('1'))]);
  await sendAs(WHALE, { to: ADDR.VELO_ROUTER, value: toHex(parseEther('0.02')), data: encodeFunctionData({ abi: veloRouterAbi, functionName: 'swapExactETHForTokens', args: [0n, [{ from: ADDR.WETH, to: ADDR.USDT0, stable: false }], WHALE, 2n ** 64n] }) });
  expected = await hookWinsSelling(amount);
  assert.ok(expected.wins, 'the hook beats Velodrome');

  // Expensive gas: the same tiny swap that goes through the hook now stays on Velodrome, because the hook uses more gas.
  const tiny = await wallet('0.01');
  assert.equal(await hookSwapEthForUsdt0({ ...tiny, dryRun: true }, parseEther('0.0002'), []), true, 'at the usual gas price: the hook');
  await anvil('anvil_setNextBlockBaseFeePerGas', [toHex(20_000_000_000n)]);
  await anvil('evm_mine', []);
  assert.equal(await hookSwapEthForUsdt0({ ...tiny, dryRun: true }, parseEther('0.0002'), []), false, 'gas 10,000 times dearer: Velodrome');
  await anvil('anvil_setNextBlockBaseFeePerGas', [toHex(1_500_000n)]);
  await anvil('evm_mine', []);
  // A price far from the reference price (here: an oracle that says ETH costs 10% more) is refused, like on Aero.
  const offPrice = async () => (await base.ethUsd()) * 1.1;
  assert.equal(await hookSwapEthForUsdt0({ ...tiny, dryRun: true, ethUsd: offPrice }, parseEther('0.0002'), []), false);
  assert.equal(await hookSwapEthForUsdt0({ ...tiny, dryRun: true, ethUsd: async () => null }, parseEther('0.0002'), []), false, 'and so is a swap without any reference price');
  assert.equal(await pub.getTransactionCount({ address: tiny.address }), 0);
  ok("a 0.0002 ETH swap goes through the hook at the usual gas price, not with gas 10,000 times dearer, and never when the hook's price is far from the reference price");
  const feesAt7 = await paid();
  r = await round(medium, USDT0_TURN);
  assert.deepEqual(actions(r), ['INKCOME hook: swap ETH -> USDT0']);
  hookSells++;
  same(await usdt0(medium.address), expected.hook, 'the wallet got the quoted USDT0');
  assert.equal((await paid()) - feesAt7, amount / 500n);
  measured.hookSell ??= await gasOf(r.results);
  const bigBack = await hookWinsBuying(expected.hook, 'aero');
  console.log(`    ${formatUnits(expected.hook, 6)} USDT0 -> ETH: ${bigBack.text}`);
  ethBefore = await eth(medium.address);
  r = await round(medium, r.state);
  assert.equal(actions(r).includes('INKCOME hook: swap USDT0 -> ETH'), bigBack.wins, 'back through the hook only if it beats Aero');
  if (bigBack.wins) hookBuys++;
  else {
    assert.deepEqual(actions(r), ['Approve USDT0 for Aero', 'Aero: swap USDT0 -> WETH', 'Unwrap WETH']);
    measured.aeroBuy = await gasOf(r.results);
  }
  assert.equal(await usdt0(medium.address), 0n);
  const cost = amount - ((await eth(medium.address)) - ethBefore);
  console.log(`    there and back cost ${formatEther(cost)} ETH with gas (${((Number(cost) / Number(amount)) * 100).toFixed(2)}% of the swap)`);
  assert.ok(cost > 0n && cost < amount / 20n, 'the round trip cost something, and less than 5%');
  ok('a medium wallet: 0.05 ETH goes through the hook in one swap, and comes back by the cheaper route');

  // ---------- 8. A large wallet: the hook takes at most 0.1 ETH, and bigger amounts of USDT0 go to Aero ----------
  const large = await wallet('3.0005');
  const feesAt8 = await paid();
  r = await round(large, USDT0_TURN);
  assert.deepEqual(actions(r), ['INKCOME hook: swap ETH -> USDT0']);
  hookSells++;
  assert.equal((await paid()) - feesAt8, HOOK_MAX_SWAP_WEI / 500n, 'exactly 0.1 ETH was swapped, not 0.3');
  await fundUsdt0(large.address, 100_000_000n); // more USDT0 than the hook may turn into ETH in one swap
  assert.equal(await hookQuote({ pub }, 'usdt0', await usdt0(large.address)), null);
  r = await round(large, r.state);
  assert.deepEqual(actions(r), ['Approve USDT0 for Aero', 'Aero: swap USDT0 -> WETH', 'Unwrap WETH']);
  measured.aeroBuy ??= await gasOf(r.results);
  assert.equal(await usdt0(large.address), 0n);
  ok("a large wallet: one swap is capped at the contract's 0.1 ETH, and USDT0 above the limit goes back through Aero");

  // ---------- 9. Something broken: the round still works, on the usual route ----------
  const unlucky = await wallet('0.0205');
  r = await broken(ADDR.AEGIS_HOOK, () => round(unlucky, USDT0_TURN));
  assert.deepEqual(actions(r), ['Velodrome: swap ETH -> USDT0'], 'the Aegis pool broken: no quote, so Velodrome');
  const unlucky2 = await wallet('0.5005');
  r = await broken(ADDR.UNIVERSAL_ROUTER, () => round(unlucky2, USDT0_TURN));
  assert.deepEqual(actions(r), ['Velodrome: swap ETH -> USDT0'], 'the router broken: found out before sending, so Velodrome');
  assert.ok((await usdt0(unlucky2.address)) * 5n < expected.hook, "at Velodrome's small size, not the whole 0.05 ETH");
  ok('with the Aegis pool or the router broken, the bot notices before sending and swaps on Velodrome instead');

  // ---------- 10. The fees are in the dip fund's wallet, and the fund turns them into ETH ----------
  const fees = await paid();
  assert.ok(fees >= DIP_UNWRAP_FROM_WEI, 'the test swaps paid enough to be worth unwrapping');
  assert.equal(await arrived(), fees, "every fee the hook counted is in the fund's wallet, as WETH");
  assert.equal(await token(ADDR.WETH, INKCOME_HOOK.HOOK), 0n, 'and the hook itself holds nothing');
  const weth = await token(ADDR.WETH, FUND);
  await anvil('anvil_setBalance', [FUND, toHex(parseEther('0.03'))]);
  let now = Date.now();
  const look = async (f: FarmService) => {
    now += 60_000;
    await f.checkDip(now);
  };

  // Never when the dip fund is off or in test mode.
  await look(service({ HOOK_ENABLED: 'on', DIP_ENABLED: 'off' }));
  await look(service({ HOOK_ENABLED: 'on', DRY_RUN: true }));
  assert.deepEqual([await token(ADDR.WETH, FUND), await eth(FUND)], [weth, parseEther('0.03')], 'off or in test mode: nothing moved');

  // WETH can't be read (its contract is broken here): the look goes on, and the next one reads it again.
  await broken(ADDR.WETH, () => look(farm));
  assert.equal(await token(ADDR.WETH, FUND), weth, 'unreadable: nothing happened');
  // The unwrap itself fails (the wallet has nothing for gas): it is tried again an hour later, not before.
  await anvil('anvil_setBalance', [FUND, '0x0']);
  await look(farm);
  await anvil('anvil_setBalance', [FUND, toHex(parseEther('0.03'))]);
  await look(farm);
  assert.equal(await token(ADDR.WETH, FUND), weth, 'no second try within the hour');
  now += 3_600_000;
  await look(farm);
  assert.equal(await token(ADDR.WETH, FUND), 0n, 'an hour later all of it was unwrapped');
  const gained = (await eth(FUND)) - parseEther('0.03');
  assert.ok(gained <= weth && weth - gained < L1_FEE_ROOM, `the fund's ETH grew by the fees, less gas: ${formatEther(gained)} vs ${formatEther(weth)}`);
  console.log(`    the hook paid ${formatEther(fees)} WETH during this test; the fund turned ${formatEther(weth)} WETH into ETH`);
  const status = await farm.dipStatus(now);
  assert.equal(status.ethWei, await eth(FUND));
  assert.equal(status.cashWei, (await eth(FUND)) - cfg.gasReserveWei, "and it counts as the fund's ETH waiting for a dip");

  // Too little to be worth the gas: it stays WETH. Here in a fund with a wallet of its own.
  const other = privateKeyToAccount(generatePrivateKey());
  await anvil('anvil_setBalance', [other.address, toHex(parseEther('0.01'))]);
  const otherWallet = createWalletClient({ account: other, chain: ink, transport: http(RPC) });
  /** Wraps ETH in that wallet and waits until it is there: the fund's look must not run ahead of it. */
  const wrap = async (wei: bigint) => {
    const hash = await otherWallet.sendTransaction({ to: ADDR.WETH, value: wei, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) });
    assert.equal((await pub.waitForTransactionReceipt({ hash })).status, 'success');
  };
  await wrap(DIP_UNWRAP_FROM_WEI - 1n);
  assert.equal(await token(ADDR.WETH, other.address), DIP_UNWRAP_FROM_WEI - 1n);
  const otherFarm = service({ HOOK_ENABLED: 'on' }, { wallet: otherWallet, address: other.address });
  await look(otherFarm);
  assert.equal(await token(ADDR.WETH, other.address), DIP_UNWRAP_FROM_WEI - 1n, 'under 0.0001 WETH stays as it is');
  await wrap(1n);
  assert.equal(await token(ADDR.WETH, other.address), DIP_UNWRAP_FROM_WEI);
  await look(otherFarm);
  assert.equal(await token(ADDR.WETH, other.address), 0n, 'from 0.0001 WETH it is unwrapped');
  ok("the hook's fees arrive in the dip fund's wallet as WETH; the fund turns them into ETH from 0.0001 up, never when off or in test mode, reads again after an unreadable balance, and tries again an hour after a failed unwrap");

  // ---------- 11. Who gets the hook, and the 🪝 screen ----------
  const user = (tgId: number) => ({ tgId, walletId: 'w', address: other.address, strategy: DEFAULT_STRATEGY, state: USDT0_TURN, active: true, personTg: 0, walletNo: 1, createdAt: 0, refCode: 'x', referredBy: null, feeOwedWei: 0n, lowAlertedAt: null });
  const [off, adminOnly] = [service({ HOOK_ENABLED: 'off' }), service({ HOOK_ENABLED: 'admin' })];
  assert.deepEqual([off.hookAllowed(1), adminOnly.hookAllowed(1), adminOnly.hookAllowed(2), farm.hookAllowed(2)], [false, true, false, true]);
  assert.deepEqual([off.ctxFor(user(1)).hookRoute, adminOnly.ctxFor(user(1)).hookRoute, adminOnly.ctxFor(user(2)).hookRoute, farm.ctxFor(user(2)).hookRoute], [false, true, false, true]);
  const state = (await farm.hookStatus())!;
  assert.deepEqual([state.totalFeesWei - start.fees, state.fundWethWei], [fees, 0n]);
  const screen = hookText(state, { eth: 2000, stable: 1 });
  assertValidTelegramHtml(screen);
  assert.match(screen, /Paid to the dip fund so far: <b>0\.00\d+ ETH<\/b> \(\$\d+\.\d\d\)/);
  assert.ok(screen.includes(INKCOME_HOOK.HOOK) && screen.includes(FUND) && !screen.includes('Only you see this'), 'users see the hook and the fund, not the admin part');
  const adminScreen = hookText(state, null, { mode: 'admin', fundWallet: FUND });
  assertValidTelegramHtml(adminScreen);
  assert.ok(adminScreen.includes('on for you only') && adminScreen.includes('turns it into plain ETH') && !adminScreen.includes('⚠️'));
  const elsewhere = hookText({ ...state, fundWethWei: 5n }, null, { mode: 'on', fundWallet: other.address });
  assertValidTelegramHtml(elsewhere);
  assert.ok(elsewhere.includes("don't reach this bot's fund") && elsewhere.includes(other.address), 'a bot whose dip fund is another wallet says so');
  assertValidTelegramHtml(hookText(state, null, { mode: 'on', fundWallet: null }));
  ok('HOOK_ENABLED off, admin and on reach the right wallets, and the 🪝 screen shows what the hook says');

  // ---------- 12. The gas numbers the bot compares routes with ----------
  assert.ok(hookSells > 0 && hookBuys > 0, `on this copy of Ink the hook was never the cheaper route ${hookSells ? 'back to ETH' : 'into USDT0'}, so that swap was not tested`);
  for (const route of Object.keys(ROUTE_GAS) as (keyof typeof ROUTE_GAS)[]) console.log(`    gas ${route}: measured ${measured[route]?.toLocaleString('en-US')}, the bot assumes ${ROUTE_GAS[route].toLocaleString('en-US')}`);
  for (const route of Object.keys(ROUTE_GAS) as (keyof typeof ROUTE_GAS)[]) {
    const real = measured[route];
    assert.ok(real !== undefined, `${route} was not measured`);
    assert.ok(real <= ROUTE_GAS[route] * 2n && real * 2n >= ROUTE_GAS[route], `ROUTE_GAS.${route} is more than twice off the measured ${real}`);
  }
  // Velodrome's and Aero's gas changes by a third from one day to the next. It only decides swaps near the 0.0002 ETH minimum.
  ok('the gas the bot assumes for each route is in line with what the routes really used');

  console.log('\nINKCOME hook fork test passed');
  process.exit(0);
}
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
