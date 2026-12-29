import { encodeFunctionData, type Address, type ContractFunctionParameters, type Hex } from 'viem';
import { ADDR, AERO_TICK_SPACING } from '../chain/addresses.js';
import { aeroPoolAbi, aeroPositionsAbi, aeroRouterAbi, multicall3Abi, poolAbi, wethAbi } from '../chain/abis.js';
import { MULTICALL3 } from '../chain/balances.js';
import type { Db, LpRow } from '../db.js';
import { balanceOf, deadline, ensureAllowance, unwrapAllWeth } from './actions.js';
import { sendTx } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';

// "Yield farming": one position per user in Aero's ETH/USDT0 pool, held by the user's own wallet.
//
// Every open, move and close is a chain of transactions that can stop halfway. So before the first one, the wallet's
// WETH and USDT0 are stored as a baseline: whatever is there above it belongs to the position. `advance` can then
// be called again at any time and carries on from what it finds on-chain.

const MAX_UINT128 = 2n ** 128n - 1n;
const Q96 = 2 ** 96;
/** The pool's price must be this close to Tydro's oracle before the bot swaps or adds liquidity. */
const MAX_PRICE_GAP = 0.015;
/** Aero raises its fee when the price jumps (usually 0.03-0.16%). Above this, in parts per million, the bot waits. */
const MAX_POOL_FEE_PPM = 5_000;
/** Don't swap to fix the ETH/USDT0 mix when less than this share of the position is off. */
const MIN_SWAP_SHARE = 0.005;
/** USDT0 the bot doesn't bother swapping back (0.01, 6 decimals). */
const USDT0_DUST = 10_000n;
/** WETH that didn't fit the range is turned back into ETH from this amount up. */
const WETH_DUST = 10_000_000_000_000n; // 0.00001
/** How many of the wallet's newest positions to look through for one that was opened just before an interruption. */
const ADOPT_LOOKBACK = 10n;

/**
 * RPC servers can lag, and a new position doesn't exist yet for one that does. So a position (or its money) that can't
 * be found is only given up when it is still missing this much later.
 */
const CONFIRM_MISSING_MS = 5 * 60 * 1000;

export class LpPriceError extends Error {
  constructor(message = "Aero's ETH price is too far from the reference price right now. Try again in a few minutes.") {
    super(message);
    this.name = 'LpPriceError';
  }
}
/** Nothing is wrong, but the chain has to be read again a little later before going on. */
export class LpWaitError extends Error {
  constructor() {
    super('The bot is still checking the last step on the network. It carries on by itself within about 10 minutes.');
    this.name = 'LpWaitError';
  }
}
/** The position left the user's wallet, or was emptied, without the bot. */
export class LpGoneError extends Error {
  constructor() {
    super('This position is no longer in your wallet, so the bot stopped managing it.');
    this.name = 'LpGoneError';
  }
}

export interface LpSettings {
  rangePercent: number;
  /** Platform share of the fees earned, in parts per million. */
  feePpm: bigint;
  /** Reference ETH price in USD, or null when the oracle can't be read. */
  ethUsd: number | null;
  now: number;
  /** An earlier attempt was interrupted, so its last transaction may still be on its way. */
  resumed: boolean;
  /** When closing, hand over the USDT0 as it is if swapping it fails, instead of trying again later. */
  leaveDollars: boolean;
}

// ---------------- Price math ----------------
// The pool counts in raw WETH per raw USDT0, so its price goes up when ETH gets cheaper. JavaScript numbers are
// precise to about 15 digits: enough for choosing amounts, and the contracts do the exact accounting.

export interface PoolPrice {
  sqrt: number;
  tick: number;
}
/** The pool right now, with the fee it charges on swaps. */
export interface PoolNow extends PoolPrice {
  feePpm: number;
}
export const usdPerEth = (p: PoolPrice) => 1e12 / (p.sqrt * p.sqrt);
const sqrtAt = (tick: number) => Math.pow(1.0001, tick / 2);
const toBig = (n: number) => BigInt(Math.floor(Math.max(0, n)));

