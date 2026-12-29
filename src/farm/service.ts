import { formatUnits, type Address } from 'viem';
import type { Config } from '../config.js';
import { dipOwner, type ActivityStats, type Db, type DipFundRow, type DipLot, type DipTotals, type Earnings, type HedgeRow, type LpRow, type StoredBalances, type UserRow } from '../db.js';
import { makePublicClient } from '../chain/client.js';
import { ADDR, INKCOME_HOOK } from '../chain/addresses.js';
import { getUsdPrices, type UsdPrices } from '../chain/price.js';
import { readBalances, type WatchedBalances } from '../chain/balances.js';
import { fetchRates, fetchRewards, type TokenReward, type TydroRates } from '../chain/merkl.js';
import { privyWalletClient } from '../privy/account.js';
import { getOrCreateDipFund } from '../privy/wallets.js';
import { getPortfolio, maxSendableEth, sendEth, sendToken, unwrapAllWeth, withdrawEverything, type TokenKey } from './actions.js';
import { CycleError, nextDueAt, runCycle, type CycleResult } from './runner.js';
import { payFee, swapFee } from './fees.js';
import { claimedSoFar, claimTydroRewards } from './rewards.js';
import { readHook, type HookState } from './hook.js';
import {
  backfillPrices, buyCoin, cleanOptions, coinOfFund, CoinProblem, COINS, decide, findCoin, fundRules, NO_FALL, NOTE_EVERY_MS, optionLimits, proveSellable, readMarket, readPrice, sellCoins, sellLot,
  type Coin, type DipDecision, type DipFall, type DipMarket, type DipPreset, type DipRules, type FoundCoin, type FundOptions, type NumberOption,
} from './dip.js';
import { v4Quote } from './v4.js';
import { eth } from '../format.js';
import { erc20Abi, multicall3Abi } from '../chain/abis.js';
import { MULTICALL3 } from '../chain/balances.js';
import { advance, confirmMissing, ethInPosition, fund, LpGoneError, LpWaitError, readHolders, readPool, readStatus, usdPerEth, walletFunds, type LpSettings, type LpStatus } from './lp.js';
import { advanceHedge, assertNadoTakesOrders, beginClose, HedgeWaitError, minProtectedEth, plan, readHedge, type HedgeNote, type HedgeRules, type HedgeStatus } from './hedge.js';
import { HttpNado, type NadoApi } from '../nado/client.js';
import type { FarmCtx, FarmState, Portfolio, TxResult } from './types.js';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Smaller amounts arriving don't get a message: referral payouts are tiny, and anyone can send dust. */
const MIN_DEPOSIT_WEI = 100_000_000_000_000n; // 0.0001 ETH
const MIN_DEPOSIT_USDC = 500_000n; // 0.5 USDC

/** How long the price must stay outside a range before it is moved, so a short spike doesn't trigger a move. */
export const LP_OUT_BEFORE_MOVE_MS = 30 * 60 * 1000;
/** After a failed move, wait before trying that position again. */
const LP_RETRY_MS = 60 * 60 * 1000;
/** After a failed look at a protection, the next try. Short: a bet that doesn't follow its position protects less. */
const HEDGE_RETRY_MS = 10 * 60 * 1000;
/** An older reference price than this is not used for positions. */
const MAX_PRICE_AGE_MS = 5 * 60 * 1000;

/**
 * INKCOME's hook pays its fee to the dip fund's wallet as WETH. The fund turns it into plain ETH from this much up,
 * so the gas stays a tiny part of it.
 */
export const DIP_UNWRAP_FROM_WEI = 100_000_000_000_000n; // 0.0001 ETH
/** After an unwrap that failed, wait before trying again. */
const DIP_UNWRAP_RETRY_MS = 60 * 60 * 1000;

/** After a purchase or sale that failed, wait this long before trying again; from the third failure in a row, an hour. */
const DIP_RETRY_SOON_MS = 5 * 60 * 1000;
const DIP_RETRY_MS = 60 * 60 * 1000;
/** The admin is told at this many failures in a row: one or two are usually the network. */
const DIP_TELL_AT_FAILURES = 3;
/** Failures further apart than this don't count as "in a row". */
const DIP_FAILURE_STREAK_MS = 6 * 60 * 60 * 1000;
/** After a failed pass over the price history, the next one. */
const DIP_FILL_AGAIN_MS = 60 * 60 * 1000;
/** A second pass over the price history this long after the first, for hours the RPC didn't answer for. */
const DIP_REFILL_AFTER_MS = 10 * 60 * 1000;
/** Noted prices older than this are thrown away. */
const KEEP_PRICES_MS = 120 * 24 * 60 * 60 * 1000;
/** INKCOME's own fund in the dip tool's records. A user's fund is `f` and its number (`dipOwner` in db.ts). */
export const DIP_FUND = 'fund';
/** A user's fund pays our fee once this much is owed, so that a small trade doesn't cost two more transactions. */
const DIP_PAY_FEE_FROM_WEI = 20_000_000_000_000n; // 0.00002 ETH
/**
 * A purchase that was handed to the network and never seen to go through can still arrive this long afterwards (a swap
 * is only valid for 10 minutes). Coins that turn up in that time are that purchase.
 */
const DIP_UNSEEN_BUY_MS = 15 * 60 * 1000;
/** In place of a transaction hash, for a purchase the bot sent and only found in the wallet afterwards. */
export const UNSEEN_TX = 'unseen';

/** One fund as the trading code sees it: INKCOME's own, or a user's. */
interface DipBook {
  /** Its name in the records: `fund`, or `f` and the number of a user's fund. */
  owner: string;
  coin: Coin;
  rules: DipRules;
  /** A user's fund: its ETH is a number in the records, each trade pays our fee, and it trades inside its owner's lock. */
  fundId?: number;
}

interface DipMemory {
  /** After a failed purchase or sale: when the fund tries again. */
  retryAt: number;
  failures: { count: number; lastAt: number };
  /** Purchases whose sale just failed are left alone for a while, so they can't hold up the others. */
  leaveAlone: Map<number, number>;
  /** Test mode: when a trade was last simulated. */
  dryAt: number;
}

interface DipCoinMemory {
  /** How many days back the price history is filled in: as far as the longest average of the coin's funds. */
  days: number;
  fillPasses: number;
  fillAt: number;
  filling: boolean;
  noPriceSince: number;
  noPriceToldAt: number;
}

type DipGap =
  | { kind: 'missing'; coins: bigint }
  | { kind: 'found'; coins: bigint; basis: number; worthWei: bigint }
  /** Coins from a purchase the bot sent for `wei` at `at` and did not see go through. */
  | { kind: 'unseen'; coins: bigint; wei: bigint; at: number };

/** What the bot found out about a coin for someone who wants a fund for it. */
export interface DipOffer extends FoundCoin {
  /** The coin has as many days of price history as the average needs, so a fund can trade at once. */
  oldEnough: boolean;
  /** The longest average, in days, of those a fund can be set to, that the coin has enough price history for. */
  historyDays: number;
  /** Coins of this kind that the user's wallet holds already. They will belong to the fund. */
  heldCoins: bigint;
  /** ETH in the user's wallet that is free for a fund, and the least and the most a fund can be opened with. */
  freeWei: bigint;
  minWei: bigint;
  maxWei: bigint;
  testWei: bigint;
  feePercent: number;
}

export interface DipOpened {
  /** Null in test mode, where no fund is opened. */
  fund: DipFundRow | null;
  results: TxResult[];
  testCostWei: bigint;
}

export interface DipClosed {
  fund: DipFundRow;
  results: TxResult[];
  /** What selling the coins brought, before our fee, and the fee. Both 0 when the coins were kept. */
  receivedWei: bigint;
  feeWei: bigint;
  /** The fund's ETH that is free in the wallet again. */
  freedWei: bigint;
  coinsKept: bigint;
}

/** What the dip fund has and sees, for its screen. */
export interface DipStatus {
  coin: Coin;
  rules: DipRules;
  wallet: Address;
  /** All ETH in the fund's wallet, and the part above the gas reserve that can buy. */
  ethWei: bigint;
  cashWei: bigint;
  /** ETH that always stays in the fund's wallet for gas. */
  gasReserveWei: bigint;
  coinsHeld: bigint;
  /** Null when the pool gives no price right now. */
  market: DipMarket | null;
  /** What the rule says right now. Null without a price. */
  decision: DipDecision | null;
  /** What the fund did in the fall it is in. */
  fall?: DipFall;
  /** The bot is still reading the coin's price history from the chain (the first minute after a start). */
  loadingHistory: boolean;
  /** After a failed purchase or sale: when the fund tries again. 0 when nothing failed. */
  retryAt: number;
  lots: DipLot[];
  totals: DipTotals;
  /** A user's fund. Left out for INKCOME's own. */
  fund?: DipFundRow;
  /** A user's fund: how much of `cashWei` is really free in the wallet right now. Less when ETH left the wallet without the bot. */
  spendableWei?: bigint;
}

/** Something a dip fund did: INKCOME's own (the admin is told) or, with `fund`, a user's (its owner is told). */
export type DipEvent = (
  | { kind: 'bought'; coin: Coin; coins: bigint; wei: bigint; underPercent: number; result: TxResult }
  /** `stop`: the stop-loss sold it. `freedWei`: the part of the profit that went back to the wallet. */
  | { kind: 'sold'; coin: Coin; coins: bigint; costWei: bigint; receivedWei: bigint; result: TxResult; stop?: true; freedWei?: bigint }
  /** The crash stop: the fund has spent as much on this fall as it may, and buys again once the price is back at its average. */
  | { kind: 'crash-stop'; coin: Coin; spentWei: bigint; percent: number }
  /** `stop`: a sale of the stop-loss, which is tried again every 5 minutes and not every hour. */
  | { kind: 'failed'; coin: Coin; what: 'buy' | 'sell'; error: string; stop?: true }
) & { fund?: DipFundRow };

/** What a user could put into "Yield farming" right now. */
export interface LpOffer {
  minWei: bigint;
  /** Smallest of the user's own limit, the room left for everyone, and the ETH they have (Tydro included). */
  maxWei: bigint;
  /** ETH in the wallet above the gas reserve; the rest of a deposit comes from Tydro. */
  freeWei: bigint;
  ethUsd: number;
  /** The limit for all users together is reached. */
  full: boolean;
}

export interface LpResult {
  results: TxResult[];
  note: string | null;
}

/** Whether, and with what, a user could switch "price protection" on right now. */
export interface HedgeOffer {
  /** Why not, if not: no open position, the position holds too little ETH, or too little free ETH for the cushion. */
  blocked: 'position' | 'small' | 'eth' | null;
  /** ETH to set aside as the cushion, and the user's free ETH. */
  marginWei: bigint;
  freeWei: bigint;
  /** The bet: ETH in the position now. */
  betEth: number;
  /** The least ETH a position must hold to be protected. */
  minBetEth: number;
  ethUsd: number;
}

export interface HedgeResult {
  results: TxResult[];
  note: HedgeNote | null;
}

/** Something that happened to a protection, to tell its user about. */
export interface HedgeEvent {
  user: UserRow;
  kind: Exclude<HedgeNote['kind'], 'adjusted' | 'requested'> | 'failed';
  usd?: number;
  note?: string;
  /** With `thin`: the bet was ended, not only made smaller. */
  ended?: boolean;
  results: TxResult[];
}

/** Something the bot did to a position by itself, to tell its user about. */
export interface LpEvent {
  user: UserRow;
  kind: 'moved' | 'opened' | 'cancelled' | 'closed' | 'gone' | 'failed';
  results: TxResult[];
  note: string | null;
}

export interface Deposit {
  user: UserRow;
  eth: bigint;
  usdc: bigint;
  /** The wallet's whole ETH balance now. */
  ethBalance: bigint;
}

export interface PointsSummary {
  points: number;
  /** Growth compared with about a week ago (or as far back as we have data). Null on the first look. */
  gained: { points: number; days: number } | null;
  usdcClaimed: bigint;
  usdcReady: bigint;
  usdcPending: bigint;
  rates: TydroRates | null;
}

export interface WeeklyReport {
  activity: ActivityStats;
  earnings: Earnings;
  /** Null if Merkl couldn't be reached. */
  points: PointsSummary | null;
  /** The user's "Yield farming" position, if they have one that can be read. */
  lp?: LpStatus | null;
}

const pointsTotal = (r: TokenReward | null) => Number(formatUnits((r?.earned ?? 0n) + (r?.pending ?? 0n), 18));

/**
 * Interest since the balances were stored: aToken balances grow by themselves between the bot's own actions.
 * Growth faster than 50% a year isn't interest (the user supplied more with their exported key), so it's ignored.
 */
export function interestSince(before: StoredBalances, now: WatchedBalances, at: number): { eth: bigint; usdc: bigint } {
  const growth = (a: bigint, b: bigint) => {
    const most = (a * BigInt(Math.max(0, at - before.tydroAt))) / BigInt(2 * 365 * 24 * 60 * 60 * 1000) + 2n;
    return b > a && b - a <= most ? b - a : 0n;
  };
  return { eth: growth(before.aWeth, now.aWeth), usdc: growth(before.aUsdc, now.aUsdc) };
}

