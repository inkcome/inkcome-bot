import { encodeFunctionData, formatEther, maxUint256, type Address } from 'viem';
import { estimateL1Fee, estimateOperatorFee } from 'viem/op-stack';
import { ADDR, SWAP_FEE_TIERS, VELO_MAX_SWAP_WEI } from '../chain/addresses.js';
import {
  dailyGmAbi,
  dataProviderAbi,
  erc20Abi,
  poolAbi,
  quoterV2Abi,
  swapRouter02Abi,
  veloRouterAbi,
  wethAbi,
  wethGatewayAbi,
} from '../chain/abis.js';
import { sendTx, type FeeLimits } from './tx.js';
import type { FarmCtx, Portfolio, TxResult } from './types.js';

/** Tokens the bot can hold and send, with display names and decimals. */
export const TOKENS = {
  usdc: { address: ADDR.USDC, symbol: 'USDC', decimals: 6 },
  usdcE: { address: ADDR.USDC_E, symbol: 'USDC.e', decimals: 6 },
  usdt0: { address: ADDR.USDT0, symbol: 'USDT0', decimals: 6 },
} as const;
export type TokenKey = keyof typeof TOKENS;

const aTokens = new Map<Address, Address>();

async function tydroAToken(ctx: FarmCtx, asset: Address): Promise<Address> {
  let a = aTokens.get(asset);
  if (!a) {
    [a] = await ctx.pub.readContract({
      address: ADDR.TYDRO_DATA_PROVIDER,
      abi: dataProviderAbi,
      functionName: 'getReserveTokensAddresses',
      args: [asset],
    });
    aTokens.set(asset, a);
  }
  return a;
}

export const balanceOf = (ctx: FarmCtx, token: Address) =>
  ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [ctx.address] });

export async function getPortfolio(ctx: FarmCtx): Promise<Portfolio> {
  const [aWeth, aUsdc] = await Promise.all([tydroAToken(ctx, ADDR.WETH), tydroAToken(ctx, ADDR.USDC)]);
  const [eth, weth, usdc, usdcE, usdt0, tydroWeth, tydroUsdc] = await Promise.all([
    ctx.pub.getBalance({ address: ctx.address }),
    balanceOf(ctx, ADDR.WETH),
    balanceOf(ctx, ADDR.USDC),
    balanceOf(ctx, ADDR.USDC_E),
    balanceOf(ctx, ADDR.USDT0),
    balanceOf(ctx, aWeth),
    balanceOf(ctx, aUsdc),
  ]);
  return { eth, weth, usdc, usdcE, usdt0, tydroWeth, tydroUsdc };
}

export const withSlippage = (ctx: FarmCtx, amount: bigint) => (amount * BigInt(10_000 - ctx.slippageBps)) / 10_000n;
/** Swap deadline: 10 minutes after the latest block (chain time, not this machine's clock). */
export const deadline = async (ctx: FarmCtx) => (await ctx.pub.getBlock()).timestamp + 600n;

/** Approve `spender` for exactly `amount` if the current allowance is lower. Returns whether a tx was needed. */
export async function ensureAllowance(ctx: FarmCtx, token: Address, symbol: string, spender: Address, spenderName: string, amount: bigint, out: TxResult[]) {
  const allowance = await ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [ctx.address, spender] });
  if (allowance >= amount) return false;
  // Exact amount only, never unlimited.
  out.push(
    await sendTx(ctx, `Approve ${symbol} for ${spenderName}`, {
      to: token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
    }),
  );
  return true;
}

// ---------------- Tydro ----------------

/** Supply ETH to Tydro in one transaction (the gateway wraps it to WETH). */
export async function supplyEthToTydro(ctx: FarmCtx, amount: bigint): Promise<TxResult[]> {
  return [
    await sendTx(ctx, 'Tydro: supply ETH', {
      to: ADDR.TYDRO_WETH_GATEWAY,
      value: amount,
      data: encodeFunctionData({ abi: wethGatewayAbi, functionName: 'depositETH', args: [ADDR.TYDRO_POOL, ctx.address, 0] }),
    }),
  ];
}

