import { erc20Abi, formatEther, getAddress, parseEther, type Address, type PublicClient } from 'viem';
import { ADDR, INKCOME_POOL } from '../chain/addresses.js';
import type { Db, DipFundRow, DipLot } from '../db.js';
import { balanceOf, deadline, ensureAllowance, withSlippage } from './actions.js';
import { sendTx } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';
import { ensurePermit2, NATIVE_ETH, swapRequest, v4Quote, type PoolKey } from './v4.js';

// The dip tool: wait for a dip, buy in small pieces, sell each piece again after a big rise,
// and keep the ETH for the next dip. It runs INKCOME's own fund and users' funds. Nothing here knows whose wallet
// it trades for. Every number comes from the settings (DIP_… in .env).

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** A coin the tool can trade against plain ETH in one Uniswap v4 pool, where ETH is the pool's first currency. */
export interface Coin {
  key: string;
  symbol: string;
  address: Address;
  decimals: number;
  pool: PoolKey;
}
export const COINS = {
  inkcome: { key: 'inkcome', symbol: '$INKCOME', address: ADDR.INKCOME, decimals: 18, pool: INKCOME_POOL },
} as const satisfies Record<string, Coin>;

/**
 * A coin's name in the price memory and the records: the coin together with the pool it is traded in, because a price
 * is the price of one pool. Two funds share a price history only when they trade the same coin in the same pool, so
 * nobody's fund ever goes by the price of a pool someone else picked. $INKCOME in its hookit pool keeps the name stage 1
 * gave it, and so shares the history of INKCOME's own fund.
 */
export function coinKey(address: Address, pool: PoolKey): string {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const own = COINS.inkcome;
  if (same(address, own.address) && same(pool.currency0, own.pool.currency0) && same(pool.currency1, own.pool.currency1) && pool.fee === own.pool.fee && pool.tickSpacing === own.pool.tickSpacing && same(pool.hooks, own.pool.hooks)) return own.key;
  return `${address}:${pool.fee}:${pool.tickSpacing}:${pool.hooks}`.toLowerCase();
}

/** The coin of a user's fund, as the trading code wants it. */
export const coinOfFund = (f: Pick<DipFundRow, 'coin' | 'symbol' | 'address' | 'decimals' | 'pool'>): Coin => ({ key: f.coin, symbol: f.symbol, address: f.address, decimals: f.decimals, pool: f.pool });

export interface DipRules {
  /** A dip: the price is at least this much under its average, in percent. */
  dipPercent: number;
  averageDays: number;
  /** Share of the free ETH that one purchase spends, in percent, within the two limits below. */
  buyPercent: number;
  maxBuyWei: bigint;
  minBuyWei: bigint;
  /** A purchase is sold when the price is this much above its own, in percent. */
  sellAtPercent: number;
  tradeEveryMs: number;
  /**
   * The crash stop: in one fall (from the price's average down, until it is back there) at most this share of the
   * fund's ETH goes into purchases, in percent. Left out or 100: no stop.
   */
  crashStopPercent?: number;
  /** The stop-loss: a purchase is sold, at a loss, when the price is this far under its own, in percent. Left out or 0: never. */
  stopLossPercent?: number;
  /** False: the fund buys nothing and only sells. */
  buying?: boolean;
}

// ---------------- Styles ----------------

/**
 * The three styles the owner of a fund picks from. Each one starts from the numbers in the settings (DIP_…) and only
 * changes how deep a dip must be and how far a purchase must rise: so the numbers are still changed in one place.
 */
export const DIP_PRESETS = {
  careful: { label: '🛡 Careful', dip: 1.4, sell: 1 },
  balanced: { label: '⚖️ Balanced', dip: 1, sell: 1 },
  eager: { label: '⚡ Eager', dip: 0.6, sell: 0.5 },
} as const;
export type DipPreset = keyof typeof DIP_PRESETS;
export const isDipPreset = (s: string): s is DipPreset => Object.hasOwn(DIP_PRESETS, s);

