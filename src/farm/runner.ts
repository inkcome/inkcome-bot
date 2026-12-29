import { formatEther, parseEther } from 'viem';
import {
  getPortfolio,
  nextGmAt,
  sayGm,
  supplyEthToTydro,
  supplyUsdcToTydro,
  swapEthForUsdc,
  swapUsdcForEth,
  unwrapAllWeth,
  veloSwapEthForUsdt,
  veloSwapUsdtForEth,
} from './actions.js';
import { HOOK_NOTE, hookSwapEthForUsdt0, hookSwapUsdt0ForEth } from './hook.js';
import { LpPriceError, sellUsdt0 } from './lp.js';
import { claimTydroRewards } from './rewards.js';
import type { FarmCtx, FarmState, Strategy, SwapVenue, TxResult } from './types.js';

const DAY = 24 * 60 * 60 * 1000;
/** Skip ETH actions smaller than this: the gas would outweigh the point of doing them. */
export const MIN_ACTION_WEI = parseEther('0.0002');
/** Stablecoin balances below this (0.5, 6 decimals) are treated as dust. */
const STABLE_DUST = 500_000n;
/** Velodrome's pool is shallow: 100 USDT0 would lose over 20% there. More than this (10, 6 decimals) goes through Aero. */
const VELO_MAX_USDT0 = 10_000_000n;
/** Only supply USDC to Tydro from 1 USDC up. */
const MIN_USDC_SUPPLY = 1_000_000n;
const TYDRO_CHECK_EVERY = DAY;
/** WETH left in the wallet (e.g. from an interrupted round) is unwrapped back to ETH from this amount up. */
const WETH_DUST = parseEther('0.00001');

export function swapIntervalMs(s: Strategy): number {
  return s.swapsPerWeek > 0 ? (7 * DAY) / s.swapsPerWeek : Number.POSITIVE_INFINITY;
}

/**
 * When this user next has scheduled work, for the scheduler. Daily GM is checked on-chain
 * during the round itself, so a GM-only user is simply due once a day.
 */
export function nextDueAt(s: Strategy, st: FarmState): number {
  const times: number[] = [];
  if (s.swapsPerWeek > 0) times.push((st.lastSwapAt ?? 0) + swapIntervalMs(s));
  if (s.tydro || s.tydroStables || s.claimRewards || s.dailyGm) times.push((st.lastTydroAt ?? 0) + TYDRO_CHECK_EVERY);
  return times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
}

export interface CycleResult {
  results: TxResult[];
  notes: string[];
  state: FarmState;
  /** The wallet has no ETH beyond the gas reserve, so nothing could run. */
  lowBalance?: boolean;
}

/** A round that failed partway. `partial` holds the transactions that did go through and the matching state. */
export class CycleError extends Error {
  constructor(public readonly cause: unknown, public readonly partial: CycleResult) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'CycleError';
  }
}

/**
 * One farming round for one wallet. Order:
 *  1. Daily GM, if on and the 24h cooldown has passed.
 *  2. If a swap is due and the wallet holds a stablecoin from the last swap, swap it back to ETH.
 *  3. Daily: claim Tydro rewards, top up Tydro ETH supply to the target share, and supply any native USDC.
 *  4. If a swap is due and step 2 didn't run, swap part of the free ETH to a stablecoin,
 *     alternating Uniswap (USDC.e) and Velodrome (USDT0, small amounts only).
 * A wallet with `hookRoute` swaps ETH and USDT0 through INKCOME's hook whenever that is at least as cheap.
 * `force` runs every enabled step now, ignoring the schedule (GM still respects its on-chain cooldown).
 */