/** Supply all native USDC in the wallet to Tydro. */
export async function supplyUsdcToTydro(ctx: FarmCtx): Promise<TxResult[]> {
  const amount = await balanceOf(ctx, ADDR.USDC);
  if (amount === 0n) return [];
  const out: TxResult[] = [];
  const approved = await ensureAllowance(ctx, ADDR.USDC, 'USDC', ADDR.TYDRO_POOL, 'Tydro', amount, out);
  out.push(
    await sendTx(
      ctx,
      'Tydro: supply USDC',
      { to: ADDR.TYDRO_POOL, data: encodeFunctionData({ abi: poolAbi, functionName: 'supply', args: [ADDR.USDC, amount, ctx.address, 0] }) },
      { dependsOnPrevious: approved },
    ),
  );
  return out;
}

/** Withdraw everything supplied on Tydro back to the wallet; WETH is unwrapped to ETH. */
export async function withdrawAllFromTydro(ctx: FarmCtx): Promise<TxResult[]> {
  const { tydroWeth, tydroUsdc } = await getPortfolio(ctx);
  const out: TxResult[] = [];
  if (tydroUsdc > 0n) {
    out.push(
      await sendTx(ctx, 'Tydro: withdraw USDC', {
        to: ADDR.TYDRO_POOL,
        data: encodeFunctionData({ abi: poolAbi, functionName: 'withdraw', args: [ADDR.USDC, maxUint256, ctx.address] }),
      }),
    );
  }
  if (tydroWeth > 0n) {
    out.push(
      await sendTx(ctx, 'Tydro: withdraw WETH', {
        to: ADDR.TYDRO_POOL,
        data: encodeFunctionData({ abi: poolAbi, functionName: 'withdraw', args: [ADDR.WETH, maxUint256, ctx.address] }),
      }),
    );
    out.push(...(await unwrapAllWeth(ctx, ctx.dryRun ? tydroWeth : undefined)));
  }
  return out;
}

/** Unwrap WETH to ETH. `assumeAmount` lets dry-run describe an unwrap of WETH it hasn't received yet. */
export async function unwrapAllWeth(ctx: FarmCtx, assumeAmount?: bigint): Promise<TxResult[]> {
  const weth = assumeAmount ?? (await balanceOf(ctx, ADDR.WETH));
  if (weth === 0n) return [];
  return [
    await sendTx(
      ctx,
      'Unwrap WETH',
      { to: ADDR.WETH, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [weth] }) },
      { dependsOnPrevious: assumeAmount !== undefined },
    ),
  ];
}

// ---------------- Daily GM ----------------

