import type { Address } from 'viem';
import { estimateTotalFee } from 'viem/op-stack';
import { sendTx } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';

/** The platform fee for a round's swaps: `ppm` parts per million of the swapped ETH value. Only for sent swaps. */
export function swapFee(results: TxResult[], ppm: bigint): bigint {
  const base = results.reduce((sum, r) => sum + (r.hash && r.feeBaseWei ? r.feeBaseWei : 0n), 0n);
  return (base * ppm) / 1_000_000n;
}

export interface FeePayment {
  results: TxResult[];
  toTreasury: bigint;
  toReferrer: bigint;
}

/**
 * Pays `amount` of owed fees from the user's wallet: the referrer's share first (if any), then the rest to
 * the platform. Paying the referrer first means a failure there leaves everything still owed.
 */
export async function payFee(
  ctx: FarmCtx,
  amount: bigint,
  treasury: Address,
  referrer: Address | null,
  referralPercent: number,
  label = 'Platform fee',
  /** ETH that has to stay in the wallet after the payment: what belongs to the user's dip funds. */
  keepWei = 0n,
): Promise<FeePayment> {
  const toReferrer = referrer ? (amount * BigInt(Math.round(referralPercent * 100))) / 10_000n : 0n;
  const toTreasury = amount - toReferrer;

  const [eth, gas] = await Promise.all([
    ctx.pub.getBalance({ address: ctx.address }),
    estimateTotalFee(ctx.pub, { account: ctx.address, to: treasury, value: 1n, chain: ctx.pub.chain }),
  ]);
  if (eth < amount + gas * 4n + keepWei) throw new Error('Not enough ETH in the wallet to pay the platform fee.');

  const results: TxResult[] = [];
  if (toReferrer > 0n && referrer) results.push(await sendTx(ctx, 'Referral reward', { to: referrer, value: toReferrer }));
  if (toTreasury > 0n) results.push(await sendTx(ctx, label, { to: treasury, value: toTreasury }));
  return { results, toTreasury, toReferrer };
}