/** The rule for one style. A name that is not a style is the balanced one, which is the settings as they are. */
export function presetRules(base: DipRules, preset: string): DipRules {
  const p = DIP_PRESETS[isDipPreset(preset) ? preset : 'balanced'];
  const tenth = (n: number) => Math.round(n * 10) / 10;
  return { ...base, dipPercent: Math.min(95, Math.max(1, tenth(base.dipPercent * p.dip))), sellAtPercent: Math.max(5, tenth(base.sellAtPercent * p.sell)) };
}

// ---------------- A fund's own numbers ----------------

/** What the owner of a fund changed about its rule. Anything left out follows the style and the settings. */
export interface FundOptions {
  dipPercent?: number;
  averageDays?: number;
  buyPercent?: number;
  maxBuyEth?: number;
  sellAtPercent?: number;
  tradeEveryMinutes?: number;
  crashStopPercent?: number;
  stopLossPercent?: number;
  /** Where the profit of a sale goes: `reuse` keeps it in the fund, `free` gives it back to the wallet. */
  profits?: 'reuse' | 'free';
  /** False while the owner has paused buying. */
  buying?: boolean;
}
export type NumberOption = Exclude<keyof FundOptions, 'profits' | 'buying'>;

/**
 * The limits of each number, and the values offered as buttons. `off` is a value outside the limits that switches the
 * option off. The most one purchase may spend is not here: its upper limit is the setting DIP_MAX_BUY_ETH, because a
 * bigger purchase moves a small pool's price and becomes worth attacking.
 */
export const OPTION_LIMITS: Record<Exclude<NumberOption, 'maxBuyEth'>, { min: number; max: number; choices: number[]; off?: number }> = {
  dipPercent: { min: 5, max: 90, choices: [10, 15, 20, 25, 35, 50] },
  averageDays: { min: 1, max: 30, choices: [1, 3, 7, 14, 30] },
  buyPercent: { min: 1, max: 100, choices: [5, 10, 20, 30, 50] },
  sellAtPercent: { min: 5, max: 1000, choices: [10, 25, 50, 100, 200, 300] },
  tradeEveryMinutes: { min: 10, max: 10_080, choices: [15, 30, 60, 180, 360, 1440] },
  crashStopPercent: { min: 10, max: 100, choices: [25, 50, 75], off: 100 },
  stopLossPercent: { min: 10, max: 90, choices: [20, 30, 50, 70], off: 0 },
};
const NUMBER_OPTIONS: NumberOption[] = ['dipPercent', 'averageDays', 'buyPercent', 'maxBuyEth', 'sellAtPercent', 'tradeEveryMinutes', 'crashStopPercent', 'stopLossPercent'];
export const isNumberOption = (s: string): s is NumberOption => (NUMBER_OPTIONS as string[]).includes(s);

/** The limits of one number under these settings, and its buttons. */
export function optionLimits(key: NumberOption, base: Pick<DipRules, 'minBuyWei' | 'maxBuyWei'>): { min: number; max: number; choices: number[]; off?: number } {
  if (key !== 'maxBuyEth') return OPTION_LIMITS[key];
  const [min, max] = [Number(formatEther(base.minBuyWei)), Number(formatEther(base.maxBuyWei))];
  return { min, max, choices: [...new Set([min, 0.005, 0.01, 0.02, 0.05, max])].filter((v) => v >= min && v <= max).sort((a, b) => a - b) };
}

/** Whether this value can be used for this option. */
export function optionOk(key: NumberOption, value: number, base: Pick<DipRules, 'minBuyWei' | 'maxBuyWei'>): boolean {
  const l = optionLimits(key, base);
  return Number.isFinite(value) && (value === l.off || (value >= l.min && value <= l.max));
}

/**
 * Only what an option may be, from whatever is stored or asked for: unknown names and values outside the limits are
 * left out, so that a fund falls back to its style and never trades by a number that makes no sense.
 */
export function cleanOptions(raw: unknown, base: Pick<DipRules, 'minBuyWei' | 'maxBuyWei'>): FundOptions {
  const from = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: FundOptions = {};
  for (const key of NUMBER_OPTIONS) {
    const v = from[key];
    if (typeof v === 'number' && optionOk(key, v, base)) out[key] = v;
  }
  if (from.profits === 'free') out.profits = 'free';
  if (from.buying === false) out.buying = false;
  return out;
}