const GM_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** When this wallet can next GM, in ms since epoch (0 = never GM'd). */
export async function nextGmAt(ctx: FarmCtx): Promise<number> {
  const last = await ctx.pub.readContract({ address: ADDR.DAILY_GM, abi: dailyGmAbi, functionName: 'lastGM', args: [ctx.address] });
  return last === 0n ? 0 : Number(last) * 1000 + GM_COOLDOWN_MS;
}

export async function sayGm(ctx: FarmCtx): Promise<TxResult[]> {
  return [await sendTx(ctx, 'Ink: daily GM', { to: ADDR.DAILY_GM, data: encodeFunctionData({ abi: dailyGmAbi, functionName: 'gm' }) })];
}

// ---------------- Uniswap V3 (ETH <-> USDC.e) ----------------

/** Best Uniswap V3 quote across fee tiers. Returns null when no pool can fill the swap. */
async function bestUniQuote(ctx: FarmCtx, tokenIn: Address, tokenOut: Address, amountIn: bigint) {
  let best: { fee: number; amountOut: bigint } | null = null;
  for (const fee of SWAP_FEE_TIERS) {
    try {
      const { result } = await ctx.pub.simulateContract({
        address: ADDR.UNI_V3_QUOTER_V2,
        abi: quoterV2Abi,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      });
      if (!best || result[0] > best.amountOut) best = { fee, amountOut: result[0] };
    } catch {
      // No pool at this fee tier, or not enough liquidity.
    }
  }
  return best;
}

/** Swap ETH for USDC.e on Uniswap V3. The router wraps the ETH itself, so this is one transaction. */
export async function swapEthForUsdc(ctx: FarmCtx, amountIn: bigint): Promise<TxResult[]> {
  const quote = await bestUniQuote(ctx, ADDR.WETH, ADDR.USDC_E, amountIn);
  if (!quote) throw new Error('No Uniswap pool can fill this ETH -> USDC.e swap right now');
  const swap = await sendTx(ctx, `Uniswap: swap ETH -> USDC.e`, {
      to: ADDR.UNI_V3_SWAP_ROUTER02,
      value: amountIn,
      data: encodeFunctionData({
        abi: swapRouter02Abi,
        functionName: 'exactInputSingle',
        args: [{ tokenIn: ADDR.WETH, tokenOut: ADDR.USDC_E, fee: quote.fee, recipient: ctx.address, amountIn, amountOutMinimum: withSlippage(ctx, quote.amountOut), sqrtPriceLimitX96: 0n }],
      }),
    });
  return [{ ...swap, feeBaseWei: amountIn }];
}

/** Swap all USDC.e back to WETH on Uniswap V3, then unwrap to ETH. */
export async function swapUsdcForEth(ctx: FarmCtx): Promise<TxResult[]> {
  const amountIn = await balanceOf(ctx, ADDR.USDC_E);
  if (amountIn === 0n) return [];
  const quote = await bestUniQuote(ctx, ADDR.USDC_E, ADDR.WETH, amountIn);
  if (!quote) throw new Error('No Uniswap pool can fill this USDC.e -> ETH swap right now');
  const out: TxResult[] = [];
  const approved = await ensureAllowance(ctx, ADDR.USDC_E, 'USDC.e', ADDR.UNI_V3_SWAP_ROUTER02, 'Uniswap', amountIn, out);
  out.push({
    feeBaseWei: quote.amountOut,
    ...(await sendTx(
      ctx,
      `Uniswap: swap USDC.e -> WETH`,
      {
        to: ADDR.UNI_V3_SWAP_ROUTER02,
        data: encodeFunctionData({
          abi: swapRouter02Abi,
          functionName: 'exactInputSingle',
          args: [{ tokenIn: ADDR.USDC_E, tokenOut: ADDR.WETH, fee: quote.fee, recipient: ctx.address, amountIn, amountOutMinimum: withSlippage(ctx, quote.amountOut), sqrtPriceLimitX96: 0n }],
        }),
      },
      { dependsOnPrevious: approved },
    )),
  });
  out.push(...(await unwrapAllWeth(ctx, ctx.dryRun ? quote.amountOut : undefined)));
  return out;
}

// ---------------- Velodrome (ETH <-> USDT0, small swaps only) ----------------

const veloRoute = (from: Address, to: Address) => [{ from, to, stable: false }] as const;

export async function veloQuote(ctx: Pick<FarmCtx, 'pub'>, from: Address, to: Address, amountIn: bigint): Promise<bigint> {
  const amounts = await ctx.pub.readContract({ address: ADDR.VELO_ROUTER, abi: veloRouterAbi, functionName: 'getAmountsOut', args: [amountIn, [...veloRoute(from, to)]] });
  return amounts[amounts.length - 1];
}

/** Swap ETH for USDT0 on Velodrome. Capped at VELO_MAX_SWAP_WEI because the pool is shallow. */
export async function veloSwapEthForUsdt(ctx: FarmCtx, amountIn: bigint): Promise<TxResult[]> {
  const amount = amountIn > VELO_MAX_SWAP_WEI ? VELO_MAX_SWAP_WEI : amountIn;
  const quote = await veloQuote(ctx, ADDR.WETH, ADDR.USDT0, amount);
  const swap = await sendTx(ctx, 'Velodrome: swap ETH -> USDT0', {
      to: ADDR.VELO_ROUTER,
      value: amount,
      data: encodeFunctionData({
        abi: veloRouterAbi,
        functionName: 'swapExactETHForTokens',
        args: [withSlippage(ctx, quote), [...veloRoute(ADDR.WETH, ADDR.USDT0)], ctx.address, await deadline(ctx)],
      }),
    });
  return [{ ...swap, feeBaseWei: amount }];
}

/** Swap all USDT0 back to ETH on Velodrome (the router unwraps WETH itself). */
export async function veloSwapUsdtForEth(ctx: FarmCtx): Promise<TxResult[]> {
  const amountIn = await balanceOf(ctx, ADDR.USDT0);
  if (amountIn === 0n) return [];
  const quote = await veloQuote(ctx, ADDR.USDT0, ADDR.WETH, amountIn);
  const out: TxResult[] = [];
  const approved = await ensureAllowance(ctx, ADDR.USDT0, 'USDT0', ADDR.VELO_ROUTER, 'Velodrome', amountIn, out);
  out.push({
    feeBaseWei: quote,
    ...(await sendTx(
      ctx,
      'Velodrome: swap USDT0 -> ETH',
      {
        to: ADDR.VELO_ROUTER,
        data: encodeFunctionData({
          abi: veloRouterAbi,
          functionName: 'swapExactTokensForETH',
          args: [amountIn, withSlippage(ctx, quote), [...veloRoute(ADDR.USDT0, ADDR.WETH)], ctx.address, await deadline(ctx)],
        }),
      },
      { dependsOnPrevious: approved },
    )),
  });
  return out;
}

// ---------------- Sending funds out ----------------

/**
 * The limits an ETH transfer is sent with, and the most it can cost with them, including Ink's L1 data fee. The network
 * refuses a transaction when the wallet can't pay for its limits, so what stays behind has to come from the same numbers:
 * left to itself, viem takes whatever the RPC suggests, and Alchemy suggests more than others.
 */
async function ethTransferFee(ctx: FarmCtx, to: Address): Promise<{ limits: FeeLimits; most: bigint }> {
  const tx = { account: ctx.address, to, value: 1n } as const;
  const [fees, estimate, l1Fee, operatorFee] = await Promise.all([
    ctx.pub.estimateFeesPerGas(),
    ctx.pub.estimateGas(tx),
    estimateL1Fee(ctx.pub, { ...tx, chain: ctx.pub.chain }),
    estimateOperatorFee(ctx.pub, { ...tx, chain: ctx.pub.chain }),
  ]);
  const limits: FeeLimits = {
    // A plain wallet always takes 21000. An address with code may need more than the estimate by the time it is sent.
    gas: estimate > 21_000n ? (estimate * 3n) / 2n : estimate,
    // Twice, so the fee may rise a lot between the attempts. Only the price of the moment is paid.
    maxFeePerGas: fees.maxFeePerGas * 2n,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  return { limits, most: limits.gas * limits.maxFeePerGas + (l1Fee + operatorFee) * 2n };
}

async function ethToSend(ctx: FarmCtx, to: Address, keepWei: bigint): Promise<{ max: bigint; limits: FeeLimits }> {
  const [eth, { limits, most }] = await Promise.all([ctx.pub.getBalance({ address: ctx.address }), ethTransferFee(ctx, to)]);
  return { max: eth > most + keepWei ? eth - most - keepWei : 0n, limits };
}

/** ETH that can be sent right now: wallet balance minus the most the transfer itself can cost, and minus `keepWei`. */
export async function maxSendableEth(ctx: FarmCtx, to: Address, keepWei = 0n): Promise<bigint> {
  return (await ethToSend(ctx, to, keepWei)).max;
}

export async function sendEth(ctx: FarmCtx, to: Address, amount: bigint | 'max', keepWei = 0n, keepWhy?: string): Promise<TxResult[]> {
  const { max, limits } = await ethToSend(ctx, to, keepWei);
  const value = amount === 'max' ? max : amount;
  if (keepWei > 0n && (value <= 0n || value > max)) throw new Error(keepWhy ?? `Your yield farming position needs ${formatEther(keepWei)} ETH in the wallet for gas. Send less, or close the position first.`);
  if (value <= 0n) throw new Error('Not enough ETH to cover the network fee.');
  if (value > max) throw new Error('Not enough ETH in the wallet for this amount plus the network fee.');
  return [await sendTx(ctx, 'Send ETH', { to, value, limits })];
}

export async function sendToken(ctx: FarmCtx, token: TokenKey, to: Address, amount: bigint | 'max'): Promise<TxResult[]> {
  const t = TOKENS[token];
  const bal = await balanceOf(ctx, t.address);
  const value = amount === 'max' ? bal : amount;
  if (value <= 0n) throw new Error(`No ${t.symbol} to send.`);
  if (value > bal) throw new Error(`Not enough ${t.symbol} in the wallet.`);
  return [
    await sendTx(ctx, `Send ${t.symbol}`, {
      to: t.address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, value] }),
    }),
  ];
}

/** Exit everything to `to`: pull funds out of Tydro, unwrap WETH, send all tokens, then all ETH minus the fee and `keepWei`. */
export async function withdrawEverything(ctx: FarmCtx, to: Address, keepWei = 0n): Promise<TxResult[]> {
  const results: TxResult[] = [];
  results.push(...(await withdrawAllFromTydro(ctx)));
  results.push(...(await unwrapAllWeth(ctx)));
  for (const key of Object.keys(TOKENS) as TokenKey[]) {
    if ((await balanceOf(ctx, TOKENS[key].address)) > 0n) results.push(...(await sendToken(ctx, key, to, 'max')));
  }
  if ((await maxSendableEth(ctx, to, keepWei)) > 0n) results.push(...(await sendEth(ctx, to, 'max', keepWei)));
  return results;
}
