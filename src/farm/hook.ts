import { encodeAbiParameters, parseAbiParameters, type PublicClient } from 'viem';
import { ADDR, HOOK_MAX_SWAP_WEI, HOOK_POOL, INKCOME_HOOK, VELO_MAX_SWAP_WEI } from '../chain/addresses.js';
import { erc20Abi, inkcomeHookAbi } from '../chain/abis.js';
import { MULTICALL3 } from '../chain/balances.js';
import { deadline, ensureAllowance, veloQuote, withSlippage } from './actions.js';
import { readPool } from './lp.js';
import { sendTx, type TxRequest } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';
import { ACTION, COMMAND, currencyAndAmount, encodeSwapIn, ensurePermit2, execute, hex, ROUTER, SENDER, v4Quote, v4Swap } from './v4.js';

// INKCOME's hook as a swap route.
//
// The hook has its own, empty ETH/USDT0 pool on Uniswap v4. A swap in it is passed on to the deep Aegis pool inside the
// same transaction, and 0.2% of it is paid to the wallet of INKCOME's dip fund, as WETH. For the user it is one more
// place to swap ETH and USDT0, so the bot uses it only when the user gets at least as much as on the route it would use
// anyway. The contract has no settings and the bot holds no key for it: all it can do is swap and read.

/** What a round tells the user when one of its swaps went through the hook. */
export const HOOK_NOTE = "A swap went through INKCOME's hook, because it gave at least as good a rate as the usual route. 0.2% of it goes to INKCOME's dip fund, and that swap has no platform fee.";

// ---------------- Comparing routes ----------------

/**
 * Gas each route uses for one direction, approvals included, measured on a local copy of Ink (scripts/hook-fork-test.ts
 * prints the real numbers and fails if these are more than twice off). Velodrome's and Aero's vary by about a third
 * from day to day. Only the difference between two routes matters, and only for small swaps: at 0.01 ETH the gas is
 * under a hundredth of the swap's other costs. Ink's L1 data fee is left out: it is smaller still.
 */
export const ROUTE_GAS = {
  /** The fund's wallet is usually empty of WETH (the fund unwraps it), and the first payment into an empty balance costs more. */
  hookSell: 285_000n,
  /** Two approvals (the token for Permit2, Permit2 for the router) and the swap, which also unwraps. */
  hookBuy: 360_000n,
  veloSell: 205_000n,
  /** One approval and the swap. */
  veloBuy: 255_000n,
  /** One approval, the swap and unwrapping. */
  aeroBuy: 465_000n,
} as const;

/**
 * The usual route is only a rough yardstick: Velodrome's pool is small and has a price of its own, and the hook swaps
 * up to 50 times more. So, like the bot's Aero swaps, the hook is not used when its price is further than this from
 * the reference price (Tydro's oracle), or when there is no recent reference price.
 */
const MAX_PRICE_GAP = 0.015;

/** Whether `usdt0` for `wei` of ETH (either way round) is close to the reference price. USDT0 is counted as one dollar. */
async function nearReference(ctx: FarmCtx, wei: bigint, usdt0: bigint): Promise<boolean> {
  const ethUsd = (await ctx.ethUsd?.()) ?? null;
  if (!ethUsd || wei === 0n) return false;
  const price = Number(usdt0) / 1e6 / (Number(wei) / 1e18);
  return Math.abs(price / ethUsd - 1) <= MAX_PRICE_GAP;
}

/** What gas costs right now, as the wallet will pay it: the block's base fee plus the usual tip. */
export async function gasPriceNow(pub: PublicClient): Promise<bigint> {
  const [block, tip] = await Promise.all([pub.getBlock(), pub.estimateMaxPriorityFeePerGas()]);
  return (block.baseFeePerGas ?? 0n) + tip;
}

/** What the hook's pool pays for an exact amount, after its 0.2%. Null when it can't swap this (not deployed, too big, …). */
export function hookQuote(ctx: Pick<FarmCtx, 'pub'>, sell: 'eth' | 'usdt0', amountIn: bigint): Promise<bigint | null> {
  // USDT0 is the pool's first currency, so selling it is "zero for one".
  return v4Quote(ctx, HOOK_POOL, sell === 'usdt0', amountIn);
}