/** Glue between users in the database, their Privy wallets and the farming logic. One lock per user. */
export class FarmService {
  private pub;
  private busy = new Set<number>();
  /**
   * Test mode keeps its own schedule in memory, so simulated rounds follow the normal timing (no repeat every
   * scheduler tick) without touching the saved schedule that real farming uses.
   */
  private dryState = new Map<number, FarmState>();
  /** Goes up whenever the bot starts or finishes moving a user's funds, so a balance check in between is discarded. */
  private epoch = new Map<number, number>();
  /** Block of each user's latest transaction: balances read before it are out of date. */
  private lastTxBlock = new Map<number, bigint>();

  constructor(private cfg: Config, private db: Db) {
    this.pub = makePublicClient(cfg.INK_RPC_URL);
  }

  ctxFor(u: UserRow): FarmCtx {
    return {
      pub: this.pub,
      wallet: privyWalletClient(this.cfg, u.walletId, u.address),
      address: u.address,
      dryRun: this.cfg.DRY_RUN,
      // Airdrop farming treats the ETH of the user's dip funds like the gas reserve: it never touches it.
      gasReserveWei: this.reservedWei(u.tgId),
      dipSetAsideWei: this.db.dipReservedWei(u.tgId) || undefined,
      slippageBps: this.cfg.SWAP_SLIPPAGE_BPS,
      onMined: (block) => void this.lastTxBlock.set(u.tgId, block),
      lastBlock: () => this.lastTxBlock.get(u.tgId) ?? 0n,
      ethUsd: () => this.recentEthUsd(),
      hookRoute: this.hookAllowed(u.tgId),
    };
  }

  portfolio(u: UserRow): Promise<Portfolio> {
    return getPortfolio(this.ctxFor(u));
  }

  /** USD prices from Tydro's oracle, or null if unavailable. */
  prices(): Promise<UsdPrices | null> {
    return getUsdPrices(this.pub);
  }

  /** ETH's price for decisions about money: null rather than an old one. */
  private async recentEthUsd(): Promise<number | null> {
    const p = await this.prices();
    return p && Date.now() - (p.at ?? Date.now()) < MAX_PRICE_AGE_MS ? p.eth : null;
  }

  isBusy(tgId: number): boolean {
    return this.busy.has(tgId);
  }

