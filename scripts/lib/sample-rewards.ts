// Merkl doesn't know wallets on a local fork, so the test bot answers Merkl's rewards request itself with sample
// amounts, and puts the matching root into the fork's Merkl contract. The claim that follows is a real one.
import { concat, encodeAbiParameters, getAddress, isAddressEqual, keccak256, parseEther, type Address, type Hex } from 'viem';
import { ADDR } from '../../src/chain/addresses.js';

const REWARDS_URL = /^https:\/\/api\.merkl\.xyz\/v4\/users\/(0x[0-9a-fA-F]{40})\/rewards/;
const FIRST = { usdc: 1_250_000n, points: parseEther('12.5') }; // ready to claim on the first look
const PER_UPDATE = { usdc: 300_000n, points: parseEther('1.75') }; // "building up", ready at the next look

export interface Leaf {
  user: Address;
  token: Address;
  amount: bigint;
}

const hashPair = (a: Hex, b: Hex) => keccak256(BigInt(a) < BigInt(b) ? concat([a, b]) : concat([b, a]));

/** Merkle root and one proof per leaf, laid out the way Merkl's contract checks them. */
export function merkleTree(leaves: Leaf[]): { root: Hex; proofs: Hex[][] } {
  let level = leaves.map((l) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [l.user, l.token, l.amount])));
  const at = leaves.map((_, i) => i);
  const proofs: Hex[][] = leaves.map(() => []);
  while (level.length > 1) {
    at.forEach((pos, i) => {
      const sibling = level[pos ^ 1];
      if (sibling) proofs[i].push(sibling);
      at[i] = pos >> 1;
    });
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(level[i + 1] ? hashPair(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return { root: level[0], proofs };
}

/** Replaces `fetch` for Merkl's per-wallet rewards only. Earning rates and everything else stay real. */
export function installSampleRewards(setRoot: (root: Hex) => Promise<void>): void {
  const realFetch = globalThis.fetch;
  const earned = new Map<Address, { usdc: bigint; points: bigint }>();

  async function answer(wallet: Address): Promise<Response> {
    const e = earned.get(wallet);
    earned.set(wallet, e ? { usdc: e.usdc + PER_UPDATE.usdc, points: e.points + PER_UPDATE.points } : FIRST);
    const leaves = [...earned].flatMap(([user, r]) => [
      { user, token: ADDR.USDC, amount: r.usdc },
      { user, token: ADDR.TYDRO_POINTS, amount: r.points },
    ]);
    const { root, proofs } = merkleTree(leaves);
    await setRoot(root);
    const rewards = leaves.flatMap((l, i) =>
      isAddressEqual(l.user, wallet)
        ? [{ token: { address: l.token }, amount: String(l.amount), pending: String(l.token === ADDR.USDC ? PER_UPDATE.usdc : PER_UPDATE.points), proofs: proofs[i], root }]
        : [],
    );
    return Response.json([{ chain: { id: 57073 }, rewards }]);
  }

  // One at a time, so two requests can't overwrite each other's root.
  let queue: Promise<unknown> = Promise.resolve();
  globalThis.fetch = (input, init) => {
    const match = REWARDS_URL.exec(input instanceof Request ? input.url : String(input));
    if (!match) return realFetch(input, init);
    const res = queue.then(() => answer(getAddress(match[1])));
    queue = res.catch(() => {});
    return res;
  };
}