/** The rule of a user's fund: the settings, changed by its style, changed by what its owner set. */
export function fundRules(base: DipRules, preset: string, raw: FundOptions = {}): DipRules {
  const o = cleanOptions(raw, base);
  const r = presetRules(base, preset);
  return {
    ...r,
    ...(o.dipPercent !== undefined && { dipPercent: o.dipPercent }),
    ...(o.averageDays !== undefined && { averageDays: o.averageDays }),
    ...(o.buyPercent !== undefined && { buyPercent: o.buyPercent }),
    ...(o.maxBuyEth !== undefined && { maxBuyWei: parseEther(o.maxBuyEth.toFixed(9)) }),
    ...(o.sellAtPercent !== undefined && { sellAtPercent: o.sellAtPercent }),
    ...(o.tradeEveryMinutes !== undefined && { tradeEveryMs: o.tradeEveryMinutes * 60_000 }),
    ...(o.crashStopPercent !== undefined && { crashStopPercent: o.crashStopPercent }),
    ...(o.stopLossPercent !== undefined && { stopLossPercent: o.stopLossPercent }),
    ...(o.buying === false && { buying: false }),
  };
}

// ---------------- Finding a coin's pool ----------------

/** Something about a coin that its would-be owner has to be told, in words that can be shown as they are. */
export class CoinProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoinProblem';
  }
}

export type PoolKind = 'hookit' | 'Uniswap v4';
/**
 * The pools a coin could have that the bot can trade in, all against plain ETH: its hookit pool, and a plain Uniswap v4
 * pool (no hook) at the usual fees and tick spacings. A coin's pool can't be looked up by searching old logs (the RPCs
 * allow too few blocks per request), so the chain is asked for each of these instead. `extra` is a plain pool with a fee
 * and tick spacing its owner named.
 */
export function poolCandidates(coin: Address, extra?: { fee: number; tickSpacing: number }): { kind: PoolKind; pool: PoolKey }[] {
  const out: { kind: PoolKind; pool: PoolKey }[] = [{ kind: 'hookit', pool: { currency0: NATIVE_ETH, currency1: coin, fee: 0, tickSpacing: 60, hooks: ADDR.HOOKIT_HOOK } }];
  const plain = (fee: number, tickSpacing: number) => ({ kind: 'Uniswap v4' as const, pool: { currency0: NATIVE_ETH, currency1: coin, fee, tickSpacing, hooks: NATIVE_ETH } });
  for (const fee of [100, 500, 3000, 10_000]) for (const tickSpacing of [1, 10, 60, 200]) out.push(plain(fee, tickSpacing));
  if (extra && !out.some((c) => c.kind === 'Uniswap v4' && c.pool.fee === extra.fee && c.pool.tickSpacing === extra.tickSpacing)) out.push(plain(extra.fee, extra.tickSpacing));
  return out;
}

/** Tokens the bot's other jobs keep in a wallet. A fund for one of them would trade what airdrop farming is using. */
const OWN_TOKENS: Address[] = [ADDR.WETH, ADDR.USDC, ADDR.USDC_E, ADDR.USDT0, ADDR.TYDRO_AWETH, ADDR.TYDRO_AUSDC, ADDR.TYDRO_POINTS];

/**
 * A coin's name or symbol as its contract gives it, made safe to show: no control characters, nothing that changes the
 * direction of text, no line breaks, and not longer than `max`. Anyone can write anything into a coin's name.
 */
export function cleanName(raw: unknown, max: number): string {
  const text = typeof raw === 'string' ? raw : '';
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, max).join('').trim();
}

/**
 * Of several pools, the one that gives the most coins for the biggest purchase (`big`). A pool that can't take that
 * purchase at all (null) is only taken when no pool can.
 */
export function pickPool<T extends { big: bigint | null }>(pools: T[]): T {
  return [...pools].sort((a, b) => (a.big === b.big ? 0 : a.big === null ? 1 : b.big === null ? -1 : a.big > b.big ? -1 : 1))[0];
}

