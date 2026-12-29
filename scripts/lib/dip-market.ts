// A stand-in for $INKCOME's market on a local fork of Ink: a whale that sells until the price has crashed, holds it
// down, lets it recover and pumps it, again and again. It uses anvil-only methods, so it can't do anything on the real
// network. Used by the long run of users' dip funds (scripts/dip-funds-soak-test.ts).
import assert from 'node:assert/strict';
import { createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseAbiParameters, parseEther, toHex, type Address, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ink } from 'viem/chains';
import { erc20Abi, permit2Abi } from '../../src/chain/abis.js';
import { ADDR } from '../../src/chain/addresses.js';
import { COINS, readPrice } from '../../src/farm/dip.js';
import { swapRequest, v4Quote } from '../../src/farm/v4.js';
import { forkTools } from './fork.js';

/** The same numbers every time for the same seed, so a failure can be repeated. */
export function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function inkcomeMarket(pub: PublicClient, rpc: string, random: () => number) {
  const coin = COINS.inkcome;
  const { anvil } = forkTools(pub);
  const key = privateKeyToAccount(generatePrivateKey());
  const whale = createWalletClient({ account: key, chain: ink, transport: http(rpc) });
  const price = async () => (await readPrice(pub, coin))!;
  async function send(tx: { to: Address; data: `0x${string}`; value?: bigint }) {
    const hash = await whale.sendTransaction({ ...tx, gas: 2_000_000n });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', 'a whale trade failed');
  }

  async function setUp() {
    await anvil('anvil_setBalance', [key.address, toHex(parseEther('5000'))]);
    // Coins straight into the whale's balance (the coin keeps balances in its storage slot 3), so it can sell without having bought.
    const slot = keccak256(encodeAbiParameters(parseAbiParameters('address, uint256'), [key.address, 3n]));
    await anvil('anvil_setStorageAt', [coin.address, slot, toHex(parseEther('300000000'), { size: 32 })]);
    assert.equal(await pub.readContract({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [key.address] }), parseEther('300000000'), 'the whale has its coins');
    await send({ to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.PERMIT2, 2n ** 255n] }) });
    await send({ to: ADDR.PERMIT2, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [coin.address, ADDR.UNIVERSAL_ROUTER, 2n ** 159n, 2 ** 47] }) });
  }

  /** Trades until the coin costs `target` (ETH per coin), within 2%. */
  async function moveTo(target: number) {
    for (let i = 0; i < 16; i++) {
      const now = await price();
      const gap = Math.log(target / now);
      if (Math.abs(gap) < 0.02) return;
      const until = (await pub.getBlock()).timestamp + 600n;
      // Roughly 3 ETH of trading moves the price by a factor of e. Undershooting is fine: the loop comes round again.
      const value = Math.min(1.5, Math.max(0.004, Math.abs(gap) * 3));
      if (gap > 0) {
        const wei = parseEther(value.toFixed(6));
        const quote = await v4Quote({ pub }, coin.pool, true, wei);
        await send(swapRequest(coin.pool, true, wei, (quote! * 9n) / 10n, until) as { to: Address; data: `0x${string}`; value: bigint });
      } else {
        const amount = BigInt(Math.floor(value / now)) * 10n ** 18n;
        const quote = await v4Quote({ pub }, coin.pool, false, amount);
        await send(swapRequest(coin.pool, false, amount, (quote! * 9n) / 10n, until) as { to: Address; data: `0x${string}` });
      }
    }
  }

  /** The course of the market: for every half hour, what the coin should cost, as a multiple of today's price. */
  function course(hours: number): number[] {
    const out: number[] = [];
    const glide = (from: number, to: number, h: number, noise: number) => {
      for (let i = 1; i <= h * 2; i++) out.push((from + ((to - from) * i) / (h * 2)) * (1 + (random() - 0.5) * 2 * noise));
    };
    while (out.length < hours * 2) {
      const low = 0.5 + random() * 0.1;
      const high = 1.5 + random();
      glide(1, 1, 5, 0.03); // calm
      glide(1, low, 2, 0.02); // a crash
      glide(low, low, 8, 0.04); // it stays down: the funds buy
      glide(low, 1, 3, 0.02); // back
      glide(1, high, 2, 0.02); // a pump
      glide(high, high, 10, 0.03); // it stays up: the funds sell
      glide(high, 1, 3, 0.02);
    }
    return out.slice(0, hours * 2);
  }

  return { setUp, moveTo, course, price };
}