export function rangeAround(tick: number, percent: number): { lower: number; upper: number } {
  const half = Math.max(1, Math.round(Math.log(1 + percent / 100) / Math.log(1.0001) / AERO_TICK_SPACING)) * AERO_TICK_SPACING;
  const lower = Math.round((tick - half) / AERO_TICK_SPACING) * AERO_TICK_SPACING;
  return { lower, upper: lower + 2 * half };
}

/** Raw USDT0 and WETH held by `liquidity` in a range at a price. */
export function amountsIn(liquidity: number, sqrt: number, lower: number, upper: number): { usdt0: number; weth: number } {
  const [a, b] = [sqrtAt(lower), sqrtAt(upper)];
  const s = Math.min(Math.max(sqrt, a), b);
  return { usdt0: liquidity * (1 / s - 1 / b), weth: liquidity * (s - a) };
}

/** The least that must go in or come out if the price moves by the allowed slippage before the transaction lands. */
export function minAmounts(liquidity: number, sqrt: number, lower: number, upper: number, slippageBps: number) {
  const at = [-1, 0, 1].map((d) => amountsIn(liquidity, sqrt * Math.sqrt(1 + (d * slippageBps) / 10_000), lower, upper));
  return { usdt0: toBig(Math.min(...at.map((x) => x.usdt0)) * 0.999), weth: toBig(Math.min(...at.map((x) => x.weth)) * 0.999) };
}

/** Raw WETH value of a pair of amounts. */
export const inWeth = (usdt0: bigint, weth: bigint, p: PoolPrice) => weth + toBig(Number(usdt0) * p.sqrt * p.sqrt);

/** The swap that gives `have` the mix a range needs, keeping `reserveWeth` out of the position. Null if it's close enough. */
export function swapFor(
  have: { usdt0: bigint; weth: bigint }, p: PoolPrice, lower: number, upper: number, reserveWeth: bigint,
): { sell: 'weth' | 'usdt0'; amount: bigint } | null {
  const price = p.sqrt * p.sqrt;
  const one = amountsIn(1, p.sqrt, lower, upper);
  const share = (one.usdt0 * price) / (one.usdt0 * price + one.weth);
  const total = Number(have.weth) + Number(have.usdt0) * price - Number(reserveWeth);
  if (total <= 0) return null;
  const extraWeth = Number(have.weth) - Number(reserveWeth) - total * (1 - share);
  if (Math.abs(extraWeth) < total * MIN_SWAP_SHARE) return null;
  if (extraWeth > 0) return { sell: 'weth', amount: toBig(extraWeth) };
  const amount = toBig(-extraWeth / price);
  return { sell: 'usdt0', amount: amount > have.usdt0 ? have.usdt0 : amount };
}

/** Throws unless this is a good moment to swap or add liquidity. */
export function checkMarket(p: PoolNow, ethUsd: number | null): void {
  if (!ethUsd) throw new LpPriceError("The reference ETH price can't be read right now. Try again in a few minutes.");
  if (Math.abs(usdPerEth(p) / ethUsd - 1) > MAX_PRICE_GAP) throw new LpPriceError();
  if (p.feePpm > MAX_POOL_FEE_PPM) throw new LpPriceError("Aero's swap fee is unusually high right now, because the price just moved a lot. Try again in a few minutes.");
}

// ---------------- Reading ----------------

const pool = { address: ADDR.AERO_ETH_USDT0, abi: aeroPoolAbi } as const;
const nfts = { address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi } as const;
const toPool = (slot0: readonly [bigint, number, ...unknown[]], feePpm: number): PoolNow => ({ sqrt: Number(slot0[0]) / Q96, tick: slot0[1], feePpm });

export async function readPool(ctx: Pick<FarmCtx, 'pub'>): Promise<PoolNow> {
  const [slot0, fee] = await Promise.all([ctx.pub.readContract({ ...pool, functionName: 'slot0' }), ctx.pub.readContract({ ...pool, functionName: 'fee' })]);
  return toPool(slot0, fee);
}

/**
 * The pool's price, and for each position who holds it (null: it no longer exists). One RPC request.
 * If the RPC is down every read fails, so a missing position only counts when the pool itself could be read. Even then
 * the answer may be older than the position: compare `block`, and see CONFIRM_MISSING_MS.
 */