export interface FoundCoin {
  coin: Coin;
  name: string;
  kind: PoolKind;
  /** ETH per whole coin for a small purchase. */
  price: number;
  /** How far the smallest and the biggest purchase push the price up, in percent. */
  impactMinPercent: number;
  impactMaxPercent: number;
}

/**
 * Looks for a pool the bot can trade this coin in, and says what it found. Of several pools it takes the one that
 * gives the most coins for the biggest purchase. Throws a CoinProblem when the address is no coin the tool can take,
 * and an ordinary error when the RPC doesn't answer.
 */
export async function findCoin(pub: PublicClient, address: Address, sizes: { minBuyWei: bigint; maxBuyWei: bigint }, extra?: { fee: number; tickSpacing: number }): Promise<FoundCoin> {
  const coin = getAddress(address);
  if (OWN_TOKENS.some((t) => t.toLowerCase() === coin.toLowerCase())) throw new CoinProblem('The bot uses this token for airdrop farming, so it can\'t have a dip fund.');
  const code = await pub.getCode({ address: coin });
  if (!code || code === '0x') throw new CoinProblem('There is no coin at this address on Ink. Check that it is the coin\'s contract address, on the Ink network.');
  const read = (functionName: 'symbol' | 'name' | 'decimals') => pub.readContract({ address: coin, abi: erc20Abi, functionName }).catch(() => null);
  const [rawSymbol, rawName, decimals] = await Promise.all([read('symbol'), read('name'), read('decimals')]);
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 30) throw new CoinProblem('This contract doesn\'t answer like a coin (it gives no usable number of decimals).');
  const symbol = cleanName(rawSymbol, 16) || `${coin.slice(0, 6)}…${coin.slice(-4)}`;
  const name = cleanName(rawName, 40) || symbol;

  // Every candidate is asked what it would give for a little ETH. The ones that answer are asked for the real sizes.
  const live = (await Promise.all(poolCandidates(coin, extra).map(async (c) => ({ ...c, probe: await v4Quote({ pub }, c.pool, true, PRICE_PROBE_WEI) })))).filter((c) => c.probe !== null);
  const sized = await Promise.all(live.map(async (c) => {
    const [small, big, back] = await Promise.all([v4Quote({ pub }, c.pool, true, sizes.minBuyWei), v4Quote({ pub }, c.pool, true, sizes.maxBuyWei), v4Quote({ pub }, c.pool, false, c.probe!)]);
    return { ...c, small, big, back };
  }));
  // A pool counts when it can do the smallest purchase and buys the coins back again.
  const usable = sized.filter((c) => c.small !== null && c.back !== null);
  if (!usable.length) {
    throw new CoinProblem(live.length
      ? 'This coin has a pool, but the bot can\'t both buy and sell in it right now.'
      : 'I found no pool the bot can trade this coin in. Right now it can use hookit pools and plain Uniswap v4 pools against ETH.');
  }
  const best = pickPool(usable);
  const perCoin = (wei: bigint, coins: bigint) => Number(wei) / 1e18 / (Number(coins) / 10 ** decimals);
  const price = perCoin(PRICE_PROBE_WEI, best.probe!);
  const impact = (wei: bigint, coins: bigint | null) => (coins === null ? Number.POSITIVE_INFINITY : Math.max(0, (perCoin(wei, coins) / price - 1) * 100));
  return {
    coin: { key: coinKey(coin, best.pool), symbol, address: coin, decimals, pool: best.pool },
    name, kind: best.kind, price,
    impactMinPercent: impact(sizes.minBuyWei, best.small), impactMaxPercent: impact(sizes.maxBuyWei, best.big),
  };
}

// ---------------- Prices ----------------

/** The price is asked for this much ETH: small enough not to matter, big enough to be exact. */
const PRICE_PROBE_WEI = 1_000_000_000_000_000n; // 0.001 ETH
/** The bot notes the price this often. */
export const NOTE_EVERY_MS = 5 * 60 * 1000;
/** A window counts as known when at least this share of its hours has a noted price. */
const ENOUGH_HOURS = 0.9;

/**
 * What the coin costs right now, in ETH per whole coin, when buying a little of it (so the pool's fee is in it).
 * With `blockNumber`: what it cost then. Null when the pool gives no price.
 */