/** What Aero's pool pays for USDT0 at its price now, before the swap itself moves it: the most that route could give. */
export async function aeroQuoteUsdt0(ctx: Pick<FarmCtx, 'pub'>, amountIn: bigint): Promise<bigint> {
  const p = await readPool(ctx);
  return BigInt(Math.floor(Number(amountIn) * p.sqrt * p.sqrt * (1 - p.feePpm / 1_000_000)));
}

// ---------------- Building the swap ----------------
// Uniswap's Universal Router takes a list of commands. Our two swaps are the ones hook/test/Hook.t.sol sends.

/**
 * ETH in, USDT0 out, in one transaction: the router wraps the ETH, pays it into the swap and hands the USDT0 to the
 * sender. The router cancels everything if less than `minOut` would arrive.
 */
function sellEthRequest(amountIn: bigint, minOut: bigint, until: bigint): TxRequest {
  const swap = v4Swap(hex(ACTION.settle, ACTION.swapExactInSingle, ACTION.takeAll), [
    encodeAbiParameters(parseAbiParameters('address, uint256, bool'), [ADDR.WETH, amountIn, false]), // paid by the router, from the wrapped ETH
    encodeSwapIn(HOOK_POOL, false, amountIn, minOut),
    currencyAndAmount(ADDR.USDT0, minOut),
  ]);
  const wrap = encodeAbiParameters(parseAbiParameters('address, uint256'), [ROUTER, amountIn]);
  return { to: ADDR.UNIVERSAL_ROUTER, value: amountIn, data: execute(hex(COMMAND.wrapEth, COMMAND.v4Swap), [wrap, swap], until) };
}

/** USDT0 in (taken through Permit2), ETH out: the router unwraps the WETH and sends plain ETH to the sender. */
function sellUsdt0Request(amountIn: bigint, minOut: bigint, until: bigint): TxRequest {
  const swap = v4Swap(hex(ACTION.swapExactInSingle, ACTION.settleAll, ACTION.take), [
    encodeSwapIn(HOOK_POOL, true, amountIn, minOut),
    currencyAndAmount(ADDR.USDT0, amountIn),
    encodeAbiParameters(parseAbiParameters('address, address, uint256'), [ADDR.WETH, ROUTER, 0n]), // 0: everything, into the router
  ]);
  const unwrap = encodeAbiParameters(parseAbiParameters('address, uint256'), [SENDER, minOut]);
  return { to: ADDR.UNIVERSAL_ROUTER, data: execute(hex(COMMAND.v4Swap, COMMAND.unwrapWeth), [swap, unwrap], until) };
}

/** Whether a transaction would go through right now. A swap that wouldn't is left to the usual route instead. */
const wouldSucceed = (ctx: FarmCtx, req: TxRequest) =>
  ctx.pub.call({ account: ctx.address, to: req.to, data: req.data, value: req.value }).then(() => true, () => false);

const notUsed = (ctx: FarmCtx, why: string) => {
  console.warn(`[hook] ${ctx.address}: not used, ${why}`);
  return false;
};

// ---------------- The two swaps ----------------
// Both return false when the swap is left to the usual route. Deciding never throws; a transaction that fails does.

/**
 * ETH -> USDT0 through INKCOME's hook, if a swap there gives at least as much USDT0 per ETH as Velodrome, gas included.
 * Velodrome's pool is shallow, so the bot never swaps more than 0.002 ETH there; the hook swaps the whole amount, up to
 * the contract's 0.1 ETH. The router enforces the minimum output: the hook's own pool has no price to protect the user.
 */
export async function hookSwapEthForUsdt0(ctx: FarmCtx, amountIn: bigint, out: TxResult[]): Promise<boolean> {
  if (!ctx.hookRoute) return false;
  const hookIn = amountIn > HOOK_MAX_SWAP_WEI ? HOOK_MAX_SWAP_WEI : amountIn;
  const veloIn = amountIn > VELO_MAX_SWAP_WEI ? VELO_MAX_SWAP_WEI : amountIn;
  let req: TxRequest;
  try {
    const [hookOut, veloOut, gasPrice] = await Promise.all([hookQuote(ctx, 'eth', hookIn), veloQuote(ctx, ADDR.WETH, ADDR.USDT0, veloIn), gasPriceNow(ctx.pub)]);
    if (hookOut === null) return false;
    // The same as comparing "USDT0 out per ETH spent", without dividing.
    if (hookOut * (veloIn + ROUTE_GAS.veloSell * gasPrice) < veloOut * (hookIn + ROUTE_GAS.hookSell * gasPrice)) return false;
    if (!(await nearReference(ctx, hookIn, hookOut))) return notUsed(ctx, 'its price is not close to the reference price');
    req = sellEthRequest(hookIn, withSlippage(ctx, hookOut), await deadline(ctx));
    if (!(await wouldSucceed(ctx, req))) return notUsed(ctx, 'the swap ETH -> USDT0 would fail');
  } catch (err) {
    return notUsed(ctx, `the routes could not be compared (${err instanceof Error ? err.message.split('\n')[0] : err})`);
  }
  out.push(await sendTx(ctx, 'INKCOME hook: swap ETH -> USDT0', req));
  return true;
}