export async function readHolders(ctx: Pick<FarmCtx, 'pub'>, tokenIds: bigint[]): Promise<{ price: PoolNow; holders: (Address | null)[]; block: bigint }> {
  const contracts: ContractFunctionParameters[] = [
    { address: MULTICALL3, abi: multicall3Abi, functionName: 'getBlockNumber' },
    { ...pool, functionName: 'slot0' },
    { ...pool, functionName: 'fee' },
    ...tokenIds.map((id) => ({ ...nfts, functionName: 'ownerOf', args: [id] })),
  ];
  const [block, slot0, fee, ...owners] = await ctx.pub.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: true,
    batchSize: 1_000_000,
    contracts,
  });
  if (block.status !== 'success') throw block.error;
  if (slot0.status !== 'success') throw slot0.error;
  if (fee.status !== 'success') throw fee.error;
  return {
    price: toPool(slot0.result as unknown as readonly [bigint, number], Number(fee.result)),
    holders: owners.map((o) => (o.status === 'success' ? (o.result as unknown as Address) : null)),
    block: block.result as unknown as bigint,
  };
}

/** Notes that something of this position can't be found. Throws until that has been so for a while. */
export function confirmMissing(db: Db, row: LpRow, now: number): void {
  const since = db.getLp(row.id)!.missingSince;
  if (since === null) db.updateLp(row.id, { missingSince: now });
  if (since === null || now - since < CONFIRM_MISSING_MS) throw new LpWaitError();
}

/** Throws while one of the wallet's transactions is still waiting to be processed. */
export async function assertSettled(ctx: FarmCtx): Promise<void> {
  const [done, sent] = await Promise.all((['latest', 'pending'] as const).map((blockTag) => ctx.pub.getTransactionCount({ address: ctx.address, blockTag })));
  if (sent > done) throw new LpWaitError();
}

const sameAddress = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase();

interface Held {
  liquidity: bigint;
  /** Fees waiting in the position. */
  fees: { usdt0: bigint; weth: bigint };
  /** Set aside inside the position by the user with their own key. It may be deposit money, so we never take a share of it. */
  aside: { usdt0: bigint; weth: bigint };
}