export async function readPrice(pub: PublicClient, coin: Coin, blockNumber?: bigint): Promise<number | null> {
  const coins = await v4Quote({ pub }, coin.pool, true, PRICE_PROBE_WEI, blockNumber);
  return coins === null ? null : Number(PRICE_PROBE_WEI) / 1e18 / (Number(coins) / 10 ** coin.decimals);
}

/**
 * Fills in the coin's price for every hour of the last `days` that has none yet, by asking the chain what the pool
 * would have paid then. So the average is there right after a first start, and after the bot was down for a while.
 * Hours before the coin existed stay empty. Returns how many prices were added, and for how many hours the RPC gave
 * no answer (those are worth another try later).
 */
export async function backfillPrices(pub: PublicClient, db: Db, coin: Coin, days: number, now: number): Promise<{ added: number; failed: number }> {
  const head = await pub.getBlock();
  const have = new Set(db.pricesSince(coin.key, now - days * DAY).map((p) => Math.floor(p.at / HOUR)));
  const missing: number[] = [];
  for (let at = now - HOUR; at >= now - days * DAY; at -= HOUR) if (!have.has(Math.floor(at / HOUR))) missing.push(at);
  if (!missing.length) return { added: 0, failed: 0 };

  // How many blocks the chain makes per second, measured over the window itself (Ink: one a second).
  const span = BigInt(Math.round(days * 86_400));
  const old = head.number > span ? await pub.getBlock({ blockNumber: head.number - span }).catch(() => null) : null;
  const seconds = old ? Number(head.timestamp - old.timestamp) : 0;
  const blocksPerSecond = old && seconds > 0 ? Number(head.number - old.number) / seconds : 1;

  let added = 0;
  let failed = 0;
  for (let i = 0; i < missing.length; i += 6) {
    await Promise.all(
      missing.slice(i, i + 6).map(async (at) => {
        const block = head.number - BigInt(Math.max(0, Math.round((Number(head.timestamp) - at / 1000) * blocksPerSecond)));
        if (block <= 0n) return;
        try {
          const price = await readPrice(pub, coin, block);
          if (price === null) return; // the coin wasn't there yet
          db.savePrice(coin.key, at, price);
          added++;
        } catch {
          failed++;
        }
      }),
    );
  }
  return { added, failed };
}

export interface DipMarket {
  /** The price just read. */
  price: number;
  /**
   * The middle one of the last three noted prices (one note every 5 minutes): a spike of a few minutes doesn't move it.
   * NaN with fewer than three notes: then nothing is steady yet and nothing is traded.
   */
  steady: number;
  /** The average over the rule's days, or null while there isn't enough history. */
  average: number | null;
  /**
   * While `average` is null: from when there is enough history, or null when the history reaches back far enough but
   * has holes (the bot was off, or the RPC didn't answer), which the bot is still filling in.
   */
  readyAt: number | null;
}

/** Works out the average from the noted prices. Every hour counts the same, however many notes it has. */
export function readMarket(notes: { at: number; price: number }[], price: number, averageDays: number, now: number): DipMarket {
  const from = now - averageDays * DAY;
  const window = notes.filter((n) => n.at >= from && n.at <= now);
  const hours = new Map<number, number[]>();
  for (const n of window) hours.set(Math.floor(n.at / HOUR), [...(hours.get(Math.floor(n.at / HOUR)) ?? []), n.price]);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  // The price just read is usually the newest note already, so it is not counted a second time here.
  const last3 = notes.slice(-3).map((n) => n.price).sort((a, b) => a - b);
  const steady = last3.length === 3 ? last3[1] : Number.NaN;
  // Enough history: the oldest note reaches back (almost) the whole window, and it has next to no holes.
  const oldest = notes.length ? notes[0].at : now;
  const reachesBack = oldest <= from + 2 * HOUR;
  const dense = hours.size >= Math.max(1, Math.floor(averageDays * 24 * ENOUGH_HOURS));
  if (!reachesBack) return { price, steady, average: null, readyAt: oldest + averageDays * DAY };
  if (!dense) return { price, steady, average: null, readyAt: null };
  return { price, steady, average: mean([...hours.values()].map(mean)), readyAt: null };
}