/**
 * USDT0 -> ETH through INKCOME's hook, if it leaves at least as much ETH as today's route for this amount (`usual`),
 * gas and approvals included. Transactions that went through are added to `out`, also when it returns false after them.
 * The swap can only be tried out once both approvals are there. If it then turns out it would fail, the usual route
 * takes over; the token's approval for Permit2 stays behind, which nobody can use without a second approval from
 * this wallet, and the next swap through the hook uses it up.
 */
export async function hookSwapUsdt0ForEth(ctx: FarmCtx, amountIn: bigint, usual: 'velodrome' | 'aero', out: TxResult[]): Promise<boolean> {
  if (!ctx.hookRoute || amountIn === 0n) return false;
  let minOut: bigint;
  try {
    const [hookOut, usualOut, gasPrice] = await Promise.all([
      hookQuote(ctx, 'usdt0', amountIn),
      usual === 'aero' ? aeroQuoteUsdt0(ctx, amountIn) : veloQuote(ctx, ADDR.USDT0, ADDR.WETH, amountIn),
      gasPriceNow(ctx.pub),
    ]);
    if (hookOut === null) return false;
    const usualGas = usual === 'aero' ? ROUTE_GAS.aeroBuy : ROUTE_GAS.veloBuy;
    if (hookOut - ROUTE_GAS.hookBuy * gasPrice < usualOut - usualGas * gasPrice) return false;
    if (!(await nearReference(ctx, hookOut, amountIn))) return notUsed(ctx, 'its price is not close to the reference price');
    minOut = withSlippage(ctx, hookOut);
  } catch (err) {
    return notUsed(ctx, `the routes could not be compared (${err instanceof Error ? err.message.split('\n')[0] : err})`);
  }
  let req: TxRequest;
  let prepared: boolean;
  try {
    // Exact amounts only, as everywhere in the bot: a swap that goes through leaves nothing approved.
    const approved = await ensureAllowance(ctx, ADDR.USDT0, 'USDT0', ADDR.PERMIT2, 'Permit2', amountIn, out);
    const permitted = await ensurePermit2(ctx, ADDR.USDT0, 'USDT0', amountIn, out);
    prepared = approved || permitted;
    req = sellUsdt0Request(amountIn, minOut, await deadline(ctx));
    // Test mode sent no approvals, so there the swap can't be tried out.
    if (!ctx.dryRun && !(await wouldSucceed(ctx, req))) return notUsed(ctx, 'the swap USDT0 -> ETH would fail');
  } catch (err) {
    // An approval is not a swap: whatever happened to it, the usual route can still do this swap, once.
    return notUsed(ctx, `it could not be prepared (${err instanceof Error ? err.message.split('\n')[0] : err})`);
  }
  out.push(await sendTx(ctx, 'INKCOME hook: swap USDT0 -> ETH', req, { dependsOnPrevious: prepared }));
  return true;
}

// ---------------- What the hook has paid ----------------

export interface HookState {
  /** WETH the hook has paid to the dip fund's wallet so far, counted by the contract. */
  totalFeesWei: bigint;
  /** WETH lying in that wallet right now: fees the fund hasn't turned into plain ETH yet. */
  fundWethWei: bigint;
}

/** The hook's numbers in one request, or null while the contract is not on Ink. */
export async function readHook(pub: PublicClient): Promise<HookState | null> {
  const [totalFees, fundWeth] = await pub.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: true,
    contracts: [
      { address: INKCOME_HOOK.HOOK, abi: inkcomeHookAbi, functionName: 'totalFees' },
      { address: ADDR.WETH, abi: erc20Abi, functionName: 'balanceOf', args: [INKCOME_HOOK.FUND] },
    ],
  });
  if (totalFees.status !== 'success' || fundWeth.status !== 'success') return null;
  return { totalFeesWei: totalFees.result, fundWethWei: fundWeth.result };
}