export async function runCycle(ctx: FarmCtx, strategy: Strategy, state: FarmState, now: number, force = false): Promise<CycleResult> {
  const results: TxResult[] = [];
  const notes: string[] = [];
  const next: FarmState = { ...state };

  const swapDue = strategy.swapsPerWeek > 0 && (force || now - (state.lastSwapAt ?? 0) >= swapIntervalMs(strategy));
  const dailyDue = force || now - (state.lastTydroAt ?? 0) >= TYDRO_CHECK_EVERY;

  let p = await getPortfolio(ctx);
  if (p.eth <= ctx.gasReserveWei) {
    notes.push(ctx.dipSetAsideWei
      ? `Wallet has ${formatEther(p.eth)} ETH. ${formatEther(ctx.dipSetAsideWei)} ETH of it belongs to your dip funds and ${formatEther(ctx.gasReserveWei - ctx.dipSetAsideWei)} ETH is kept for gas, so nothing is left for airdrop farming. Deposit ETH on Ink, or take ETH out of a dip fund.`
      : `Wallet has ${formatEther(p.eth)} ETH, not more than the ${formatEther(ctx.gasReserveWei)} ETH gas reserve. Deposit ETH on Ink to start farming.`);
    return { results, notes, state: next, lowBalance: true };
  }
  const refresh = async () => {
    if (!ctx.dryRun) p = await getPortfolio(ctx);
  };
  /** Said once per round, and right away, so it is also there if a later step fails. */
  const viaHook = () => {
    if (!notes.includes(HOOK_NOTE)) notes.push(HOOK_NOTE);
  };

  try {
    // 0. Clean up: unwrap WETH left over from an interrupted round.
    if (!ctx.dryRun && p.weth >= WETH_DUST) {
      results.push(...(await unwrapAllWeth(ctx)));
      await refresh();
    }

    // 1. Daily GM
    if (strategy.dailyGm) {
      const gmReadyAt = Math.max(await nextGmAt(ctx), (state.lastGmAt ?? 0) + DAY);
      if (now >= gmReadyAt) {
        results.push(...(await sayGm(ctx)));
        next.lastGmAt = now;
      } else if (force) {
        notes.push('GM already said in the last 24 hours.');
      }
    }

    // 2. Close the previous swap round trip
    let swappedBack = false;
    if (swapDue && (p.usdcE >= STABLE_DUST || p.usdt0 >= STABLE_DUST)) {
      if (p.usdcE >= STABLE_DUST) {
        results.push(...(await swapUsdcForEth(ctx)));
        swappedBack = true;
      }
      if (p.usdt0 >= STABLE_DUST) {
        try {
          const usual = p.usdt0 > VELO_MAX_USDT0 ? 'aero' : 'velodrome';
          if (await hookSwapUsdt0ForEth(ctx, p.usdt0, usual, results)) viaHook();
          else if (usual === 'aero') await sellUsdt0(ctx, results);
          else results.push(...(await veloSwapUsdtForEth(ctx)));
          swappedBack = true;
        } catch (err) {
          if (!(err instanceof LpPriceError)) throw err;
          notes.push('Your USDT0 stays as it is for now: swapping it back at this moment would be a bad deal.');
        }
      }
      if (swappedBack) next.lastSwapAt = now;
      await refresh();
    }

    // 3. Tydro: claim rewards first, so claimed USDC is supplied again below
    if (dailyDue) {
      if (strategy.claimRewards) {
        try {
          const claimed = await claimTydroRewards(ctx);
          results.push(...claimed);
          if (claimed.length) await refresh();
        } catch (err) {
          // Rewards stay claimable: never let this stop the rest of the round.
          console.warn(`[rewards] claim for ${ctx.address} failed:`, err instanceof Error ? err.message : err);
          notes.push("Claiming Tydro rewards didn't work this time. They stay yours, and the bot tries again tomorrow.");
        }
      }
      if (strategy.tydro) {
        const free = p.eth - ctx.gasReserveWei;
        const target = ((free + p.tydroWeth) * BigInt(strategy.tydroTargetPct)) / 100n;
        // Only top up when more than 5% under target, to avoid tiny repeated deposits.
        if (p.tydroWeth < (target * 95n) / 100n) {
          let amount = target - p.tydroWeth;
          if (amount > free) amount = free;
          if (amount >= MIN_ACTION_WEI) {
            results.push(...(await supplyEthToTydro(ctx, amount)));
            if (ctx.dryRun) p = { ...p, eth: p.eth - amount, tydroWeth: p.tydroWeth + amount };
            else await refresh();
          } else {
            notes.push('Tydro ETH top-up skipped: amount too small to be worth the gas.');
          }
        }
      }
      if (strategy.tydroStables && p.usdc >= MIN_USDC_SUPPLY) {
        results.push(...(await supplyUsdcToTydro(ctx)));
        await refresh();
      }
      next.lastTydroAt = now;
    }

    // 4. Open a new swap round trip. Small wallets still swap the minimum size: for airdrop activity
    //    a small swap counts as much as a big one, and the swap is reversed next round anyway.
    if (swapDue && !swappedBack) {
      const free = p.eth - ctx.gasReserveWei;
      let amount = free > 0n ? (free * BigInt(strategy.swapPct)) / 100n : 0n;
      if (amount < MIN_ACTION_WEI && free >= MIN_ACTION_WEI * 2n) amount = MIN_ACTION_WEI;
      if (amount >= MIN_ACTION_WEI) {
        const venue: SwapVenue = state.lastVenue === 'uniswap' ? 'velodrome' : 'uniswap';
        if (venue === 'uniswap') results.push(...(await swapEthForUsdc(ctx, amount)));
        else if (await hookSwapEthForUsdt0(ctx, amount, results)) viaHook();
        else results.push(...(await veloSwapEthForUsdt(ctx, amount)));
        next.lastVenue = venue;
      } else {
        notes.push('Swap skipped: not enough free ETH after the gas reserve and Tydro supply.');
      }
      next.lastSwapAt = now;
    }
  } catch (err) {
    throw new CycleError(err, { results, notes, state: next });
  }

  if (!results.length && !notes.length) notes.push('Nothing due right now.');
  return { results, notes, state: next };
}