// ---------------- The rule ----------------

export type DipDecision =
  | { kind: 'buy'; wei: bigint }
  /** `stop`: the stop-loss sells it, for less than it cost. */
  | { kind: 'sell'; lot: DipLot; stop?: true }
  /**
   * `pause`: a trade was made less than the set time ago. `history`: too little price history. `buying-off`: the owner
   * paused buying. `crash-stop`: as much as one fall may take has been spent. `stopped-out`: the stop-loss sold in this
   * fall. These two end when the price is back at its average. `stop-near`: the price just read is at the stop-loss of a
   * purchase, and the fund watches for a few minutes whether it stays there: it doesn't buy into that.
   */
  | { kind: 'wait'; why: 'pause' | 'history' | 'no-dip' | 'no-cash' | 'buying-off' | 'crash-stop' | 'stopped-out' | 'stop-near' };

/** What a fund did since the price was last at its average. */
export interface DipFall {
  /** What the purchases of this fall that are not sold yet cost. */
  spentWei: bigint;
  /** The stop-loss sold something in this fall. */
  stoppedOut: boolean;
}
export const NO_FALL: DipFall = { spentWei: 0n, stoppedOut: false };
/** Stop-loss sales don't wait for the pause between trades, only this long for each other. */
const STOP_LOSS_EVERY_MS = 5 * 60 * 1000;

/** The price at which a dip starts, and the price at which a purchase is sold. */
export const dipPrice = (rules: DipRules, average: number) => average * (1 - rules.dipPercent / 100);
export const sellPrice = (rules: DipRules, lot: Pick<DipLot, 'buyPrice'>) => lot.buyPrice * (1 + rules.sellAtPercent / 100);
/** The price at which the stop-loss sells a purchase, or null without one. */
export const stopPrice = (rules: DipRules, lot: Pick<DipLot, 'buyPrice'>) => (rules.stopLossPercent ? lot.buyPrice * (1 - rules.stopLossPercent / 100) : null);

/** How much more ETH this fall may take, or null when the rule has no crash stop. */
export function crashRoomWei(rules: DipRules, cashWei: bigint, fall: DipFall): bigint | null {
  const percent = rules.crashStopPercent ?? 100;
  if (percent >= 100) return null;
  const most = ((cashWei + fall.spentWei) * BigInt(Math.round(percent * 100))) / 10_000n;
  return most > fall.spentWei ? most - fall.spentWei : 0n;
}

/**
 * What to do now. Selling comes first: a purchase that has risen enough is sold, the one bought cheapest first.
 * Otherwise, in a dip, one purchase. Both need the price just read AND the steady price to agree, so a spike of a
 * few minutes in either direction sets nothing off. With a stop-loss, a purchase that has fallen too far is sold
 * before anything else.
 */
export function decide(rules: DipRules, market: DipMarket, cashWei: bigint, lots: DipLot[], lastTradeAt: number, now: number, fall: DipFall = NO_FALL): DipDecision {
  if (rules.stopLossPercent && market.price > 0 && market.steady > 0 && now - lastTradeAt >= Math.min(STOP_LOSS_EVERY_MS, rules.tradeEveryMs)) {
    const high = Math.max(market.price, market.steady);
    const fallen = lots.filter((l) => high <= stopPrice(rules, l)!).sort((a, b) => b.buyPrice - a.buyPrice)[0];
    if (fallen) return { kind: 'sell', lot: fallen, stop: true };
  }
  if (now - lastTradeAt < rules.tradeEveryMs) return { kind: 'wait', why: 'pause' };
  // A price that isn't a positive number (nothing steady yet, or a broken reading) trades nothing.
  if (!(market.price > 0) || !(market.steady > 0)) return { kind: 'wait', why: 'history' };
  const low = Math.min(market.price, market.steady);
  const ripe = lots.filter((l) => low >= sellPrice(rules, l)).sort((a, b) => a.buyPrice - b.buyPrice)[0];
  if (ripe) return { kind: 'sell', lot: ripe };
  if (rules.buying === false) return { kind: 'wait', why: 'buying-off' };
  if (market.average === null || !(market.average > 0)) return { kind: 'wait', why: 'history' };
  if (Math.max(market.price, market.steady) > dipPrice(rules, market.average)) return { kind: 'wait', why: 'no-dip' };
  if (fall.stoppedOut) return { kind: 'wait', why: 'stopped-out' };
  if (rules.stopLossPercent && lots.some((l) => market.price <= stopPrice(rules, l)!)) return { kind: 'wait', why: 'stop-near' };
  if (cashWei < rules.minBuyWei) return { kind: 'wait', why: 'no-cash' };
  const room = crashRoomWei(rules, cashWei, fall);
  if (room !== null && room < rules.minBuyWei) return { kind: 'wait', why: 'crash-stop' };
  let wei = (cashWei * BigInt(Math.round(rules.buyPercent * 100))) / 10_000n;
  if (wei < rules.minBuyWei) wei = rules.minBuyWei;
  if (wei > rules.maxBuyWei) wei = rules.maxBuyWei;
  if (wei > cashWei) wei = cashWei;
  if (room !== null && wei > room) wei = room;
  return { kind: 'buy', wei };
}