async function readHeld(ctx: FarmCtx, tokenId: bigint): Promise<Held> {
  const [position, fees] = await Promise.all([
    ctx.pub.readContract({ ...nfts, functionName: 'positions', args: [tokenId] }),
    // Only simulated: the contract reports what collecting would pay out.
    ctx.pub.simulateContract({
      ...nfts, account: ctx.address, functionName: 'collect',
      args: [{ tokenId, recipient: ctx.address, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
  ]);
  const aside = { usdt0: position[10], weth: position[11] };
  const rest = (all: bigint, part: bigint) => (all > part ? all - part : 0n);
  return { liquidity: position[7], fees: { usdt0: rest(fees.result[0], aside.usdt0), weth: rest(fees.result[1], aside.weth) }, aside };
}

/** ETH inside an open position right now, at the pool's price. This is what "price protection" bets against. */
export async function ethInPosition(ctx: Pick<FarmCtx, 'pub'>, row: LpRow): Promise<{ eth: number; pool: PoolNow }> {
  if (row.tokenId === null || row.tickLower === null || row.tickUpper === null) throw new LpWaitError();
  const [p, position] = await Promise.all([readPool(ctx), ctx.pub.readContract({ ...nfts, functionName: 'positions', args: [row.tokenId] })]);
  return { eth: amountsIn(Number(position[7]), p.sqrt, row.tickLower, row.tickUpper).weth / 1e18, pool: p };
}

export interface LpStatus {
  row: LpRow;
  /** All in wei of ETH at the pool's price. `valueWei` leaves out the waiting fees. */
  valueWei: bigint;
  waitingFeesWei: bigint;
  /** What the deposit would be worth now if half had been kept in ETH and half in dollars. */
  heldWei: bigint;
  earning: boolean;
  usdPerEth: number;
  rangeUsd: { low: number; high: number } | null;
}

const heldValue = (row: LpRow, p: PoolPrice) => row.depositWei / 2n + toBig((Number(row.depositWei) / 2) * (row.entryPrice / usdPerEth(p)));

export async function readStatus(ctx: FarmCtx, row: LpRow): Promise<LpStatus> {
  if (row.tokenId === null || row.tickLower === null || row.tickUpper === null) {
    const [p, idle] = await Promise.all([readPool(ctx), idleFunds(ctx, row)]);
    return { row, valueWei: inWeth(idle.usdt0, idle.weth, p), waitingFeesWei: 0n, heldWei: heldValue(row, p), earning: false, usdPerEth: usdPerEth(p), rangeUsd: null };
  }
  const [p, held] = await Promise.all([readPool(ctx), readHeld(ctx, row.tokenId)]);
  const now = amountsIn(Number(held.liquidity), p.sqrt, row.tickLower, row.tickUpper);
  return {
    row,
    valueWei: inWeth(toBig(now.usdt0) + held.aside.usdt0, toBig(now.weth) + held.aside.weth, p),
    waitingFeesWei: inWeth(held.fees.usdt0, held.fees.weth, p),
    heldWei: heldValue(row, p),
    earning: p.tick >= row.tickLower && p.tick < row.tickUpper,
    usdPerEth: usdPerEth(p),
    // A higher tick is a lower ETH price.
    rangeUsd: { low: usdPerEth({ sqrt: sqrtAt(row.tickUpper), tick: 0 }), high: usdPerEth({ sqrt: sqrtAt(row.tickLower), tick: 0 }) },
  };
}

/** WETH and USDT0 in the wallet that belong to the position: everything above the stored baseline. */
async function idleFunds(ctx: FarmCtx, row: LpRow): Promise<{ usdt0: bigint; weth: bigint }> {
  const now = await walletFunds(ctx);
  const above = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  return { usdt0: above(now.usdt0, row.baseUsdt0), weth: above(now.weth, row.baseWeth) };
}

export async function walletFunds(ctx: FarmCtx): Promise<{ usdt0: bigint; weth: bigint }> {
  const [usdt0, weth] = await Promise.all([balanceOf(ctx, ADDR.USDT0), balanceOf(ctx, ADDR.WETH)]);
  return { usdt0, weth };
}

// ---------------- Transactions ----------------

const unwrap = (ctx: FarmCtx, amount: bigint) =>
  sendTx(ctx, 'Unwrap WETH', { to: ADDR.WETH, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [amount] }) });

export async function swap(ctx: FarmCtx, sell: 'weth' | 'usdt0', amountIn: bigint, p: PoolNow, out: TxResult[]): Promise<void> {
  const [tokenIn, tokenOut, symbol] = sell === 'weth' ? ([ADDR.WETH, ADDR.USDT0, 'WETH'] as const) : ([ADDR.USDT0, ADDR.WETH, 'USDT0'] as const);
  const price = p.sqrt * p.sqrt;
  const expected = (sell === 'weth' ? Number(amountIn) / price : Number(amountIn) * price) * (1 - p.feePpm / 1_000_000);
  const approved = await ensureAllowance(ctx, tokenIn, symbol, ADDR.AERO_ROUTER, 'Aero', amountIn, out);
  out.push(await sendTx(ctx, sell === 'weth' ? 'Aero: swap WETH -> USDT0' : 'Aero: swap USDT0 -> WETH', {
    to: ADDR.AERO_ROUTER,
    data: encodeFunctionData({
      abi: aeroRouterAbi,
      functionName: 'exactInputSingle',
      args: [{
        tokenIn, tokenOut, tickSpacing: AERO_TICK_SPACING, recipient: ctx.address, deadline: await deadline(ctx), amountIn,
        amountOutMinimum: toBig(expected * (1 - ctx.slippageBps / 10_000)), sqrtPriceLimitX96: 0n,
      }],
    }),
  }, { dependsOnPrevious: approved }));
}

/** Swaps all USDT0 in the wallet to ETH, for amounts that are too big for Velodrome. Throws LpPriceError at a bad moment. */
export async function sellUsdt0(ctx: FarmCtx, out: TxResult[]): Promise<void> {
  const [amount, p, ethUsd] = await Promise.all([balanceOf(ctx, ADDR.USDT0), readPool(ctx), ctx.ethUsd?.() ?? null]);
  if (amount === 0n) return;
  checkMarket(p, ethUsd);
  await swap(ctx, 'usdt0', amount, p, out);
  if (!ctx.dryRun) out.push(...(await unwrapAllWeth(ctx)));
}

/** Turns ETH into WETH for a new position. What the wallet is short of comes from the user's ETH on Tydro. */
export async function fund(ctx: FarmCtx, amount: bigint, fromTydro: bigint, out: TxResult[]): Promise<void> {
  if (fromTydro > 0n) {
    out.push(await sendTx(ctx, 'Tydro: withdraw WETH', {
      to: ADDR.TYDRO_POOL,
      data: encodeFunctionData({ abi: poolAbi, functionName: 'withdraw', args: [ADDR.WETH, fromTydro, ctx.address] }),
    }));
  }
  if (amount > fromTydro) {
    out.push(await sendTx(ctx, 'Wrap ETH', { to: ADDR.WETH, value: amount - fromTydro, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) }));
  }
}

/** Takes everything out of the position, fees included, and deletes the empty position. One transaction. */
async function exit(ctx: FarmCtx, row: LpRow, held: Held, p: PoolPrice, out: TxResult[]): Promise<void> {
  const tokenId = row.tokenId!;
  const calls: Hex[] = [];
  if (held.liquidity > 0n) {
    const min = minAmounts(Number(held.liquidity), p.sqrt, row.tickLower!, row.tickUpper!, ctx.slippageBps);
    calls.push(encodeFunctionData({
      abi: aeroPositionsAbi, functionName: 'decreaseLiquidity',
      args: [{ tokenId, liquidity: held.liquidity, amount0Min: min.usdt0, amount1Min: min.weth, deadline: await deadline(ctx) }],
    }));
  }
  calls.push(encodeFunctionData({ abi: aeroPositionsAbi, functionName: 'collect', args: [{ tokenId, recipient: ctx.address, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }] }));
  calls.push(encodeFunctionData({ abi: aeroPositionsAbi, functionName: 'burn', args: [tokenId] }));
  out.push(await sendTx(ctx, 'Aero: take out position and fees', {
    to: ADDR.AERO_POSITIONS,
    data: encodeFunctionData({ abi: aeroPositionsAbi, functionName: 'multicall', args: [calls] }),
  }));
}

/** Finds a position with exactly this range among the wallet's newest ones. */
async function findPosition(ctx: FarmCtx, lower: number, upper: number): Promise<bigint | null> {
  const count = await ctx.pub.readContract({ ...nfts, functionName: 'balanceOf', args: [ctx.address] });
  for (let i = count - 1n; i >= 0n && i >= count - ADOPT_LOOKBACK; i--) {
    const id = await ctx.pub.readContract({ ...nfts, functionName: 'tokenOfOwnerByIndex', args: [ctx.address, i] });
    const x = await ctx.pub.readContract({ ...nfts, functionName: 'positions', args: [id] });
    if (sameAddress(x[2], ADDR.USDT0) && sameAddress(x[3], ADDR.WETH) && x[4] === AERO_TICK_SPACING && x[5] === lower && x[6] === upper && x[7] > 0n) return id;
  }
  return null;
}

/** Puts the idle funds into a new range around the current price. */
async function place(ctx: FarmCtx, db: Db, row: LpRow, s: LpSettings, out: TxResult[]): Promise<void> {
  let p = await readPool(ctx);
  checkMarket(p, s.ethUsd);
  const range = rangeAround(p.tick, s.rangePercent);
  let idle = await idleFunds(ctx, row);
  if (row.step === 'opening') {
    // Only part of the deposit arrived before an interruption: compare with that part from now on.
    const arrived = inWeth(idle.usdt0, idle.weth, p);
    if (arrived < (row.depositWei * 97n) / 100n) {
      db.updateLp(row.id, { depositWei: arrived });
      row = { ...row, depositWei: arrived };
    }
  }
  const need = swapFor(idle, p, range.lower, range.upper, row.holdbackWei);
  if (need) {
    await swap(ctx, need.sell, need.amount, p, out);
    [p, idle] = await Promise.all([readPool(ctx), idleFunds(ctx, row)]);
    checkMarket(p, s.ethUsd);
  }
  // Our share of the fees becomes plain ETH, which is what the platform fee is paid in. It is already booked as
  // owed, so forget the holdback first: an interruption here must never set it aside twice.
  if (row.holdbackWei > 0n) {
    const keep = row.holdbackWei < idle.weth ? row.holdbackWei : idle.weth;
    db.updateLp(row.id, { holdbackWei: 0n });
    if (keep > 0n) out.push(await unwrap(ctx, keep));
    idle = { ...idle, weth: idle.weth - keep };
  }

  const [a, b] = [sqrtAt(range.lower), sqrtAt(range.upper)];
  if (p.sqrt <= a || p.sqrt >= b) throw new LpPriceError();
  const liquidity = Math.min(Number(idle.usdt0) / (1 / p.sqrt - 1 / b), Number(idle.weth) / (p.sqrt - a));
  const min = minAmounts(liquidity, p.sqrt, range.lower, range.upper, ctx.slippageBps);
  await ensureAllowance(ctx, ADDR.USDT0, 'USDT0', ADDR.AERO_POSITIONS, 'Aero', idle.usdt0, out);
  await ensureAllowance(ctx, ADDR.WETH, 'WETH', ADDR.AERO_POSITIONS, 'Aero', idle.weth, out);
  // Stored before sending, so the position can be found again if the bot stops right after.
  db.updateLp(row.id, { tickLower: range.lower, tickUpper: range.upper });
  out.push(await sendTx(ctx, 'Aero: open position', {
    to: ADDR.AERO_POSITIONS,
    data: encodeFunctionData({
      abi: aeroPositionsAbi, functionName: 'mint',
      args: [{
        token0: ADDR.USDT0, token1: ADDR.WETH, tickSpacing: AERO_TICK_SPACING, tickLower: range.lower, tickUpper: range.upper,
        amount0Desired: idle.usdt0, amount1Desired: idle.weth, amount0Min: min.usdt0, amount1Min: min.weth,
        recipient: ctx.address, deadline: await deadline(ctx), sqrtPriceX96: 0n,
      }],
    }),
  }));
  const tokenId = await findPosition(ctx, range.lower, range.upper);
  if (tokenId === null) throw new LpWaitError();
  await finishOpen(ctx, db, row, tokenId);
  const left = await idleFunds(ctx, row);
  if (left.weth >= WETH_DUST) out.push(await unwrap(ctx, left.weth));
}

async function finishOpen(ctx: FarmCtx, db: Db, row: LpRow, tokenId: bigint): Promise<void> {
  const patch: Partial<LpRow> = { tokenId, step: 'open', outSince: null, missingSince: null };
  if (row.step === 'opening') {
    // The little that didn't fit the range stays in the wallet, so it isn't part of the deposit.
    const [p, idle] = await Promise.all([readPool(ctx), idleFunds(ctx, row)]);
    patch.depositWei = row.depositWei - inWeth(idle.usdt0, idle.weth, p);
    patch.entryPrice = usdPerEth(p);
  } else {
    patch.moves = row.moves + 1;
  }
  db.updateLp(row.id, patch);
}

/** Swaps the idle USDT0 back and unwraps everything to ETH. */
async function cashOut(ctx: FarmCtx, db: Db, row: LpRow, s: LpSettings, out: TxResult[]): Promise<string | null> {
  let note: string | null = null;
  let idle = await idleFunds(ctx, row);
  const p = await readPool(ctx);
  const total = inWeth(idle.usdt0, idle.weth, p);
  if (idle.usdt0 >= USDT0_DUST) {
    try {
      checkMarket(p, s.ethUsd);
      await swap(ctx, 'usdt0', idle.usdt0, p, out);
      idle = await idleFunds(ctx, row);
    } catch (err) {
      // Getting money out must never depend on a swap: the dollars are the user's either way.
      const badMoment = err instanceof LpPriceError;
      if (!badMoment && !s.leaveDollars) throw err;
      idle = await idleFunds(ctx, row); // the swap may have landed after all
      if (idle.usdt0 >= USDT0_DUST) {
        note = `Part of it stayed in USDT0 (digital dollars), because ${badMoment ? 'swapping it on Aero right now would have been a bad deal' : "swapping it on Aero didn't work"}.`;
      }
    }
  }
  if (idle.weth > 0n) out.push(await unwrap(ctx, idle.weth));
  db.updateLp(row.id, { closedAt: Date.now(), returnedWei: note ? total : idle.weth, holdbackWei: 0n });
  return note;
}

/**
 * Carries an unfinished position to its goal: `opening` and `moving` end in an open position, `closing` in ETH.
 * Transactions that went through are added to `out`, also when it throws. Returns a note for the user, if any.
 */
export async function advance(ctx: FarmCtx, db: Db, id: number, s: LpSettings, out: TxResult[]): Promise<string | null> {
  let row = db.getLp(id)!;
  if (row.step === 'open' || row.closedAt !== null) return null;
  if (s.resumed) await assertSettled(ctx);
  let looked = false;
  const lookAgainLater = () => {
    if (!looked) confirmMissing(db, row, s.now);
    looked = true;
  };

  // Opened just before an interruption, but not written down yet?
  if (row.tokenId === null && row.tickLower !== null && row.tickUpper !== null) {
    const found = await findPosition(ctx, row.tickLower, row.tickUpper);
    if (found !== null && row.step !== 'closing') {
      await finishOpen(ctx, db, row, found);
      return null;
    }
    if (found === null) lookAgainLater();
    db.updateLp(id, { missingSince: null, ...(found !== null ? { tokenId: found } : { tickLower: null, tickUpper: null }) });
    row = db.getLp(id)!;
  }

  if (row.tokenId !== null) {
    const { price, holders, block } = await readHolders(ctx, [row.tokenId]);
    if (block < (ctx.lastBlock?.() ?? 0n)) throw new LpWaitError();
    if (holders[0] !== null) {
      if (!sameAddress(holders[0], ctx.address)) {
        db.updateLp(id, { closedAt: Date.now() });
        throw new LpGoneError();
      }
      // Check before taking anything out: a move that can't be finished shouldn't start.
      // Until then it is simply an open position, so the range is looked at again before the next try.
      if (row.step === 'moving') {
        if (price.tick >= row.tickLower! && price.tick < row.tickUpper!) {
          db.updateLp(id, { step: 'open', outSince: null, missingSince: null });
          return null;
        }
        try {
          checkMarket(price, s.ethUsd);
        } catch (err) {
          db.updateLp(id, { step: 'open', missingSince: null });
          throw err;
        }
      }
      const held = await readHeld(ctx, row.tokenId);
      db.updateLp(id, { exitFeesWei: inWeth(held.fees.usdt0, held.fees.weth, price) });
      await exit(ctx, row, held, price, out);
    } else {
      lookAgainLater();
      const idle = await idleFunds(ctx, row);
      if (idle.weth === 0n && idle.usdt0 === 0n) {
        db.updateLp(id, { closedAt: Date.now() });
        throw new LpGoneError();
      }
    }
    // Taken out now, or in an earlier attempt that stopped before this was written down. Booked exactly once.
    db.bookLpExit(id, s.feePpm);
    db.updateLp(id, { missingSince: null });
    row = db.getLp(id)!;
  }

  const idle = await idleFunds(ctx, row);
  if (idle.weth === 0n && idle.usdt0 === 0n) {
    // Stopped before anything left the wallet's normal balance, or right after the last bit was turned into ETH.
    lookAgainLater();
    db.updateLp(id, { closedAt: Date.now(), returnedWei: 0n });
    return null;
  }
  if (row.missingSince !== null) db.updateLp(id, { missingSince: null });
  if (row.step === 'closing') return cashOut(ctx, db, row, s, out);
  await place(ctx, db, row, s, out);
  return null;
}
