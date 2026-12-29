import { encodeFunctionData, type Address, type PublicClient } from 'viem';
import { ADDR } from '../chain/addresses.js';
import { merklDistributorAbi } from '../chain/abis.js';
import { fetchRewards, type TokenReward } from '../chain/merkl.js';
import { sendTx } from './tx.js';
import type { FarmCtx, TxResult } from './types.js';

/** Claim once at least this much is waiting, so gas stays a small part of it. Whatever else is ready comes along. */
export const MIN_CLAIM_USDC = 250_000n; // 0.25 USDC
export const MIN_CLAIM_POINTS = 1_000_000_000_000_000_000n; // 1 point

/** What was already claimed, read from the contract: Merkl's API can lag behind a recent claim. */
export async function claimedSoFar(pub: PublicClient, wallet: Address): Promise<{ usdc: bigint; points: bigint }> {
  const read = async (token: Address) =>
    (await pub.readContract({ address: ADDR.MERKL_DISTRIBUTOR, abi: merklDistributorAbi, functionName: 'claimed', args: [wallet, token] }))[0];
  const [usdc, points] = await Promise.all([read(ADDR.USDC), read(ADDR.TYDRO_POINTS)]);
  return { usdc, points };
}

/** Claims the wallet's Tydro rewards (USDC and Ink Points) in one transaction, if enough is waiting. */
export async function claimTydroRewards(ctx: FarmCtx): Promise<TxResult[]> {
  const rewards = await (ctx.fetchRewards ?? fetchRewards)(ctx.address);
  if (!rewards.usdc && !rewards.points) return [];

  const [root, done] = await Promise.all([
    ctx.pub.readContract({ address: ADDR.MERKL_DISTRIBUTOR, abi: merklDistributorAbi, functionName: 'getMerkleRoot' }),
    claimedSoFar(ctx.pub, ctx.address),
  ]);
  // Proofs only work against the root that is live on-chain. A newer one becomes live after its dispute period.
  const due = (r: TokenReward | null, claimed: bigint) =>
    r && r.root.toLowerCase() === root.toLowerCase() && r.earned > claimed ? r.earned - claimed : 0n;
  const usdc = due(rewards.usdc, done.usdc);
  const points = due(rewards.points, done.points);
  if (usdc < MIN_CLAIM_USDC && points < MIN_CLAIM_POINTS) return [];

  const items: { token: Address; r: TokenReward }[] = [];
  if (usdc > 0n) items.push({ token: ADDR.USDC, r: rewards.usdc! });
  if (points > 0n) items.push({ token: ADDR.TYDRO_POINTS, r: rewards.points! });
  const res = await sendTx(ctx, 'Tydro: claim rewards', {
    to: ADDR.MERKL_DISTRIBUTOR,
    data: encodeFunctionData({
      abi: merklDistributorAbi,
      functionName: 'claim',
      args: [items.map(() => ctx.address), items.map((i) => i.token), items.map((i) => i.r.earned), items.map((i) => i.r.proofs)],
    }),
  });
  return [{ ...res, claimedUsdc: usdc, claimedPoints: points }];
}