// ---------------- Trading ----------------

export interface Bought {
  coins: bigint;
  costWei: bigint;
  /** ETH per whole coin that was really paid. */
  price: number;
  result: TxResult;
}

/**
 * Buys the coin with `wei` of plain ETH, in one transaction. `onSend` is called just before the swap is handed to the
 * network: from then on the purchase may have happened, whatever the bot gets to see of it. Returns null in test mode,
 * where nothing is sent.
 */
export async function buyCoin(ctx: FarmCtx, coin: Coin, wei: bigint, out: TxResult[], onSend: () => void = () => {}, label = `Dip fund: buy ${coin.symbol}`): Promise<Bought | null> {
  const quote = await v4Quote(ctx, coin.pool, true, wei);
  if (quote === null) throw new Error(`The pool gives no price for buying ${coin.symbol} right now.`);
  const before = await balanceOf(ctx, coin.address);
  const req = swapRequest(coin.pool, true, wei, withSlippage(ctx, quote), await deadline(ctx));
  const result = await sendTx(ctx, label, req, { onBroadcast: onSend });
  out.push(result);
  if (!result.hash) return null;
  const coins = (await balanceOf(ctx, coin.address)) - before;
  if (coins <= 0n) throw new Error(`The purchase went through, but no ${coin.symbol} arrived (tx ${result.hash}).`);
  return { coins, costWei: wei, price: Number(wei) / 1e18 / (Number(coins) / 10 ** coin.decimals), result };
}

export interface Sold {
  coins: bigint;
  /** ETH that came back, without gas. */
  receivedWei: bigint;
  result: TxResult;
}

/**
 * Sells `coins` for plain ETH: two exact approvals, then the swap. The price is asked again after the approvals,
 * because they take a few seconds and a sale happens when the market is moving. The swap can never bring `floorWei` or
 * less: that is its minimum, whatever the slippage setting. Returns `'not-worth-it'` without swapping when the sale
 * would bring no more than the floor (the pool's fees and a thin market can do that even when the price looks high
 * enough), and null in test mode. `onSend` as for buyCoin.
 */
export async function sellCoins(ctx: FarmCtx, coin: Coin, coins: bigint, floorWei: bigint, out: TxResult[], onSend: () => void = () => {}, label = `Dip fund: sell ${coin.symbol}`): Promise<Sold | 'not-worth-it' | null> {
  const first = await v4Quote(ctx, coin.pool, false, coins);
  if (first === null) throw new Error(`The pool gives no price for selling ${coin.symbol} right now.`);
  if (first <= floorWei) return 'not-worth-it';
  const approved = await ensureAllowance(ctx, coin.address, coin.symbol, ADDR.PERMIT2, 'Permit2', coins, out);
  const permitted = await ensurePermit2(ctx, coin.address, coin.symbol, coins, out);
  const quote = approved || permitted ? await v4Quote(ctx, coin.pool, false, coins) : first;
  if (quote === null) throw new Error(`The pool gives no price for selling ${coin.symbol} right now.`);
  if (quote <= floorWei) return 'not-worth-it';
  const slipped = withSlippage(ctx, quote);
  const minOut = slipped > floorWei ? slipped : floorWei + 1n;
  const before = await ctx.pub.getBalance({ address: ctx.address });
  const req = swapRequest(coin.pool, false, coins, minOut, await deadline(ctx));
  const result = await sendTx(ctx, label, req, { dependsOnPrevious: approved || permitted, onBroadcast: onSend });
  out.push(result);
  if (!result.hash) return null;
  const receivedWei = (await ctx.pub.getBalance({ address: ctx.address })) - before + result.costWei;
  return { coins, receivedWei, result };
}

