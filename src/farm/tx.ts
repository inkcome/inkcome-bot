import type { Address, Hex } from 'viem';
import type { FarmCtx, TxResult } from './types.js';

export interface TxRequest {
  to: Address;
  data?: Hex;
  value?: bigint;
  /** The most the transaction may cost, when the caller has set that aside. Otherwise it is worked out when sending. */
  limits?: FeeLimits;
}

export interface FeeLimits {
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Attempts per transaction. Only failures before anything is broadcast are retried. */
const SEND_ATTEMPTS = 4;

/**
 * Public RPCs spread requests over several servers, and some can lag a block behind. After a transaction lands,
 * wait until the RPC reports that block a few times in a row, so the next step doesn't read stale state
 * (e.g. an approval that "isn't there yet", or a WETH balance of 0 right after a swap).
 */
async function waitForRpcToCatchUp(ctx: FarmCtx, blockNumber: bigint): Promise<void> {
  let inARow = 0;
  const deadline = Date.now() + 20_000;
  while (inARow < 3 && Date.now() < deadline) {
    const head = await ctx.pub.getBlockNumber({ cacheTime: 0 }).catch(() => 0n);
    inARow = head >= blockNumber ? inARow + 1 : 0;
    if (inARow < 3) await sleep(400);
  }
}

/**
 * Sends one transaction and waits for it to land.
 * In dry-run it only simulates. Pass `dependsOnPrevious` for steps that can't be simulated
 * until an earlier step in the same flow has actually happened (e.g. a swap after an approve).
 * Contract calls get a gas limit 50% above the estimate. An estimate is only right for that moment: when someone else
 * has just used Tydro it comes out about 3% too low, and the transaction then reverts. Aero's swaps even refuse to run
 * without plenty of spare gas ("IG"). Unused gas isn't paid for.
 *
 * Real sends use a fixed nonce for all attempts, so a retry after a lost response can never send a
 * second transaction: the network rejects it as a duplicate instead.
 * `onBroadcast` is called just before the transaction is handed to the network: from that moment it may go through,
 * whatever this function gets to see of it. A transaction that is refused before that (the gas estimate fails) never
 * reaches it.
 */
export async function sendTx(
  ctx: FarmCtx,
  action: string,
  req: TxRequest,
  opts: { dependsOnPrevious?: boolean; onBroadcast?: () => void } = {},
): Promise<TxResult> {
  if (ctx.dryRun) {
    try {
      await ctx.pub.call({ account: ctx.address, to: req.to, data: req.data, value: req.value });
      return { action, costWei: 0n, dryRun: true };
    } catch (err) {
      if (opts.dependsOnPrevious) {
        return { action, costWei: 0n, dryRun: true, note: 'not simulated: needs the previous step first' };
      }
      throw err;
    }
  }

  const pending = await ctx.pub.getTransactionCount({ address: ctx.address, blockTag: 'pending' });
  const nonce = Math.max(pending, ctx.nonceFloor ?? 0);

  let hash: Hex | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      const gas = req.limits ? req.limits.gas : req.data
        ? ((await ctx.pub.estimateGas({ account: ctx.address, to: req.to, data: req.data, value: req.value })) * 3n) / 2n
        : undefined;
      opts.onBroadcast?.();
      hash = await ctx.wallet.sendTransaction({
        account: ctx.wallet.account,
        chain: ctx.wallet.chain,
        to: req.to,
        data: req.data,
        value: req.value,
        nonce,
        gas,
        ...(req.limits && { maxFeePerGas: req.limits.maxFeePerGas, maxPriorityFeePerGas: req.limits.maxPriorityFeePerGas }),
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Our own earlier attempt with this nonce may have gone through after all: never retry past that.
      if (/nonce too low|already known|replacement transaction/i.test(msg) || attempt >= SEND_ATTEMPTS) throw err;
      // Most often a lagging RPC server: wait a moment and estimate again.
      await sleep(1500 * attempt);
    }
  }

  const receipt = await ctx.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  ctx.nonceFloor = nonce + 1;
  ctx.onMined?.(receipt.blockNumber);
  if (receipt.status !== 'success') {
    throw new Error(`${action} reverted on-chain (tx ${hash})`);
  }
  await waitForRpcToCatchUp(ctx, receipt.blockNumber);
  const l1Fee = (receipt as { l1Fee?: bigint | null }).l1Fee ?? 0n;
  return { action, hash, costWei: receipt.gasUsed * receipt.effectiveGasPrice + l1Fee, dryRun: false };
}