  /** Waits until no round or withdrawal is in progress (used on shutdown). Returns false on timeout. */
  async idle(timeoutMs: number): Promise<boolean> {
    this.stopping = true; // no dip fund starts a new trade from here on
    const deadline = Date.now() + timeoutMs;
    while (this.busy.size > 0 || this.dipTrading) {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 500));
    }
    return true;
  }

  private stateFor(u: UserRow): FarmState {
    return this.cfg.DRY_RUN ? (this.dryState.get(u.tgId) ?? u.state) : u.state;
  }

  isDue(u: UserRow, now = Date.now()): boolean {
    return nextDueAt(u.strategy, this.stateFor(u)) <= now;
  }

  /**
   * `ownHedgeFlow`: this is price protection's own work. Anything else that runs while a protection's cushion is on
   * its way through the wallet (to Nado, or back) may change the wallet's WETH and USDT0. The protection counts as
   * its own only what is above a stored amount, so that amount moves along with whatever the other flow did.
   */
  private async locked<T>(tgId: number, fn: () => Promise<T>, ownHedgeFlow = false): Promise<T> {
    if (this.busy.has(tgId)) throw new BusyError();
    this.busy.add(tgId);
    // Whatever goes wrong below, the wallet is released again.
    try {
      this.bumpEpoch(tgId);
      const before = ownHedgeFlow ? null : await this.hedgeWalletFunds(tgId);
      try {
        if (!this.cfg.DRY_RUN) await this.accrueInterest(tgId);
        return await fn();
      } finally {
        if (before) await this.moveHedgeBaseline(tgId, before).catch((err) => console.warn(`[hedge] user ${tgId}: baseline not moved: ${errorText(err)}`));
        // Start from the new balances, so the bot's own swaps and withdrawals never look like deposits.
        if (!this.cfg.DRY_RUN) await this.rememberBalances(tgId);
        this.bumpEpoch(tgId);
      }
    } finally {
      this.busy.delete(tgId);
    }
  }

  /** The wallet's WETH and USDT0, if the user has a protection whose money may be passing through the wallet. Never throws. */
  private async hedgeWalletFunds(tgId: number): Promise<{ usdt0: bigint; weth: bigint } | null> {
    try {
      if (this.cfg.DRY_RUN || !this.db.currentHedge(tgId)) return null;
      const u = this.db.getUser(tgId);
      return u ? await walletFunds(this.ctxFor(u)) : null;
    } catch {
      return null;
    }
  }

  /**
   * After a flow that was not price protection's own: what that flow added to or took from the wallet's WETH and
   * USDT0 is not the protection's, so the amount the protection counts from moves by the same.
   * If the flow took more USDT0 than that (a farming round swaps all of it back to ETH), it took the protection's
   * too, and none of it is left to count.
   */
  private async moveHedgeBaseline(tgId: number, before: { usdt0: bigint; weth: bigint }): Promise<void> {
    const hedge = this.db.currentHedge(tgId);
    const u = this.db.getUser(tgId);
    if (!hedge || !u || hedge.step === 'open') return;
    const after = await walletFunds(this.ctxFor(u));
    const [usdt0, weth] = [hedge.baseUsdt0 + after.usdt0 - before.usdt0, hedge.baseWeth + after.weth - before.weth];
    this.db.updateHedge(hedge.id, { baseUsdt0: usdt0 > 0n ? usdt0 : 0n, baseWeth: weth > 0n ? weth : 0n });
  }

  /** Set when the bot is shutting down. */
  private stopping = false;

  private bumpEpoch(tgId: number): void {
    this.epoch.set(tgId, (this.epoch.get(tgId) ?? 0) + 1);
  }

  /** Books the Tydro interest earned since last time. Never throws: it's only for the report. */
  private async accrueInterest(tgId: number): Promise<void> {
    const u = this.db.getUser(tgId);
    const before = this.db.getBalances(tgId);
    if (!u || !before) return;
    const epoch = this.epoch.get(tgId);
    try {
      const [now] = await readBalances(this.pub, [u.address]);
      if (now.block <= before.block || this.epoch.get(tgId) !== epoch) return;
      const at = Date.now();
      const interest = interestSince(before, now, at);
      this.db.addEarning(tgId, 'interest_eth', interest.eth, at);
      this.db.addEarning(tgId, 'interest_usdc', interest.usdc, at);
      // Only the Tydro side: wallet balances are left for the deposit check to compare.
      const latest = this.db.getBalances(tgId) ?? before;
      this.db.setBalances(tgId, { ...latest, aWeth: now.aWeth, aUsdc: now.aUsdc, tydroAt: at });
    } catch (err) {
      console.warn(`[interest] user ${tgId}: ${errorText(err)}`);
    }
  }

  /** Stores the wallet's balances after the bot moved funds. Never throws: without them the next check starts over. */
  async rememberBalances(tgId: number): Promise<void> {
    const u = this.db.getUser(tgId);
    if (!u) return;
    try {
      const [b] = await readBalances(this.pub, [u.address]);
      if (b.block < (this.lastTxBlock.get(tgId) ?? 0n)) throw new Error('the RPC is behind the last transaction');
      this.db.setBalances(tgId, { ...b, tydroAt: Date.now() });
    } catch (err) {
      console.warn(`[balances] user ${tgId}: ${errorText(err)}`);
      this.db.clearBalances(tgId);
    }
  }

  /**
   * Compares every wallet with its last known balances and returns the deposits that arrived.
   * Also ends the low-balance state of wallets that have enough ETH again, so farming resumes.
   */
  async checkDeposits(): Promise<Deposit[]> {
    const users = this.db.allUsers().filter((u) => !this.busy.has(u.tgId));
    const epochs = new Map(users.map((u) => [u.tgId, this.epoch.get(u.tgId)]));
    const balances = await readBalances(this.pub, users.map((u) => u.address));
    const out: Deposit[] = [];
    users.forEach((user, i) => {
      const now = balances[i];
      // The bot touched this wallet while we were reading, or the RPC answered from an old block: check next time.
      if (this.busy.has(user.tgId) || this.epoch.get(user.tgId) !== epochs.get(user.tgId)) return;
      const before = this.db.getBalances(user.tgId);
      if (now.block < (before?.block ?? 0n) || now.block < (this.lastTxBlock.get(user.tgId) ?? 0n)) return;

      this.db.setBalances(user.tgId, before
        ? { ...before, eth: now.eth, usdc: now.usdc, block: now.block }
        : { ...now, tydroAt: Date.now() });
      if (user.lowAlertedAt && now.eth > this.reservedWei(user.tgId)) this.db.setLowAlerted(user.tgId, null);
      if (!before) return; // first look at this wallet: nothing to compare with

      const eth = now.eth - before.eth >= MIN_DEPOSIT_WEI ? now.eth - before.eth : 0n;
      const usdc = now.usdc - before.usdc >= MIN_DEPOSIT_USDC ? now.usdc - before.usdc : 0n;
      if (eth > 0n || usdc > 0n) out.push({ user, eth, usdc, ethBalance: now.eth });
    });
    return out;
  }

  private async snapshotPoints(u: UserRow): Promise<void> {
    try {
      const { points } = await fetchRewards(u.address);
      this.db.savePoints(u.tgId, pointsTotal(points));
    } catch (err) {
      console.warn(`[points] user ${u.tgId}: ${errorText(err)}`);
    }
  }

  /** The wallet's Tydro Ink Points and USDC rewards. Throws if they can't be read. */
  async points(u: UserRow): Promise<PointsSummary> {
    const [rewards, claimed, rates] = await Promise.all([fetchRewards(u.address), claimedSoFar(this.pub, u.address), fetchRates()]);
    const points = pointsTotal(rewards.points);
    const now = Date.now();
    const before = this.db.pointsBefore(u.tgId, now - WEEK_MS);
    this.db.savePoints(u.tgId, points, now);
    const days = before ? Math.round((now - before.at) / (WEEK_MS / 7)) : 0;
    const earned = rewards.usdc?.earned ?? 0n;
    return {
      points,
      gained: before && days >= 1 ? { points: Math.max(0, points - before.points), days } : null,
      usdcClaimed: claimed.usdc,
      usdcReady: earned > claimed.usdc ? earned - claimed.usdc : 0n,
      usdcPending: rewards.usdc?.pending ?? 0n,
      rates,
    };
  }

  /** What the last 7 days brought this user. */
  async weeklyReport(u: UserRow): Promise<WeeklyReport> {
    if (!this.cfg.DRY_RUN && !this.busy.has(u.tgId)) await this.accrueInterest(u.tgId);
    const since = Date.now() - WEEK_MS;
    const points = await this.points(u).catch((err) => {
      console.warn(`[points] user ${u.tgId}: ${errorText(err)}`);
      return null;
    });
    const lp = await this.lpStatus(u).catch((err) => {
      console.warn(`[lp] user ${u.tgId}: ${errorText(err)}`);
      return null;
    });
    return { activity: this.db.activitySince(u.tgId, since), earnings: this.db.earningsSince(u.tgId, since), points, lp };
  }

  /**
   * Pays whatever platform fee this user owes. Call only inside the user's lock.
   * Never throws: a failed payment stays owed and is retried next round or before a withdrawal.
   */
  private async settleFees(tgId: number): Promise<TxResult[]> {
    const u = this.db.getUser(tgId);
    if (!u || u.feeOwedWei === 0n || !this.cfg.feeAddress) return [];
    const referrer = u.referredBy ? this.db.getUser(u.referredBy) : null;
    try {
      // Never out of ETH that belongs to the user's dip funds: then the fee stays owed until there is free ETH again.
      const paid = await payFee(this.ctxFor(u), u.feeOwedWei, this.cfg.feeAddress, referrer?.address ?? null, this.cfg.REFERRAL_SHARE_PERCENT, 'Platform fee', this.db.dipReservedWei(tgId));
      this.db.recordFeePaid(tgId, paid.toTreasury, referrer?.tgId ?? null, paid.toReferrer);
      this.db.logResults(tgId, paid.results);
      return paid.results;
    } catch (err) {
      this.db.logError(tgId, 'platform fee', errorText(err));
      return [];
    }
  }

  /** Run one cycle and record it. `force` ignores the schedule (used by /run). */
  runUser(u: UserRow, force: boolean): Promise<CycleResult> {
    if (u.walletNo > 1) return Promise.reject(new Error('Extra wallets are only for dip funds. They never farm.'));
    return this.locked(u.tgId, async () => {
      // An unfinished position has its WETH and USDT0 in the wallet, and a round would swap those: finish it first.
      const unfinished = this.db.currentLp(u.tgId);
      const finished = unfinished && unfinished.step !== 'open' && !this.cfg.DRY_RUN ? await this.advanceLp(u, unfinished.id) : null;
      let res: CycleResult;
      let failure: unknown = null;
      try {
        res = await runCycle(this.ctxFor(u), u.strategy, this.stateFor(u), Date.now(), force);
      } catch (err) {
        if (!(err instanceof CycleError)) {
          this.db.logError(u.tgId, 'farming cycle', errorText(err));
          throw err;
        }
        // Failed partway: still record what went through, so history, schedule and fees stay correct.
        res = err.partial;
        failure = err.cause;
      }

      this.db.logResults(u.tgId, res.results);
      // Test mode: schedule kept in memory only, and no fees.
      if (this.cfg.DRY_RUN) {
        this.dryState.set(u.tgId, res.state);
      } else {
        this.db.setState(u.tgId, res.state);
        const fee = swapFee(res.results, this.cfg.swapFeePpm);
        if (fee > 0n) this.db.addFeeOwed(u.tgId, fee);
        const feeResults = await this.settleFees(u.tgId);
        res.results.push(...feeResults);
        if (!failure && !feeResults.length && (this.db.getUser(u.tgId)?.feeOwedWei ?? 0n) > 0n) {
          res.notes.push('The platform fee will be collected next round.');
        }
      }

      // Already recorded, so only for the message to the user.
      if (finished?.results.length) res.results.unshift(...finished.results);
      if (finished?.note) res.notes.push(finished.note);

      // One points value per farming day, so the points screen and weekly report can show growth.
      if (!this.cfg.DRY_RUN && res.results.length) await this.snapshotPoints(u);

      if (failure) {
        this.db.logError(u.tgId, 'farming cycle', errorText(failure));
        throw new RoundFailedError(errorText(failure), res);
      }
      return res;
    });
  }

  // ---------------- Yield farming ----------------

  private readonly lpRetryAt = new Map<number, number>();

  /** Whether this user may start a position. Managing and closing existing ones never depends on this. */
  lpAllowed(tgId: number): boolean {
    if (this.db.personOf(tgId) !== tgId) return false; // an extra wallet: only for dip funds
    return this.cfg.LP_ENABLED === 'on' || (this.cfg.LP_ENABLED === 'admin' && tgId === this.cfg.ADMIN_TELEGRAM_ID);
  }

  private async lpSettings(opts: Partial<Pick<LpSettings, 'now' | 'resumed' | 'leaveDollars'>>): Promise<LpSettings> {
    return {
      now: opts.now ?? Date.now(),
      resumed: opts.resumed ?? true,
      leaveDollars: opts.leaveDollars ?? false,
      rangePercent: this.cfg.LP_RANGE_PERCENT,
      feePpm: this.cfg.feeAddress ? BigInt(Math.round(this.cfg.LP_FEE_PERCENT * 10_000)) : 0n,
      ethUsd: await this.recentEthUsd(),
    };
  }

  private toWei(usd: number, ethUsd: number): bigint {
    return BigInt(Math.floor((usd / ethUsd) * 1e9)) * 1_000_000_000n;
  }

  /** ETH all users have in positions, optionally without one user's. */
  private lpTotalWei(): bigint {
    return this.db.currentLps().reduce((sum, p) => sum + p.depositWei, 0n);
  }

  async lpOffer(u: UserRow): Promise<LpOffer> {
    const [p, prices] = await Promise.all([this.portfolio(u), this.prices()]);
    if (!prices) throw new Error("ETH's price can't be read right now. Try again in a few minutes.");
    // What is kept for gas and what belongs to the user's dip funds is not free for a position.
    const reserved = this.reservedWei(u.tgId);
    const freeWei = p.eth > reserved ? p.eth - reserved : 0n;
    const cap = this.toWei(this.cfg.LP_TOTAL_USD, prices.eth);
    const total = this.lpTotalWei();
    const room = cap > total ? cap - total : 0n;
    const minWei = this.toWei(this.cfg.LP_MIN_USD, prices.eth);
    const maxWei = [this.toWei(this.cfg.LP_MAX_USD, prices.eth), room, freeWei + p.tydroWeth].reduce((a, b) => (a < b ? a : b));
    return { minWei, maxWei, freeWei, ethUsd: prices.eth, full: room < minWei };
  }

  /** The user's position with its current value, or null if they have none. */
  async lpStatus(u: UserRow): Promise<LpStatus | null> {
    const row = this.db.currentLp(u.tgId);
    return row ? readStatus(this.ctxFor(u), row) : null;
  }

  /** Runs `advance` and records the transactions, also when it stops partway. Call only inside the user's lock. */
  private async advanceLp(u: UserRow, id: number, opts: Parameters<FarmService['lpSettings']>[0] = {}): Promise<LpResult> {
    const results: TxResult[] = [];
    try {
      const note = await advance(this.ctxFor(u), this.db, id, await this.lpSettings(opts), results);
      return { results, note };
    } catch (err) {
      if (!(err instanceof LpWaitError)) this.db.logError(u.tgId, 'yield farming', errorText(err));
      throw err;
    } finally {
      this.db.logResults(u.tgId, results);
    }
  }

  openLp(u: UserRow, amount: bigint): Promise<LpResult> {
    return this.locked(u.tgId, async () => {
      if (!this.lpAllowed(u.tgId)) throw new Error('New deposits are closed right now.');
      if (this.db.currentLp(u.tgId)) throw new Error('You already have a position. Close it first to change the amount.');
      const ctx = this.ctxFor(u);
      const [offer, pool, base] = await Promise.all([this.lpOffer(u), readPool(ctx), walletFunds(ctx)]);
      // The price moves between choosing an amount and confirming it, so allow a little either way.
      if (amount < (offer.minWei * 97n) / 100n || amount > (offer.maxWei * 103n) / 100n) throw new Error('This amount is no longer possible. Please start again.');
      const fromWallet = amount < offer.freeWei ? amount : offer.freeWei;
      const fromTydro = amount - fromWallet;
      const results: TxResult[] = [];
      if (this.cfg.DRY_RUN) {
        await fund(ctx, amount, fromTydro, results);
        this.db.logResults(u.tgId, results);
        return { results, note: 'Test mode: only the first step can be simulated. No position was opened.' };
      }
      // No waiting between the last limit check and this line, so two users can't both take the last room.
      if (this.lpTotalWei() + amount > (this.toWei(this.cfg.LP_TOTAL_USD, offer.ethUsd) * 103n) / 100n) throw new Error('The limit for all users together was just reached.');
      const id = this.db.createLp({ tgId: u.tgId, depositWei: amount, entryPrice: usdPerEth(pool), baseWeth: base.weth, baseUsdt0: base.usdt0 });
      try {
        await fund(ctx, amount, fromTydro, results);
      } catch (err) {
        this.db.logError(u.tgId, 'yield farming', errorText(err));
        // Even the first transaction may have landed with only its answer lost. So the record stays, and the next
        // check looks in the wallet: it carries on with what is there, or cancels if nothing had happened.
        throw err;
      } finally {
        this.db.logResults(u.tgId, results);
      }
      const rest = await this.advanceLp(u, id, { resumed: false });
      return { results: [...results, ...rest.results], note: rest.note };
    });
  }

  /** If swapping the dollars fails, the first try stops there and is repeated; after that they are handed over as USDT0. */
  private async closeLocked(u: UserRow, row: LpRow, leaveDollars = row.step === 'closing'): Promise<LpResult> {
    if (row.step === 'open') {
      const base = await walletFunds(this.ctxFor(u));
      this.db.updateLp(row.id, { step: 'closing', baseWeth: base.weth, baseUsdt0: base.usdt0 });
    } else {
      this.db.updateLp(row.id, { step: 'closing' }); // keeps the baseline: the money may be in the wallet already
    }
    return this.advanceLp(u, row.id, { resumed: row.step !== 'open', leaveDollars });
  }

  /** Takes the position out and turns it back into ETH in the user's wallet. */
  closeLp(u: UserRow): Promise<LpResult> {
    return this.locked(u.tgId, async () => {
      const row = this.db.currentLp(u.tgId);
      if (!row) throw new Error("You don't have a position.");
      if (this.cfg.DRY_RUN) throw new Error('Test mode: positions are not touched.');
      // The bet first: without its position it would be a plain bet against ETH. If Nado can't be reached, the
      // position is closed all the same, and the bot keeps trying to end the bet.
      const hedge = await this.endHedgeLocked(u).then(
        (h) => (!h ? null : h.note?.kind === 'requested'
          ? 'Price protection is ending too. Its cushion comes back from Nado within about half an hour and is turned into ETH.'
          : 'Price protection was ended too.'),
        (err) => `Price protection could not be ended yet (${errorText(err)}). The bot keeps trying every few minutes.`,
      );
      const res = await this.closeLocked(u, row);
      return { note: [res.note, hedge].filter(Boolean).join(' ') || null, results: [...res.results, ...(await this.settleFees(u.tgId))] };
    });
  }

  /**
   * Looks at every position: finishes interrupted ones, and moves those whose range the price left a while ago.
   * One RPC request for all of them when nothing needs doing.
   */
  async checkLps(now = Date.now()): Promise<LpEvent[]> {
    if (this.cfg.DRY_RUN) return [];
    const rows = this.db.currentLps().filter((r) => !this.busy.has(r.tgId));
    if (!rows.length) return [];
    const open = rows.filter((r) => r.step === 'open' && r.tokenId !== null);
    const { price, holders, block } = await readHolders({ pub: this.pub }, open.map((r) => r.tokenId!));

    const events: LpEvent[] = [];
    for (const row of rows) {
      const u = this.db.getUser(row.tgId);
      if (!u || this.busy.has(row.tgId)) continue;
      const i = open.indexOf(row);
      if (i >= 0) {
        // The user pressed Close while we were reading or working on someone else's position.
        if (this.db.getLp(row.id)?.step !== 'open') continue;
        // The RPC answered from before this wallet's last transaction: look next time.
        if (block < (this.lastTxBlock.get(row.tgId) ?? 0n)) continue;
        if (holders[i]?.toLowerCase() !== u.address.toLowerCase()) {
          if (holders[i] === null) {
            try {
              confirmMissing(this.db, row, now);
            } catch (err) {
              if (err instanceof LpWaitError) continue;
              throw err;
            }
          }
          this.db.updateLp(row.id, { closedAt: now });
          events.push({ user: u, kind: 'gone', results: [], note: null });
          continue;
        }
        if (row.missingSince !== null) this.db.updateLp(row.id, { missingSince: null });
        const inRange = price.tick >= row.tickLower! && price.tick < row.tickUpper!;
        if (inRange) {
          if (row.outSince !== null) this.db.updateLp(row.id, { outSince: null });
          this.lpRetryAt.delete(row.id);
          continue;
        }
        if (row.outSince === null) this.db.updateLp(row.id, { outSince: now });
        if (now - (row.outSince ?? now) < LP_OUT_BEFORE_MOVE_MS) continue;
        // A cushion on its way to or from Nado passes through this wallet as USDT0: it must not end up in the new range.
        const hedge = this.db.currentHedge(row.tgId);
        if (hedge && (hedge.step === 'funding' || hedge.step === 'withdrawing')) continue;
      }
      if ((this.lpRetryAt.get(row.id) ?? 0) > now) continue;
      events.push(...(await this.workOn(u, row, now)));
    }
    return events;
  }

  private async workOn(u: UserRow, row: LpRow, now: number): Promise<LpEvent[]> {
    const kind = row.step === 'opening' ? 'opened' : row.step === 'closing' ? 'closed' : 'moved';
    try {
      const res = await this.locked(u.tgId, async () => {
        if (this.db.getLp(row.id)?.step !== row.step) return null;
        if (row.step === 'open') {
          const base = await walletFunds(this.ctxFor(u));
          this.db.updateLp(row.id, { step: 'moving', baseWeth: base.weth, baseUsdt0: base.usdt0 });
        }
        const done = await this.advanceLp(u, row.id, { now, resumed: row.step !== 'open', leaveDollars: this.lpRetryAt.has(row.id) });
        return { ...done, results: [...done.results, ...(await this.settleFees(u.tgId))] };
      });
      this.lpRetryAt.delete(row.id);
      if (!res) return [];
      const after = this.db.getLp(row.id)!;
      if (kind === 'moved' && after.closedAt === null && after.moves === row.moves) return []; // the price came back, so it stayed
      const cancelled = kind !== 'closed' && after.closedAt !== null;
      return [{ user: u, kind: cancelled ? 'cancelled' : kind, ...res }];
    } catch (err) {
      if (err instanceof LpGoneError) return [{ user: u, kind: 'gone', results: [], note: null }];
      if (err instanceof LpWaitError) return []; // looked at again at the next check
      console.error(`[lp] user ${u.tgId}:`, err);
      const first = !this.lpRetryAt.has(row.id);
      this.lpRetryAt.set(row.id, now + LP_RETRY_MS);
      return first ? [{ user: u, kind: 'failed', results: [], note: errorText(err) }] : [];
    }
  }

  // ---------------- Price protection (a bet on Nado against ETH's fall) ----------------

  private nado: NadoApi = new HttpNado();
  private readonly hedgeRetryAt = new Map<number, number>();

  /** Tests put a stand-in in Nado's place. */
  useNado(nado: NadoApi): void {
    this.nado = nado;
  }

  /** Whether this user may switch protection on. Looking after and switching off never depends on this. */
  hedgeAllowed(tgId: number): boolean {
    return this.cfg.HEDGE_ENABLED === 'on' || (this.cfg.HEDGE_ENABLED === 'admin' && tgId === this.cfg.ADMIN_TELEGRAM_ID);
  }

  private hedgeRules(): HedgeRules {
    return {
      lowMargin: this.cfg.HEDGE_LOW_MARGIN_PERCENT / 100,
      restoreMargin: this.cfg.HEDGE_RESTORE_MARGIN_PERCENT / 100,
      slippageBps: this.cfg.HEDGE_SLIPPAGE_BPS,
    };
  }

  async hedgeOffer(u: UserRow): Promise<HedgeOffer> {
    const lp = this.db.currentLp(u.tgId);
    const prices = await this.prices();
    if (!prices) throw new Error("ETH's price can't be read right now. Try again in a few minutes.");
    const none: HedgeOffer = { blocked: 'position', marginWei: 0n, freeWei: 0n, betEth: 0, minBetEth: 0, ethUsd: prices.eth };
    if (!lp || lp.step !== 'open' || lp.tokenId === null) return none;
    const ctx = this.ctxFor(u);
    const [status, inside, account, p] = await Promise.all([readStatus(ctx, lp), ethInPosition(ctx, lp), this.nado.account(u.address), this.portfolio(u)]);
    const reserved = this.reservedWei(u.tgId);
    const freeWei = p.eth > reserved ? p.eth - reserved : 0n;
    const marginWei = (status.valueWei * BigInt(Math.round(this.cfg.HEDGE_MARGIN_PERCENT * 100))) / 10_000n;
    const minBetEth = minProtectedEth(account);
    return {
      blocked: inside.eth < minBetEth ? 'small' : freeWei < marginWei ? 'eth' : null,
      marginWei, freeWei, betEth: inside.eth, minBetEth, ethUsd: prices.eth,
    };
  }

  /** The user's protection as Nado shows it right now, or null if they have none. */
  async hedgeStatus(u: UserRow): Promise<HedgeStatus | null> {
    const row = this.db.currentHedge(u.tgId);
    return row ? readHedge(this.nado, u.address, row) : null;
  }

  /** Runs one step of a protection and records its transactions, also when it stops partway. Call only inside the user's lock. */
  private async advanceHedgeLocked(u: UserRow, id: number, opts: { now?: number; resumed?: boolean } = {}): Promise<HedgeResult> {
    const results: TxResult[] = [];
    try {
      const note = await advanceHedge(this.ctxFor(u), this.db, this.nado, id, {
        rules: this.hedgeRules(), now: opts.now ?? Date.now(), resumed: opts.resumed ?? true, ethUsd: await this.recentEthUsd(), lp: this.db.currentLp(u.tgId),
      }, results);
      return { results, note };
    } catch (err) {
      if (!(err instanceof HedgeWaitError) && !(err instanceof LpWaitError)) this.db.logError(u.tgId, 'price protection', errorText(err));
      throw err;
    } finally {
      this.db.logResults(u.tgId, results);
    }
  }

  /** The step of the user's protection that isn't closed, by the bot's own records (Nado is not asked). Null: none. */
  hedgeStep(tgId: number): HedgeRow['step'] | null {
    return this.db.currentHedge(tgId)?.step ?? null;
  }

  /** Sets the cushion aside, takes it to Nado and places the bet. */
  hedgeOn(u: UserRow, now = Date.now()): Promise<HedgeResult> {
    return this.locked(u.tgId, async () => {
      if (!this.hedgeAllowed(u.tgId)) throw new Error("Price protection can't be switched on right now.");
      if (this.cfg.DRY_RUN) throw new Error('Test mode: price protection is not touched.');
      if (this.db.currentHedge(u.tgId)) throw new Error('Price protection is already on, or still being switched off.');
      const offer = await this.hedgeOffer(u);
      if (offer.blocked) throw new Error('This is no longer possible. Please start again.');
      const [base, account] = await Promise.all([walletFunds(this.ctxFor(u)), this.nado.account(u.address)]);
      // A bet left over from before is not something to start on top of.
      if (Math.abs(account.shortEth) >= account.sizeStep / 2) throw new Error('There is still a bet on Nado from before. Try again in a few minutes.');
      await assertNadoTakesOrders(this.ctxFor(u), this.nado, account);
      // What the compartment on Nado is worth already (left from before) is not this protection's.
      const nadoBaseUsdt0 = BigInt(Math.round((account.exists ? account.equityUsd : 0) * 1e6));
      const id = this.db.createHedge({ tgId: u.tgId, marginWei: offer.marginWei, baseWeth: base.weth, baseUsdt0: base.usdt0, nadoBaseUsdt0 });
      return this.advanceHedgeLocked(u, id, { resumed: false, now });
    }, true);
  }

  /** Ends the bet and asks Nado for the cushion back. Inside the user's lock. Null if there is nothing to end. */
  private async endHedgeLocked(u: UserRow, now = Date.now()): Promise<HedgeResult | null> {
    const row = this.db.currentHedge(u.tgId);
    if (!row || row.step === 'withdrawing') return null;
    await beginClose(this.ctxFor(u), this.db, row);
    return this.advanceHedgeLocked(u, row.id, { now });
  }

  hedgeOff(u: UserRow, now = Date.now()): Promise<HedgeResult> {
    return this.locked(u.tgId, async () => {
      if (this.cfg.DRY_RUN) throw new Error('Test mode: price protection is not touched.');
      const row = this.db.currentHedge(u.tgId);
      if (!row) throw new Error('Price protection is not on.');
      if (row.step === 'withdrawing') throw new Error('It is already being switched off. The cushion is on its way back from Nado.');
      return (await this.endHedgeLocked(u, now))!;
    }, true);
  }

  /**
   * Looks at every protection: makes the bet follow its position, finishes interrupted starts and ends, and takes
   * in a cushion that has come back. The user's wallet is only locked when there is something to do.
   */
  async checkHedges(now = Date.now()): Promise<HedgeEvent[]> {
    if (this.cfg.DRY_RUN) return [];
    const events: HedgeEvent[] = [];
    for (const row of this.db.currentHedges()) {
      const u = this.db.getUser(row.tgId);
      if (!u || this.busy.has(row.tgId) || (this.hedgeRetryAt.get(row.id) ?? 0) > now) continue;
      try {
        if (row.step === 'open' && !(await this.hedgeNeedsWork(u, row))) {
          this.hedgeRetryAt.delete(row.id);
          continue;
        }
        if (this.busy.has(row.tgId)) continue; // a round or a button took the wallet meanwhile: next check
        const res = await this.locked(u.tgId, () => this.advanceHedgeLocked(u, row.id, { now }), true);
        this.hedgeRetryAt.delete(row.id);
        const n = res.note;
        if (n && n.kind !== 'adjusted' && n.kind !== 'requested') events.push({ user: u, kind: n.kind, usd: n.usd, note: n.note, ended: n.ended, results: res.results });
      } catch (err) {
        if (err instanceof HedgeWaitError || err instanceof LpWaitError || err instanceof BusyError) continue; // looked at again at the next check
        console.error(`[hedge] user ${u.tgId}:`, err);
        const first = !this.hedgeRetryAt.has(row.id);
        this.hedgeRetryAt.set(row.id, now + HEDGE_RETRY_MS);
        if (first) events.push({ user: u, kind: 'failed', note: errorText(err), results: [] });
      }
    }
    return events;
  }

  /** Whether an open protection's bet should change. Reads only. */
  private async hedgeNeedsWork(u: UserRow, row: HedgeRow): Promise<boolean> {
    const lp = this.db.currentLp(u.tgId);
    if (!lp) return true; // the position is gone: the protection ends
    if (lp.step !== 'open' || lp.tokenId === null) return false;
    const [inside, a] = await Promise.all([ethInPosition({ pub: this.pub }, lp), this.nado.account(u.address)]);
    return plan({ targetEth: inside.eth, shortEth: a.shortEth, equityUsd: a.equityUsd, price: a.price, minOrderUsd: a.minOrderUsd, sizeStep: a.sizeStep }, this.hedgeRules()) !== null;
  }

  // ---------------- INKCOME's hook ----------------

  /** Whether this user's ETH/USDT0 swaps may go through INKCOME's hook, and whether they see its screen. */
  hookAllowed(tgId: number): boolean {
    return this.cfg.HOOK_ENABLED === 'on' || (this.cfg.HOOK_ENABLED === 'admin' && tgId === this.cfg.ADMIN_TELEGRAM_ID);
  }

  /** What the hook has paid to the dip fund so far, or null while the contract is not on Ink. */
  hookStatus(): Promise<HookState | null> {
    return readHook(this.pub);
  }

  // ---------------- Dip tool ----------------

  /** Whether this user sees INKCOME's dip fund and may open funds of their own. The fund itself works whenever DIP_ENABLED is not off. */
  dipAllowed(tgId: number): boolean {
    return this.cfg.DIP_ENABLED === 'on' || (this.cfg.DIP_ENABLED === 'admin' && this.db.personOf(tgId) === this.cfg.ADMIN_TELEGRAM_ID);
  }

  /** The number of the next extra wallet this person can add for dip funds, or null when they can't add one. */
  nextWalletNo(personTg: number): number | null {
    const may = this.cfg.DIP_WALLETS === 'on' || (this.cfg.DIP_WALLETS === 'admin' && personTg === this.cfg.ADMIN_TELEGRAM_ID);
    const have = this.db.walletsOf(personTg).length;
    return may && this.dipAllowed(personTg) && have > 0 && have < this.cfg.DIP_MAX_WALLETS ? have + 1 : null;
  }

  /** All ETH in each of these wallets. */
  async ethIn(wallets: UserRow[]): Promise<bigint[]> {
    return (await readBalances(this.pub, wallets.map((w) => w.address))).map((b) => b.eth);
  }

  /** The fund's rules, straight from the settings. */
  dipRules(): DipRules {
    const c = this.cfg;
    return {
      dipPercent: c.DIP_PERCENT, averageDays: c.DIP_AVERAGE_DAYS, buyPercent: c.DIP_BUY_PERCENT, maxBuyWei: c.dipMaxBuyWei, minBuyWei: c.dipMinBuyWei,
      sellAtPercent: c.DIP_SELL_AT_PERCENT, tradeEveryMs: c.DIP_TRADE_EVERY_MINUTES * 60_000,
      crashStopPercent: c.DIP_CRASH_STOP_PERCENT,
    };
  }

  private dipWallet?: Promise<{ walletId: string; address: Address }>;
  /** The fund's own wallet, made by Privy on first use. Tests put a throwaway key in its place. */
  async dipFundWallet(): Promise<Pick<FarmCtx, 'wallet' | 'address'>> {
    this.dipWallet ??= getOrCreateDipFund(this.cfg);
    const w = await this.dipWallet.catch((err) => {
      this.dipWallet = undefined; // try again next time
      throw err;
    });
    return { wallet: privyWalletClient(this.cfg, w.walletId, w.address), address: w.address };
  }

  private toldAboutHookFund = false;
  /** INKCOME's hook pays one wallet for good. Said once in the log if that is not this bot's fund (as in a test bot). */
  private dipCheckHookPaysUs(address: Address): void {
    if (this.toldAboutHookFund || this.cfg.HOOK_ENABLED === 'off' || address.toLowerCase() === INKCOME_HOOK.FUND.toLowerCase()) return;
    this.toldAboutHookFund = true;
    console.warn(`[hook] INKCOME's hook pays its fee to ${INKCOME_HOOK.FUND}, but this bot's dip fund is ${address}: the hook's fees don't reach this fund`);
  }

  /** The fund's wallet with everything needed to trade from it. The bot has no command that takes anything out of it. */
  async dipFundCtx(): Promise<FarmCtx> {
    const coin = COINS.inkcome;
    return {
      ...(await this.dipFundWallet()), pub: this.pub, dryRun: this.cfg.DRY_RUN, gasReserveWei: this.cfg.gasReserveWei, slippageBps: this.cfg.SWAP_SLIPPAGE_BPS,
      // Written down, so that after a restart an RPC server that is behind this block is still not believed.
      onMined: (block) => {
        if (block > this.db.dipState(DIP_FUND, coin.key).lastTxBlock) this.db.setDipState(DIP_FUND, coin.key, { lastTxBlock: block });
      },
      lastBlock: () => this.db.dipState(DIP_FUND, coin.key).lastTxBlock,
    };
  }

  /** INKCOME's own fund as the trading code sees it. */
  private dipOwnBook(): DipBook {
    return { owner: DIP_FUND, coin: COINS.inkcome, rules: this.dipRules() };
  }

  /** A user's fund as the trading code sees it: the settings' numbers, changed by its style and by what its owner set. */
  private dipBookOf(f: DipFundRow): DipBook {
    return { owner: dipOwner(f.id), coin: coinOfFund(f), rules: fundRules(this.dipRules(), f.preset, f.options), fundId: f.id };
  }

  /**
   * A user's wallet for their fund's trades. The fund's own ETH is not a reserve here: the fund is what spends it.
   * The block of its last transaction is written down, as for INKCOME's fund.
   */
  private dipUserCtx(u: UserRow, book: DipBook): FarmCtx {
    const base = this.ctxFor(u);
    return {
      ...base, gasReserveWei: this.cfg.gasReserveWei, dipSetAsideWei: undefined, hookRoute: false,
      onMined: (block) => {
        base.onMined?.(block);
        if (block > this.db.dipState(book.owner, book.coin.key).lastTxBlock) this.db.setDipState(book.owner, book.coin.key, { lastTxBlock: block });
      },
      lastBlock: () => {
        const [a, b] = [base.lastBlock?.() ?? 0n, this.db.dipState(book.owner, book.coin.key).lastTxBlock];
        return a > b ? a : b;
      },
    };
  }

  /** What the bot remembers about one fund between two looks. A restart forgets it, which only makes it try sooner. */
  private dipMemory = new Map<string, DipMemory>();
  private dipMem(owner: string): DipMemory {
    let m = this.dipMemory.get(owner);
    if (!m) this.dipMemory.set(owner, (m = { retryAt: 0, failures: { count: 0, lastAt: 0 }, leaveAlone: new Map(), dryAt: 0 }));
    return m;
  }

  /** And about one coin's price memory. */
  private dipCoins = new Map<string, DipCoinMemory>();
  private dipCoinMem(key: string): DipCoinMemory {
    let m = this.dipCoins.get(key);
    if (!m) this.dipCoins.set(key, (m = { days: 0, fillPasses: 0, fillAt: 0, filling: false, noPriceSince: 0, noPriceToldAt: 0 }));
    return m;
  }

  /**
   * The records are for one wallet. If Privy ever gave the bot another one under the fund's name, trading on by those
   * records would write off every purchase: stop instead.
   */
  private dipCheckWallet(book: DipBook, address: Address): void {
    const known = this.db.dipState(book.owner, book.coin.key).wallet;
    if (known === null) this.db.setDipState(book.owner, book.coin.key, { wallet: address });
    else if (known.toLowerCase() !== address.toLowerCase()) throw new Error(`The dip fund's wallet is ${address}, but its records are for ${known}. The fund does nothing until that is cleared up.`);
  }

  /** Reads everything the rule needs. `price` is the price just read, or null when the pool gives none. */
  private async dipView(book: DipBook, ctx: FarmCtx, price: number | null, now: number) {
    const { coin, rules } = book;
    // One request, so the ETH, the coins and the block they were read at belong together.
    const [block, ethWei, coinsHeld] = (await this.pub.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: false,
      contracts: [
        { address: MULTICALL3, abi: multicall3Abi, functionName: 'getBlockNumber' },
        { address: MULTICALL3, abi: multicall3Abi, functionName: 'getEthBalance', args: [ctx.address] },
        { address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [ctx.address] },
      ],
    })) as [bigint, bigint, bigint];
    let cashWei = ethWei > ctx.gasReserveWei ? ethWei - ctx.gasReserveWei : 0n;
    const fund = book.fundId === undefined ? null : this.db.getDipFund(book.fundId);
    if (fund) {
      // A user's fund spends what its records say, and never ETH that isn't in the wallet or that belongs to the
      // user's other funds or to fees still to be paid.
      const others = this.db.dipReservedWei(fund.tgId) - fund.cashWei;
      const free = cashWei > others ? cashWei - others : 0n;
      cashWei = fund.cashWei < free ? fund.cashWei : free;
    }
    const lots = this.db.openDipLots(book.owner, coin.key);
    const market = price === null ? null : readMarket(this.db.pricesSince(coin.key, now - rules.averageDays * 86_400_000), price, rules.averageDays, now);
    const fall = this.dipFall(book, lots, market);
    const decision = market ? decide(rules, market, cashWei, lots, this.db.lastDipTradeAt(book.owner, coin.key), now, fall) : null;
    return { rules, block, ethWei, cashWei, gasReserveWei: ctx.gasReserveWei, coinsHeld, lots, market, decision, fall };
  }

  /** Whether the price is back at its average, by the price just read and the steady one alike: then a fall is over. */
  private dipRecovered(market: DipMarket | null): boolean {
    return market !== null && market.average !== null && market.average > 0 && Math.min(market.price, market.steady) >= market.average;
  }

  /** What the fund did in the fall it is in. Coins that were only found in the wallet took none of its ETH. */
  private dipFall(book: DipBook, lots: DipLot[], market: DipMarket | null): DipFall {
    if (this.dipRecovered(market)) return NO_FALL;
    const { since, stoppedAt } = this.db.dipFallMarks(book.owner, book.coin.key);
    return { spentWei: lots.filter((l) => l.buyTx !== null && l.boughtAt > since).reduce((a, l) => a + l.costWei, 0n), stoppedOut: stoppedAt > since };
  }

  /** Writes down that a fall is over. Only when something happened in it, so that a quiet fund writes nothing. */
  private dipNoteRecovery(book: DipBook, view: { lots: DipLot[]; market: DipMarket | null }, now: number): void {
    if (this.cfg.DRY_RUN || !this.dipRecovered(view.market)) return;
    const { since, stoppedAt, toldAt } = this.db.dipFallMarks(book.owner, book.coin.key);
    if (stoppedAt > since || toldAt > since || view.lots.some((l) => l.boughtAt > since)) this.db.setDipFallMarks(book.owner, book.coin.key, { since: now });
  }

  /** The message that the crash stop holds a fund back, once per fall. */
  private dipCrashStopEvent(book: DipBook, view: { decision: DipDecision | null; fall: DipFall }, now: number): DipEvent | null {
    if (this.cfg.DRY_RUN || view.decision?.kind !== 'wait' || view.decision.why !== 'crash-stop') return null;
    const { since, toldAt } = this.db.dipFallMarks(book.owner, book.coin.key);
    if (toldAt > since) return null;
    this.db.setDipFallMarks(book.owner, book.coin.key, { toldAt: now });
    const fund = book.fundId === undefined ? undefined : (this.db.getDipFund(book.fundId) ?? undefined);
    return { kind: 'crash-stop', coin: book.coin, spentWei: view.fall.spentWei, percent: book.rules.crashStopPercent!, ...(fund && { fund }) };
  }

  /**
   * The first look after a start fills in the hours the bot has no price for, from the chain's own history, so the
   * average is there at once. A second pass ten minutes later makes sure. Hours the RPC gave no answer for are asked
   * again an hour later, for as long as it takes. Never throws: without it the fund just waits until it has noted
   * enough itself.
   */
  private async dipFillPrices(coin: Coin, now: number, days: number): Promise<void> {
    const m = this.dipCoinMem(coin.key);
    // A fund with a longer average than the coin's other funds: the history is filled in anew, further back.
    if (days > m.days) Object.assign(m, { days, fillPasses: 0, fillAt: 0 });
    const upTo = m.days;
    if (m.filling || m.fillPasses >= 2 || (m.fillAt > 0 && now - m.fillAt < (m.fillPasses === 1 ? DIP_REFILL_AFTER_MS : DIP_FILL_AGAIN_MS))) return;
    m.filling = true;
    m.fillAt = now;
    try {
      const { added, failed } = await backfillPrices(this.pub, this.db, coin, upTo, now);
      if (added) console.log(`[dip] filled in ${added} hourly ${coin.symbol} prices from the chain's history`);
      if (failed) console.warn(`[dip] the RPC gave no answer for ${failed} hours of ${coin.symbol}'s price history: asked again in an hour`);
      else if (m.days === upTo) m.fillPasses++;
      this.db.prunePrices(now - KEEP_PRICES_MS);
    } catch (err) {
      console.warn(`[dip] the price history of ${coin.symbol} could not be filled in, trying again in an hour: ${errorText(err)}`);
    } finally {
      m.filling = false;
    }
  }

  /**
   * Reads a coin's price and keeps the price memory: the hours the bot wasn't there for, then one note every 5 minutes.
   * Null when the pool gives no price: then there is nothing to note and nothing to decide. `days`: how far back the
   * history has to reach.
   */
  private async dipNotePrice(coin: Coin, now: number, days: number): Promise<number | null> {
    const m = this.dipCoinMem(coin.key);
    const price = await readPrice(this.pub, coin);
    if (price === null) {
      // Said in the log once an hour, so it isn't missed.
      m.noPriceSince ||= now;
      if (now - m.noPriceToldAt >= DIP_RETRY_MS) {
        m.noPriceToldAt = now;
        console.warn(`[dip] the pool gives no price for ${coin.symbol} (since ${new Date(m.noPriceSince).toISOString()}): its funds wait`);
      }
      return null;
    }
    m.noPriceSince = 0;
    await this.dipFillPrices(coin, now, days);
    const notes = this.db.pricesSince(coin.key, now - NOTE_EVERY_MS + 1000);
    if (!notes.length) this.db.savePrice(coin.key, now, price);
    return price;
  }

  private dipLoadingHistory(coin: Coin, days: number): boolean {
    const m = this.dipCoinMem(coin.key);
    return m.filling || days > m.days || (m.fillPasses === 0 && m.fillAt === 0);
  }

  /** The dip fund for its screen. */
  async dipStatus(now = Date.now()): Promise<DipStatus> {
    const book = this.dipOwnBook();
    const ctx = await this.dipFundCtx();
    const view = await this.dipView(book, ctx, await readPrice(this.pub, book.coin), now);
    const retryAt = this.dipMem(book.owner).retryAt;
    return {
      coin: book.coin, wallet: ctx.address, ...view, totals: this.db.dipTotals(book.owner, book.coin.key),
      loadingHistory: this.dipLoadingHistory(book.coin, book.rules.averageDays), retryAt: now < retryAt ? retryAt : 0,
    };
  }

  private dipping = false;
  /** True only while a purchase or sale of INKCOME's fund is being sent: a shutdown waits for that, not for reading price history. */
  private dipTrading = false;
  /**
   * One look at INKCOME's own dip fund: notes the price, and makes at most one purchase or sale if the rule says so.
   * Test mode simulates the trade and sends nothing.
   */
  async checkDip(now = Date.now()): Promise<DipEvent | null> {
    if (this.cfg.DIP_ENABLED === 'off' || this.dipping) return null;
    this.dipping = true;
    try {
      const book = this.dipOwnBook();
      const price = await this.dipNotePrice(book.coin, now, book.rules.averageDays);
      if (price === null) return null;
      const ctx = await this.dipFundCtx();
      this.dipCheckWallet(book, ctx.address);
      this.dipCheckHookPaysUs(ctx.address);
      await this.dipUnwrapWeth(ctx, now);
      return await this.dipLook(book, ctx, price, now);
    } finally {
      this.dipping = false;
    }
  }

  private dipUnwrapRetryAt = 0;
  /**
   * INKCOME's hook pays its fee to the fund's wallet as WETH, and the fund trades with plain ETH. So WETH that has come
   * together there is unwrapped, and from then on it is ETH waiting for a dip like the rest. WETH that anyone else
   * sends to the wallet is treated the same. Never throws: the look goes on without it, and it is tried again later.
   */
  private async dipUnwrapWeth(ctx: FarmCtx, now: number): Promise<void> {
    if (this.cfg.DRY_RUN || now < this.dipUnwrapRetryAt) return;
    // Set before anything is read, and `stopping` looked at after: a shutdown either sees this or is seen here.
    this.dipTrading = true;
    try {
      if (this.stopping) return;
      // A balance that can't be read is no failed unwrap: the next look reads it again.
      const weth = await this.pub.readContract({ address: ADDR.WETH, abi: erc20Abi, functionName: 'balanceOf', args: [ctx.address] }).catch(() => null);
      if (weth === null || weth < DIP_UNWRAP_FROM_WEI) return;
      try {
        const [res] = await unwrapAllWeth(ctx);
        if (res?.hash) console.log(`[dip] fund: turned ${formatUnits(weth, 18)} WETH (INKCOME's hook pays its fees as WETH) into ETH, tx ${res.hash}`);
      } catch (err) {
        this.dipUnwrapRetryAt = now + DIP_UNWRAP_RETRY_MS;
        console.warn(`[dip] fund: its ${formatUnits(weth, 18)} WETH could not be turned into ETH, trying again in an hour: ${errorText(err)}`);
      }
    } finally {
      this.dipTrading = false;
    }
  }

  /** The purchases a look leaves out: those whose sale failed a short while ago. */
  private dipPassedOver(owner: string, now: number): Set<number> {
    const out = new Set<number>();
    for (const [id, until] of this.dipMem(owner).leaveAlone) if (until > now) out.add(id);
    return out;
  }

  /**
   * One look at one fund, INKCOME's or a user's: puts the records right from the wallet, then makes at most one
   * purchase or sale. For a user's fund this runs inside the user's lock.
   */
  private async dipLook(book: DipBook, ctx: FarmCtx, price: number, now: number): Promise<DipEvent | null> {
    const { owner, coin, rules, fundId } = book;
    const mem = this.dipMem(owner);
    if (this.stopping) return null;
    if (fundId !== undefined && this.db.getDipFund(fundId)?.closedAt !== null) return null; // closed a moment ago
    let view = await this.dipView(book, ctx, price, now);
    // The RPC answered from before the fund's last transaction: what it says about the wallet is out of date.
    if (view.block < (ctx.lastBlock?.() ?? 0n)) return null;
    if (!this.cfg.DRY_RUN && view.market && this.dipFollowWallet(book, view, now)) view = await this.dipView(book, ctx, price, now);
    this.dipNoteRecovery(book, view, now);
    const held = this.dipCrashStopEvent(book, view, now);
    if (held) return held;

    if (now < mem.retryAt) return null;
    if (this.cfg.DRY_RUN && now - mem.dryAt < rules.tradeEveryMs) return null; // the same simulation would repeat at every look

    const out: TxResult[] = [];
    // Left out of this look: a purchase whose sale would bring no more than it cost, and one whose sale just failed.
    const passedOver = this.dipPassedOver(owner, now);
    const lastTradeAt = this.db.lastDipTradeAt(owner, coin.key);
    const next = () => decide(rules, view.market!, view.cashWei, view.lots.filter((l) => !passedOver.has(l.id)), lastTradeAt, now, view.fall);
    // Our fee, for users' funds only: a share of the ETH of each purchase and sale.
    const feePpm = fundId === undefined ? 0n : this.cfg.dipFeePpm;
    const feeOf = (wei: bigint) => (wei * feePpm) / 1_000_000n;
    /** Says whose fund an event is about. */
    const about = <E extends DipEvent>(e: E): E => (fundId === undefined ? e : { ...e, fund: this.db.getDipFund(fundId) ?? undefined });
    let d = next();
    if (fundId === undefined) this.dipTrading = true;
    try {
      // A shutdown that began while this look was reading waits from here on, or is seen here.
      if (this.stopping) return null;
      for (;;) {
        if (d.kind === 'wait') return null;
        if (d.kind === 'buy') {
          // A user's fund pays our fee out of the purchase: the swap is for the rest, and the purchase cost what was taken.
          const [wei, fee] = [d.wei, feeOf(d.wei)];
          // From here on a swap may have gone through, whatever the bot gets to see of it: the pause counts from now.
          // A user's fund also notes what it is about to spend, so that coins it never saw arrive are booked as this purchase.
          const onSend = () => this.db.setDipState(owner, coin.key, { lastAttemptAt: now, ...(fundId === undefined ? {} : { pendingBuyWei: wei }) });
          let bought: Awaited<ReturnType<typeof buyCoin>>;
          try {
            bought = await buyCoin(ctx, coin, wei - fee, out, onSend);
          } catch (err) {
            // A swap that the chain refused spent nothing: there is no purchase to look out for.
            if (fundId !== undefined && /reverted on-chain/.test(errorText(err))) this.db.setDipState(owner, coin.key, { pendingBuyWei: 0n });
            throw err;
          }
          if (!bought) return this.dipSimulated(mem, now, `a purchase of ${coin.symbol} for ${wei} wei`);
          const paidPrice = fee > 0n ? Number(wei) / 1e18 / (Number(bought.coins) / 10 ** coin.decimals) : bought.price;
          this.db.addDipLot({ owner, coin: coin.key, coins: bought.coins, costWei: wei, buyPrice: paidPrice, boughtAt: now, buyTx: bought.result.hash! });
          if (fundId !== undefined) {
            this.db.addDipCash(fundId, -wei);
            this.db.addDipFeeOwed(fundId, fee);
            this.db.setDipState(owner, coin.key, { pendingBuyWei: 0n });
          }
          this.dipTraded(mem);
          console.log(`[dip] ${owner}: bought ${formatUnits(bought.coins, coin.decimals)} ${coin.symbol} for ${formatUnits(wei, 18)} ETH, tx ${bought.result.hash}`);
          return about({ kind: 'bought', coin, coins: bought.coins, wei, underPercent: (1 - price / view.market!.average!) * 100, result: bought.result });
        }
        const lot = d.lot;
        // A sale is no purchase: whatever purchase was still being looked out for is not expected any more.
        const stop = d.stop === true;
        const onSend = () => this.db.setDipState(owner, coin.key, { lastAttemptAt: now, pendingBuyWei: 0n });
        // Noted before the sale is tried: from here on nothing is bought in this fall, also when the sale fails at first.
        if (stop && !this.cfg.DRY_RUN) this.db.setDipFallMarks(owner, coin.key, { stoppedAt: now });
        // A user's sale must bring more than the purchase cost after our fee, not before it. Only the stop-loss, which
        // the owner has to switch on, sells for less: at the price of the moment, within the slippage setting.
        const floorWei = stop ? 0n : feePpm > 0n ? (lot.costWei * 1_000_000n) / (1_000_000n - feePpm) + 1n : lot.costWei;
        const sold = await sellLot(ctx, coin, lot, out, onSend, floorWei);
        if (sold === 'not-worth-it') {
          // The stop-loss takes any price, so here the pool pays nothing at all: no moment to buy either.
          if (stop) return null;
          passedOver.add(lot.id);
          d = next();
          continue;
        }
        if (!sold) return this.dipSimulated(mem, now, `a sale of ${coin.symbol}`);
        this.db.closeDipLot(lot.id, sold.receivedWei, now, sold.result.hash!);
        let freedWei = 0n;
        if (fundId !== undefined) {
          const net = sold.receivedWei - feeOf(sold.receivedWei);
          // The owner may want the profit out of the fund: then only what the purchase cost waits for the next dip.
          const profit = net - lot.costWei;
          if (profit > 0n && this.db.getDipFund(fundId)?.options.profits === 'free') freedWei = profit;
          this.db.addDipCash(fundId, net - freedWei);
          this.db.addDipFeeOwed(fundId, feeOf(sold.receivedWei));
          if (freedWei > 0n) this.db.updateDipFund(fundId, { takenOutWei: this.db.getDipFund(fundId)!.takenOutWei + freedWei });
        }
        this.dipTraded(mem);
        console.log(`[dip] ${owner}: sold ${formatUnits(sold.coins, coin.decimals)} ${coin.symbol} for ${formatUnits(sold.receivedWei, 18)} ETH (bought for ${formatUnits(lot.costWei, 18)}), tx ${sold.result.hash}`);
        return about({ kind: 'sold', coin, coins: sold.coins, costWei: lot.costWei, receivedWei: sold.receivedWei, result: sold.result, ...(stop && { stop }), ...(freedWei > 0n && { freedWei }) });
      }
    } catch (err) {
      // The fund's ETH and coins stay in its wallet whatever happened. If the trade did go through after all, the
      // records are corrected at the next look, from what the wallet holds. One or two failures are usually the
      // network: tried again in 5 minutes and not reported. From the third in a row: reported once, then hourly.
      const what = d.kind === 'sell' ? 'sell' : 'buy';
      console.error(`[dip] ${owner}: ${what} failed: ${errorText(err)}`);
      // A stop-loss that failed is tried again every 5 minutes, for as long as it takes: an hour is long in a crash.
      if (d.kind === 'sell' && !d.stop) mem.leaveAlone.set(d.lot.id, now + DIP_RETRY_MS);
      if (now - mem.failures.lastAt > DIP_FAILURE_STREAK_MS) mem.failures.count = 0;
      mem.failures = { count: mem.failures.count + 1, lastAt: now };
      const stopSale = d.kind === 'sell' && d.stop === true;
      mem.retryAt = now + (stopSale || mem.failures.count < DIP_TELL_AT_FAILURES ? DIP_RETRY_SOON_MS : DIP_RETRY_MS);
      return mem.failures.count === DIP_TELL_AT_FAILURES ? about({ kind: 'failed', coin, what, error: errorText(err), ...(stopSale && { stop: true as const }) }) : null;
    } finally {
      this.dipTrading = false;
      if (fundId !== undefined) await this.dipSettle(fundId, ctx, out, false);
    }
  }

  /**
   * After a user's fund has sent transactions: the gas comes out of the fund's ETH, the transactions go into the user's
   * history, and our fee is paid once enough has added up (or whatever is owed, when the fund closes). Never throws: a
   * fee that can't be paid stays owed.
   */
  private async dipSettle(fundId: number, ctx: FarmCtx, results: TxResult[], payAll: boolean): Promise<TxResult[]> {
    const f = this.db.getDipFund(fundId);
    if (!f) return [];
    const gasOf = (r: TxResult[]) => r.reduce((a, x) => a + x.costWei, 0n);
    if (results.length) {
      this.db.addDipCash(fundId, -gasOf(results));
      this.db.logResults(f.tgId, results);
    }
    if (this.cfg.DRY_RUN || f.feeOwedWei === 0n || (!payAll && f.feeOwedWei < DIP_PAY_FEE_FROM_WEI)) return [];
    try {
      const u = this.db.getUser(f.tgId);
      const referrer = u?.referredBy ? this.db.getUser(u.referredBy) : null;
      const paid = await payFee(ctx, f.feeOwedWei, (await this.dipFundWallet()).address, referrer?.address ?? null, this.cfg.REFERRAL_SHARE_PERCENT, 'Dip fund fee');
      this.db.recordDipFeePaid(fundId, paid.toTreasury, referrer?.tgId ?? null, paid.toReferrer);
      this.db.addDipCash(fundId, -gasOf(paid.results));
      this.db.logResults(f.tgId, paid.results);
      return paid.results;
    } catch (err) {
      this.db.logError(f.tgId, 'dip fund fee', errorText(err));
      return [];
    }
  }

  /**
   * The ETH of a purchase of a user's fund that was handed to the network and has not been seen to go through, or 0.
   * After a quarter of an hour that swap can't go through any more, and the note is dropped.
   */
  private dipPendingBuyWei(owner: string, coin: string, now: number): bigint {
    const st = this.db.dipState(owner, coin);
    if (st.pendingBuyWei === 0n) return 0n;
    if (now - st.lastAttemptAt < DIP_UNSEEN_BUY_MS) return st.pendingBuyWei;
    this.db.setDipState(owner, coin, { pendingBuyWei: 0n });
    return 0n;
  }

  /**
   * What the wallet holds compared with the open purchases: coins that are missing, or extra coins worth recording.
   * Dust is nothing: not worth a sale of its own.
   */
  private dipGap(book: DipBook, view: { lots: DipLot[]; coinsHeld: bigint; market: DipMarket | null }, now: number): DipGap | null {
    const booked = view.lots.reduce((a, l) => a + l.coins, 0n);
    if (view.coinsHeld < booked) return { kind: 'missing', coins: booked - view.coinsHeld };
    const extra = view.coinsHeld - booked;
    if (extra === 0n) return null;
    if (book.fundId !== undefined) {
      const pendingWei = this.dipPendingBuyWei(book.owner, book.coin.key, now);
      if (pendingWei > 0n) return { kind: 'unseen', coins: extra, wei: pendingWei, at: this.db.dipState(book.owner, book.coin.key).lastAttemptAt };
    }
    if (!view.market) return null;
    const m = view.market;
    const basis = Math.max(m.price, Number.isFinite(m.steady) ? m.steady : 0, m.average ?? 0);
    const worthWei = BigInt(Math.floor((Number(extra) / 10 ** book.coin.decimals) * basis * 1e18));
    return worthWei < book.rules.minBuyWei / 2n ? null : { kind: 'found', coins: extra, basis, worthWei };
  }

  /**
   * The records follow the wallet, never the other way round. Fewer coins than the open purchases say: the cheapest
   * are written off. More: the extra coins (sent to the fund, or bought just before a crash) join the fund as one
   * "found" purchase, so that a stream of small gifts can't fill the fund with purchases of its own. What they cost is
   * not known, so they are booked at the highest of the price just read, the steady price and the average: they are
   * then never sold cheaper than the fund's own rule would have bought and sold them. In a user's fund, coins that
   * arrive right after a purchase the bot sent but never saw go through are that purchase, at what it spent.
   * Returns whether anything changed.
   */
  private dipFollowWallet(book: DipBook, view: { lots: DipLot[]; coinsHeld: bigint; market: DipMarket | null }, now: number): boolean {
    const { owner, coin } = book;
    const gap = this.dipGap(book, view, now);
    if (!gap) return false;
    if (gap.kind === 'missing') {
      // A sale went through but could not be written down (a crash or a lost answer at that moment), or coins left the
      // wallet without the bot. The cheapest purchases are written off first: those are the ones a sale takes. A
      // purchase that is written off counts as returning what it cost, because what it really brought is not known.
      let missing = gap.coins;
      console.warn(`[dip] ${owner}: the wallet holds ${formatUnits(missing, coin.decimals)} ${coin.symbol} less than the records say: the records are corrected`);
      for (const lot of [...view.lots].sort((x, y) => x.buyPrice - y.buyPrice)) {
        if (missing <= 0n) break;
        if (lot.coins <= missing) {
          this.db.closeDipLot(lot.id, lot.costWei, now, null);
          missing -= lot.coins;
        } else {
          const left = lot.coins - missing;
          this.db.resizeDipLot(lot.id, left, (lot.costWei * left) / lot.coins, lot.buyPrice);
          missing = 0n;
        }
      }
      return true;
    }
    if (gap.kind === 'unseen') {
      const fee = (gap.wei * this.cfg.dipFeePpm) / 1_000_000n;
      this.db.addDipLot({ owner, coin: coin.key, coins: gap.coins, costWei: gap.wei, buyPrice: Number(gap.wei) / 1e18 / (Number(gap.coins) / 10 ** coin.decimals), boughtAt: gap.at, buyTx: UNSEEN_TX });
      this.db.addDipCash(book.fundId!, -gap.wei);
      this.db.addDipFeeOwed(book.fundId!, fee);
      this.db.setDipState(owner, coin.key, { pendingBuyWei: 0n });
      console.warn(`[dip] ${owner}: ${formatUnits(gap.coins, coin.decimals)} ${coin.symbol} arrived from a purchase the bot sent and did not see go through: recorded now`);
      return true;
    }
    const found = view.lots.find((l) => l.buyTx === null);
    if (found) {
      const [coins, costWei] = [found.coins + gap.coins, found.costWei + gap.worthWei];
      this.db.resizeDipLot(found.id, coins, costWei, Number(costWei) / 1e18 / (Number(coins) / 10 ** coin.decimals));
    } else {
      this.db.addDipLot({ owner, coin: coin.key, coins: gap.coins, costWei: gap.worthWei, buyPrice: gap.basis, boughtAt: now, buyTx: null });
    }
    console.warn(`[dip] ${owner}: ${formatUnits(gap.coins, coin.decimals)} ${coin.symbol} in the wallet belong to no purchase: recorded as found`);
    return true;
  }

  private dipTraded(mem: DipMemory): void {
    mem.failures = { count: 0, lastAt: 0 };
    mem.retryAt = 0;
  }

  private dipSimulated(mem: DipMemory, now: number, what: string): null {
    mem.dryAt = now;
    console.log(`[dip] test mode: ${what} was simulated, nothing was sent`);
    return null;
  }

  // ---------------- Users' own dip funds ----------------

  /** ETH that airdrop farming, yield farming and withdrawals leave in this wallet: the gas reserve and the user's dip funds. */
  reservedWei(tgId: number): bigint {
    return this.cfg.gasReserveWei + this.db.dipReservedWei(tgId);
  }

  /** The user's open funds, oldest first. */
  dipFunds(tgId: number): DipFundRow[] {
    return this.db.openDipFunds(tgId);
  }

  /** The fund with this id if it is this user's and open. */
  dipFundOf(tgId: number, id: number): DipFundRow | null {
    const f = this.db.getDipFund(id);
    return f && f.tgId === tgId && f.closedAt === null ? f : null;
  }

  /** The rule of a user's fund: its style's numbers, and what its owner changed. */
  dipFundRules(preset: string, options: FundOptions = {}): DipRules {
    return fundRules(this.dipRules(), preset, options);
  }

  /** The limits and the buttons of one number of a fund's rule, under the bot's settings. */
  dipOptionLimits(key: NumberOption): ReturnType<typeof optionLimits> {
    return optionLimits(key, this.dipRules());
  }

  /** One change to a fund's options, checked. Throws with words for the user when the value can't be used. */
  dipChangeOption(options: FundOptions, change: FundOptions): FundOptions {
    const base = this.dipRules();
    const next = { ...options, ...change };
    const clean = cleanOptions(next, base);
    for (const key of Object.keys(change) as (keyof FundOptions)[]) {
      if (key === 'profits' || key === 'buying' || change[key] === undefined || clean[key] !== undefined) continue;
      const l = optionLimits(key, base);
      throw new Error(`This has to be a number from ${l.min} to ${l.max}.`);
    }
    return clean;
  }

  /** ETH in the wallet that no fund and no reserve has a claim on: what a new fund could be given. */
  async dipFreeWei(u: UserRow): Promise<bigint> {
    const [eth, reserved] = [await this.pub.getBalance({ address: u.address }), this.reservedWei(u.tgId)];
    return eth > reserved ? eth - reserved : 0n;
  }

  /** Why this user can't open another fund right now, or null when they can. */
  private dipOpenProblem(u: UserRow, coin: Address): string | null {
    if (!this.dipAllowed(u.tgId)) return 'New dip funds are closed right now.';
    const open = this.db.openDipFunds(u.tgId);
    // One fund per coin, whatever the pool: a fund's coins are all coins of that kind in the wallet.
    if (open.some((f) => f.address.toLowerCase() === coin.toLowerCase())) return 'You already have a fund for this coin. Add ETH to it instead.';
    if (open.length >= this.cfg.DIP_MAX_FUNDS) return `You already have ${open.length} funds, which is the most one wallet can have. Close one first.`;
    return null;
  }

  /**
   * Looks at a coin for someone who wants a fund for it: finds its pool, and says what a fund could be opened with.
   * Throws a CoinProblem (words for the user) when there can be no fund.
   */
  async dipOffer(u: UserRow, address: Address, extra?: { fee: number; tickSpacing: number }): Promise<DipOffer> {
    const before = this.dipOpenProblem(u, address);
    if (before) throw new CoinProblem(before);
    const found = await findCoin(this.pub, address, { minBuyWei: this.cfg.dipMinBuyWei, maxBuyWei: this.cfg.dipMaxBuyWei }, extra);
    // Coins of this kind that are in the wallet already will belong to the fund: the user has to know before opening.
    const heldCoins = await this.pub.readContract({ address: found.coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [u.address] }).catch(() => 0n);
    // Whether the coin is old enough for the average: did its pool give a price that many days ago? (Ink makes one block a second.)
    const head = await this.pub.getBlockNumber();
    const hadPrice = async (days: number) => {
      const back = BigInt(Math.round(days * 86_400));
      return head > back ? (await readPrice(this.pub, found.coin, head - back).catch(() => null)) !== null : false;
    };
    const choices = this.dipOptionLimits('averageDays').choices;
    const [oldEnough, ...had] = await Promise.all([this.cfg.DIP_AVERAGE_DAYS, ...choices].map(hadPrice));
    const historyDays = Math.max(oldEnough ? this.cfg.DIP_AVERAGE_DAYS : 0, ...choices.filter((_, i) => had[i]));
    const freeWei = await this.dipFreeWei(u);
    const maxWei = freeWei < this.cfg.dipMaxFundWei ? freeWei : this.cfg.dipMaxFundWei;
    return { ...found, oldEnough, historyDays, heldCoins, freeWei, minWei: this.cfg.dipMinFundWei, maxWei, testWei: this.cfg.dipTestTradeWei, feePercent: Number(this.cfg.dipFeePpm) / 10_000 };
  }

  /**
   * Opens a fund: first the tiny test trade that proves the coin can be sold again from this wallet, then the record.
   * `budgetWei` is the ETH the fund may use; what the test trade cost comes out of it. Throws CoinRefused when the coin
   * fails the test. In test mode the purchase is only simulated and no fund is opened.
   */
  openDipFund(u: UserRow, found: Pick<FoundCoin, 'coin' | 'name'>, budgetWei: bigint, preset: DipPreset, options: FundOptions = {}): Promise<DipOpened> {
    return this.locked(u.tgId, async () => {
      const problem = this.dipOpenProblem(u, found.coin.address);
      if (problem) throw new Error(problem);
      if (budgetWei < this.cfg.dipMinFundWei || budgetWei > this.cfg.dipMaxFundWei) throw new Error(`A fund is opened with ${formatUnits(this.cfg.dipMinFundWei, 18)} to ${formatUnits(this.cfg.dipMaxFundWei, 18)} ETH.`);
      if (budgetWei > (await this.dipFreeWei(u))) throw new Error('There is not that much free ETH in your wallet any more. Please start again.');
      // The wallet as a fund trades from it. There is no fund yet, so nothing is written down under a fund's name.
      const ctx: FarmCtx = { ...this.ctxFor(u), gasReserveWei: this.cfg.gasReserveWei, dipSetAsideWei: undefined, hookRoute: false };
      const results: TxResult[] = [];
      let tested: Awaited<ReturnType<typeof proveSellable>>;
      try {
        tested = await proveSellable(ctx, found.coin, this.cfg.dipTestTradeWei, results);
      } catch (err) {
        this.db.logError(u.tgId, 'dip fund', errorText(err));
        throw err;
      } finally {
        this.db.logResults(u.tgId, results);
      }
      if (!tested) return { fund: null, results, testCostWei: 0n };
      const cost = tested.costWei < budgetWei ? tested.costWei : budgetWei;
      const id = this.db.createDipFund({
        tgId: u.tgId, coin: found.coin.key, address: found.coin.address, symbol: found.coin.symbol, name: found.name, decimals: found.coin.decimals, pool: found.coin.pool,
        preset, options: cleanOptions(options, this.dipRules()), cashWei: budgetWei - cost, putInWei: budgetWei, testCostWei: cost, openedAt: Date.now(),
      });
      this.db.setDipState(dipOwner(id), found.coin.key, { wallet: u.address, lastTxBlock: ctx.lastBlock?.() ?? 0n });
      console.log(`[dip] user ${u.tgId} opened fund ${id} for ${found.coin.symbol} (${found.coin.address}) with ${formatUnits(budgetWei, 18)} ETH`);
      return { fund: this.db.getDipFund(id)!, results, testCostWei: cost };
    });
  }

  /** A user's fund for its screen. */
  async dipFundStatus(f: DipFundRow, now = Date.now()): Promise<DipStatus> {
    const u = this.db.getUser(f.tgId);
    if (!u) throw new Error('This fund has no wallet.');
    const book = this.dipBookOf(f);
    const ctx = this.dipUserCtx(u, book);
    const view = await this.dipView(book, ctx, await readPrice(this.pub, book.coin), now);
    const retryAt = this.dipMem(book.owner).retryAt;
    return {
      coin: book.coin, wallet: ctx.address, ...view, cashWei: (this.db.getDipFund(f.id) ?? f).cashWei, spendableWei: view.cashWei, totals: this.db.dipTotals(book.owner, book.coin.key),
      loadingHistory: this.dipLoadingHistory(book.coin, book.rules.averageDays), retryAt: now < retryAt ? retryAt : 0, fund: this.db.getDipFund(f.id) ?? f,
    };
  }

  /** What a fund's unsold purchases cost: together with its waiting ETH this is what it works with. */
  private dipAtWorkWei(f: DipFundRow): bigint {
    return this.db.openDipLots(dipOwner(f.id), f.coin).reduce((a, l) => a + l.costWei, f.cashWei);
  }

  /** How much more ETH this fund could be given right now: the smaller of the wallet's free ETH and the room under the limit. */
  async dipAddRoom(u: UserRow, f: DipFundRow): Promise<bigint> {
    const [free, atWork] = [await this.dipFreeWei(u), this.dipAtWorkWei(f)];
    const room = this.cfg.dipMaxFundWei > atWork ? this.cfg.dipMaxFundWei - atWork : 0n;
    return free < room ? free : room;
  }

  /** Gives a fund more of the wallet's free ETH. Only the records change: the ETH is in the wallet already. */
  dipAddEth(u: UserRow, fundId: number, wei: bigint): Promise<DipFundRow> {
    return this.locked(u.tgId, async () => {
      const f = this.dipFundOf(u.tgId, fundId);
      if (!f) throw new Error('This fund is closed.');
      if (wei <= 0n) throw new Error('The amount must be more than 0.');
      if (wei > (await this.dipAddRoom(u, f))) throw new Error(`That is more than the fund can take. A fund works with at most ${formatUnits(this.cfg.dipMaxFundWei, 18)} ETH, and only with ETH that is free in your wallet.`);
      this.db.updateDipFund(f.id, { cashWei: f.cashWei + wei, putInWei: f.putInWei + wei });
      return this.db.getDipFund(f.id)!;
    });
  }

  /** Takes waiting ETH out of a fund. It stays in the wallet, where airdrop farming and withdrawals can use it again. */
  dipTakeEth(u: UserRow, fundId: number, wei: bigint | 'all'): Promise<{ fund: DipFundRow; takenWei: bigint }> {
    return this.locked(u.tgId, async () => {
      const f = this.dipFundOf(u.tgId, fundId);
      if (!f) throw new Error('This fund is closed.');
      // A purchase that was sent and not yet seen to go through may still spend its ETH: that much can't be taken out now.
      const pendingWei = this.dipPendingBuyWei(dipOwner(f.id), f.coin, Date.now());
      const most = f.cashWei > pendingWei ? f.cashWei - pendingWei : 0n;
      const amount = wei === 'all' ? most : wei;
      if (amount <= 0n) throw new Error(pendingWei > 0n ? 'The fund is waiting to see whether its last purchase went through. Try again in a few minutes.' : 'The fund has no waiting ETH to take out.');
      if (amount > most) throw new Error(`The fund has only ${eth(most)} ETH that can be taken out right now.`);
      this.db.updateDipFund(f.id, { cashWei: f.cashWei - amount, takenOutWei: f.takenOutWei + amount });
      return { fund: this.db.getDipFund(f.id)!, takenWei: amount };
    });
  }

  /** Changes some of a fund's options. The purchases it holds are sold by the new rule. */
  setDipOptions(u: UserRow, fundId: number, change: FundOptions): DipFundRow {
    const f = this.dipFundOf(u.tgId, fundId);
    if (!f) throw new Error('This fund is closed.');
    this.db.updateDipFund(f.id, { options: this.dipChangeOption(f.options, change) });
    return this.db.getDipFund(f.id)!;
  }

  /** Changes a fund's style: how deep a dip must be and when a purchase is sold. The owner's other options stay. */
  setDipPreset(u: UserRow, fundId: number, preset: DipPreset): DipFundRow {
    const f = this.dipFundOf(u.tgId, fundId);
    if (!f) throw new Error('This fund is closed.');
    const { dipPercent: _dip, sellAtPercent: _sell, ...options } = f.options;
    this.db.updateDipFund(f.id, { preset, options });
    return this.db.getDipFund(f.id)!;
  }

  /** What selling all the fund's coins would bring right now, before our fee, or null when the pool gives no price. */
  async dipCloseQuote(f: DipFundRow): Promise<{ coins: bigint; wouldBringWei: bigint | null; costWei: bigint }> {
    const coins = await this.pub.readContract({ address: f.address, abi: erc20Abi, functionName: 'balanceOf', args: [this.db.getUser(f.tgId)!.address] });
    const costWei = this.db.openDipLots(dipOwner(f.id), f.coin).reduce((a, l) => a + l.costWei, 0n);
    return { coins, wouldBringWei: coins > 0n ? await v4Quote({ pub: this.pub }, f.pool, false, coins) : 0n, costWei };
  }

  /**
   * Closes a fund. With `sell` all its coins are sold for ETH first, in one sale at the price of the moment, and if that
   * sale fails the fund stays open. Without it the coins stay in the wallet as they are. Either way the fund's ETH is
   * free in the wallet again afterwards. Call only inside the user's lock.
   */
  private async closeDipLocked(u: UserRow, f: DipFundRow, sell: boolean): Promise<DipClosed> {
    const book = this.dipBookOf(f);
    const { owner, coin } = book;
    const ctx = this.dipUserCtx(u, book);
    const now = Date.now();
    const results: TxResult[] = [];
    let receivedWei = 0n;
    let feeWei = 0n;
    // A coin whose contract stops answering must not keep its fund open for ever: it can still be closed with the
    // coins kept. Selling needs the answer.
    const read = this.pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [u.address] });
    const held = sell ? await read : await read.catch(() => null);
    // The records are put right from the wallet first, so that a purchase or sale the bot never saw go through is in
    // them before the fund's ETH is counted as free.
    if (!this.cfg.DRY_RUN && held !== null) this.dipFollowWallet(book, { lots: this.db.openDipLots(owner, coin.key), coinsHeld: held, market: null }, now);
    const lots = this.db.openDipLots(owner, coin.key);
    const selling = sell && held !== null && held > 0n;
    if (selling) {
      if (this.cfg.DRY_RUN) throw new Error('Test mode: a fund\'s coins are not sold. Close it with "Keep the coins" instead.');
      let sold: Awaited<ReturnType<typeof sellCoins>>;
      try {
        sold = await sellCoins(ctx, coin, held, 0n, results, () => this.db.setDipState(owner, coin.key, { lastAttemptAt: now, pendingBuyWei: 0n }));
      } catch (err) {
        this.db.logError(u.tgId, 'dip fund', errorText(err));
        await this.dipSettle(f.id, ctx, results, false);
        throw err;
      }
      if (!sold || sold === 'not-worth-it') {
        await this.dipSettle(f.id, ctx, results, false);
        throw new Error(`The pool gives nothing for ${coin.symbol} right now.`);
      }
      receivedWei = sold.receivedWei;
      feeWei = (receivedWei * this.cfg.dipFeePpm) / 1_000_000n;
      // Each purchase gets its share of what the one sale brought, by its coins.
      const booked = lots.reduce((a, l) => a + l.coins, 0n);
      for (const lot of lots) this.db.closeDipLot(lot.id, booked > 0n ? (receivedWei * lot.coins) / booked : 0n, now, sold.result.hash!);
      this.db.addDipCash(f.id, receivedWei - feeWei);
      this.db.addDipFeeOwed(f.id, feeWei);
    } else {
      // Kept: the purchases leave the records at what they cost. They were not sold, so they are not counted as sales.
      for (const lot of lots) this.db.closeDipLot(lot.id, lot.costWei, now, null);
    }
    results.push(...(await this.dipSettle(f.id, ctx, results, true)));
    const after = this.db.getDipFund(f.id)!;
    // A fee that could not be paid now is not lost and not in the way: it joins what the user owes the platform.
    if (after.feeOwedWei > 0n) this.db.addFeeOwed(u.tgId, after.feeOwedWei);
    this.db.updateDipFund(f.id, { closedAt: now, closedHow: selling ? 'sold' : 'kept', cashWei: 0n, feeOwedWei: 0n, takenOutWei: after.takenOutWei + after.cashWei });
    this.dipMemory.delete(owner);
    console.log(`[dip] user ${u.tgId} closed fund ${f.id} for ${coin.symbol}: ${selling ? `sold for ${formatUnits(receivedWei, 18)} ETH` : 'coins kept'}`);
    return { fund: this.db.getDipFund(f.id)!, results, receivedWei, feeWei, freedWei: after.cashWei, coinsKept: sell ? 0n : (held ?? 0n) };
  }

  closeDipFund(u: UserRow, fundId: number, sell: boolean): Promise<DipClosed> {
    return this.locked(u.tgId, async () => {
      const f = this.dipFundOf(u.tgId, fundId);
      if (!f) throw new Error('This fund is closed already.');
      return this.closeDipLocked(u, f, sell);
    });
  }

  private dippingFunds = false;
  /**
   * One look at every user's fund: notes each coin's price once, then lets each fund make at most one purchase or
   * sale, inside its owner's lock. A fund whose owner's wallet is busy is looked at next time. With DIP_ENABLED off
   * the funds don't trade; their owners can still see and close them.
   */
  async checkDipFunds(now = Date.now()): Promise<DipEvent[]> {
    if (this.cfg.DIP_ENABLED === 'off' || this.dippingFunds) return [];
    this.dippingFunds = true;
    const events: DipEvent[] = [];
    try {
      const prices = new Map<string, number | null>();
      const funds = this.db.openDipFunds();
      // A coin's history is filled in as far back as the longest average among its funds needs.
      const days = new Map<string, number>();
      for (const f of funds) days.set(f.coin, Math.max(days.get(f.coin) ?? 0, this.dipBookOf(f).rules.averageDays));
      for (const f of funds) {
        try {
          const book = this.dipBookOf(f);
          if (!prices.has(f.coin)) prices.set(f.coin, await this.dipNotePrice(book.coin, now, days.get(f.coin)!));
          const price = prices.get(f.coin);
          if (price === null || price === undefined) continue;
          if (this.stopping) break;
          const e = await this.dipLookAtFund(f, book, price, now);
          if (e) events.push(e);
          // A purchase or sale moves the price: the next fund of this coin asks for it again.
          if (e && e.kind !== 'failed') prices.delete(f.coin);
        } catch (err) {
          // One fund's trouble (its coin's pool, its owner's wallet, the RPC at that moment) must not stop the others.
          console.error(`[dip] fund ${f.id} of user ${f.tgId}: ${errorText(err)}`);
        }
      }
    } finally {
      this.dippingFunds = false;
    }
    return events;
  }

  /** Looks at one user's fund without the lock first, and takes the lock only when there is something to do. */
  private async dipLookAtFund(f: DipFundRow, book: DipBook, price: number, now: number): Promise<DipEvent | null> {
    const u = this.db.getUser(f.tgId);
    if (!u || this.busy.has(u.tgId)) return null;
    const ctx = this.dipUserCtx(u, book);
    this.dipCheckWallet(book, ctx.address);
    const view = await this.dipView(book, ctx, price, now);
    if (this.busy.has(u.tgId) || view.block < (ctx.lastBlock?.() ?? 0n) || !view.market) return null;
    this.dipNoteRecovery(book, view, now);
    const mem = this.dipMem(book.owner);
    const passedOver = this.dipPassedOver(book.owner, now);
    const d = decide(book.rules, view.market, view.cashWei, view.lots.filter((l) => !passedOver.has(l.id)), this.db.lastDipTradeAt(book.owner, book.coin.key), now, view.fall);
    const mayTrade = d.kind !== 'wait' && now >= mem.retryAt && !(this.cfg.DRY_RUN && now - mem.dryAt < book.rules.tradeEveryMs);
    const mustCorrect = !this.cfg.DRY_RUN && this.dipGap(book, view, now) !== null;
    if (!mayTrade && !mustCorrect) return this.dipCrashStopEvent(book, view, now);
    return this.locked(u.tgId, () => this.dipLook(book, ctx, price, now));
  }

  /**
   * ETH that has to stay in the wallet when the user sends ETH out: the gas an open position or fund needs, and the
   * ETH that belongs to the user's dip funds.
   */
  lpGasWei(u: UserRow): bigint {
    const funds = this.db.openDipFunds(u.tgId).length > 0;
    return (this.db.currentLp(u.tgId) || this.db.currentHedge(u.tgId) || funds ? this.cfg.gasReserveWei : 0n) + this.db.dipReservedWei(u.tgId);
  }

  /** In words, why that ETH stays. */
  keepReason(u: UserRow): string {
    const [lp, funds] = [this.db.currentLp(u.tgId) !== null, this.db.dipReservedWei(u.tgId)];
    const gas = `${eth(this.cfg.gasReserveWei)} ETH as gas for your ${lp && this.db.openDipFunds(u.tgId).length ? 'yield farming position and dip funds' : lp ? 'yield farming position' : 'dip funds'}`;
    return funds > 0n ? `${eth(funds)} ETH that belongs to your dip funds, and ${gas}` : gas;
  }

  maxSendableEth(u: UserRow, to: Address): Promise<bigint> {
    return maxSendableEth(this.ctxFor(u), to, this.lpGasWei(u));
  }

  /**
   * Send funds out. `everything` also stops farming, closes the user's position and exits Tydro first; `rest` does the
   * same but leaves the position, for when it can't be closed right now. Owed fees are settled first.
   */
  send(u: UserRow, to: Address, what: { asset: 'eth' | TokenKey; amount: bigint | 'max' } | 'everything' | 'rest'): Promise<TxResult[]> {
    return this.locked(u.tgId, async () => {
      const ctx = this.ctxFor(u);
      try {
        const feeResults = this.cfg.DRY_RUN ? [] : await this.settleFees(u.tgId);
        let res: TxResult[];
        if (what === 'everything' || what === 'rest') {
          // First, so nothing is sent if the position can't be closed: otherwise it would silently stay behind.
          // A protection's cushion needs up to half an hour to come back from Nado, so it can't go out with the rest.
          if (what === 'everything' && !this.cfg.DRY_RUN && this.db.currentHedge(u.tgId)) {
            const ended = await this.endHedgeLocked(u).then(() => true, () => false);
            throw new Error(ended
              ? 'Your price protection is being switched off first. Its cushion comes back from Nado within about half an hour, and you get a message. Then withdraw everything again.'
              : "Your price protection couldn't be switched off right now, so nothing was sent. Try again in a few minutes.");
          }
          const position = this.db.currentLp(u.tgId);
          if (position && what === 'everything' && !this.cfg.DRY_RUN) {
            const closed = await this.closeLocked(u, position, true).catch((err) => {
              if (err instanceof LpGoneError) return null; // the user took it out themselves: nothing to wait for
              throw err;
            });
            feeResults.push(...(closed?.results ?? []), ...(await this.settleFees(u.tgId)));
          }
          // The dip funds next. "Everything" sells their coins, so that ETH goes out with the rest, and nothing is sent
          // if a sale fails. "The rest" closes them too, and leaves their coins in the wallet as they are.
          if (!this.cfg.DRY_RUN) {
            for (const f of this.db.openDipFunds(u.tgId)) feeResults.push(...(await this.closeDipLocked(u, f, what === 'everything')).results);
          }
          this.db.setActive(u.tgId, false);
          // Farming stops here, so collect waiting rewards now. If that fails, the withdrawal still goes ahead.
          const claimed = u.strategy.claimRewards
            ? await claimTydroRewards(ctx).catch((err) => {
                console.warn(`[rewards] user ${u.tgId}, before withdrawing: ${errorText(err)}`);
                return [];
              })
            : [];
          this.db.logResults(u.tgId, claimed);
          res = await withdrawEverything(ctx, to, this.lpGasWei(u));
          feeResults.push(...claimed);
        } else if (what.asset === 'eth') {
          // With dip funds open the reason is theirs; a position alone keeps the words it always had.
          const why = this.db.openDipFunds(u.tgId).length ? `This wallet keeps ${this.keepReason(u)}. Send less, or take ETH out of the fund first.` : undefined;
          res = await sendEth(ctx, to, what.amount, this.lpGasWei(u), why);
        } else {
          res = await sendToken(ctx, what.asset, to, what.amount);
        }
        this.db.logResults(u.tgId, res);
        return [...feeResults, ...res];
      } catch (err) {
        this.db.logError(u.tgId, 'withdraw', errorText(err));
        throw err;
      }
    });
  }
}

/** The wallet is in use by another of the bot's flows right now. */
export class BusyError extends Error {
  constructor() {
    super('A farming run is already in progress for this wallet. Try again in a minute.');
    this.name = 'BusyError';
  }
}

/** A round that failed partway. `done` lists what did go through, so the user can be told. */
export class RoundFailedError extends Error {
  constructor(message: string, public readonly done: CycleResult) {
    super(message);
    this.name = 'RoundFailedError';
  }
}

export function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'shortMessage' in err) return String((err as { shortMessage: string }).shortMessage);
  return err instanceof Error ? err.message : String(err);
}