/**
 * Sells one purchase. It can never bring less than the purchase cost; a user's fund passes a higher floor, so that the
 * sale still brings more than the purchase cost after our fee.
 */
export async function sellLot(ctx: FarmCtx, coin: Coin, lot: DipLot, out: TxResult[], onSend: () => void = () => {}, floorWei = lot.costWei): Promise<Sold | 'not-worth-it' | null> {
  const held = await balanceOf(ctx, coin.address);
  const coins = lot.coins < held ? lot.coins : held;
  if (coins === 0n) throw new Error(`The wallet holds no ${coin.symbol} to sell for this purchase.`);
  return sellCoins(ctx, coin, coins, floorWei, out, onSend);
}

// ---------------- Opening a user's fund: the test trade ----------------

/** A test trade may lose this much of its ETH at most (a hookit pool takes 1% each way). More means a tax or a trap. */
export const MAX_TEST_LOSS_PERCENT = 20n;

/** The coin failed the test trade: no fund is opened for it. The message is for the user. */
export class CoinRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoinRefused';
  }
}

/** Whether a test trade that paid `paidWei` and got `backWei` back is good enough. */
export const testTradeOk = (paidWei: bigint, backWei: bigint) => backWei * 100n >= paidWei * (100n - MAX_TEST_LOSS_PERCENT);

/**
 * Proves that the coin can be sold again from this wallet: buys it for `wei` and sells exactly those coins straight
 * back. Throws CoinRefused when the sale doesn't go through or brings back too little. Returns what the test cost
 * (the ETH that didn't come back, and the gas), or null in test mode, where only the purchase is simulated.
 */
export async function proveSellable(ctx: FarmCtx, coin: Coin, wei: bigint, out: TxResult[]): Promise<{ costWei: bigint; backWei: bigint } | null> {
  const from = out.length;
  const bought = await buyCoin(ctx, coin, wei, out, () => {}, `Dip fund: test purchase of ${coin.symbol}`);
  if (!bought) return null;
  const left = `The ${coin.symbol} from the test purchase (worth about ${formatEther(wei)} ETH) stay in your wallet.`;
  let sold: Sold | 'not-worth-it' | null;
  try {
    sold = await sellCoins(ctx, coin, bought.coins, 0n, out, () => {}, `Dip fund: test sale of ${coin.symbol}`);
  } catch (err) {
    const why = err instanceof Error ? ((err as { shortMessage?: string }).shortMessage ?? err.message) : String(err);
    throw new CoinRefused(`The bot bought a little ${coin.symbol} and could not sell it again (${why}). A coin that can't be sold gets no fund. ${left}`);
  }
  if (!sold || sold === 'not-worth-it') throw new CoinRefused(`The bot bought a little ${coin.symbol} and the pool gave nothing for selling it again. ${left}`);
  if (!testTradeOk(wei, sold.receivedWei)) {
    const lost = Number(((wei - sold.receivedWei) * 1000n) / wei) / 10;
    throw new CoinRefused(`Buying ${coin.symbol} for ${formatEther(wei)} ETH and selling it straight back returned only ${formatEther(sold.receivedWei)} ETH: ${lost}% was lost on the way. That is too much for a fund that buys and sells.`);
  }
  const gas = out.slice(from).reduce((a, r) => a + r.costWei, 0n);
  const lostWei = wei > sold.receivedWei ? wei - sold.receivedWei : 0n;
  return { costWei: lostWei + gas, backWei: sold.receivedWei };
}
