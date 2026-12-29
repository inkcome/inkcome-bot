// Helpers for a local anvil fork of Ink. They use anvil-only methods, so they can't do anything on the real network.
import { encodeFunctionData, pad, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { ADDR } from '../../src/chain/addresses.js';
import { dataProviderAbi, erc20Abi, merklDistributorAbi } from '../../src/chain/abis.js';

const merklTreesAbi = parseAbi([
  'function tree() view returns (bytes32 merkleRoot, bytes32 ipfsHash)',
  'function lastTree() view returns (bytes32 merkleRoot, bytes32 ipfsHash)',
]);

/**
 * Answers two fee questions the way Ink's RPC does. anvil's own answers put a tip 1000× too high on every
 * transaction, which would make each round look expensive.
 */
export function useInkFees(forkUrl: string): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (String(input).startsWith(forkUrl) && typeof init?.body === 'string') {
      const { id, method } = JSON.parse(init.body) as { id: number; method: string };
      if (method === 'eth_maxPriorityFeePerGas') return Promise.resolve(Response.json({ jsonrpc: '2.0', id, result: toHex(1_000_000) }));
      if (method === 'eth_fillTransaction') return Promise.resolve(Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not available' } }));
    }
    return realFetch(input, init);
  };
}

/** Plenty for any single call. Estimates can come out too low when other tests use the same contracts at that moment. */
const SPARE_GAS = toHex(5_000_000);

/**
 * Makes a block every 2 seconds, as the real Ink does all the time. anvil only makes one when a transaction arrives, and
 * viem looks for a receipt only when there is a new block: if it just misses one on a quiet chain, it waits until it
 * times out, although the transaction was mined.
 */
export function keepMining(pub: PublicClient): void {
  setInterval(() => void pub.request({ method: 'evm_mine' as never }).catch(() => {}), 2_000).unref();
}

export function forkTools(pub: PublicClient) {
  const anvil = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });

  /** Moves the fork's clock forward. */
  async function warp(seconds: number) {
    await anvil('evm_increaseTime', [seconds]);
    await anvil('evm_mine', []);
  }

  /** Sends a transaction from any address, without its key. */
  async function sendAs(from: Address, tx: { to: Address; data?: Hex; value?: Hex; gas?: Hex }) {
    await anvil('anvil_impersonateAccount', [from]);
    const hash = await pub.request({ method: 'eth_sendTransaction' as never, params: [{ from, gas: SPARE_GAS, ...tx }] as never });
    const receipt = await pub.waitForTransactionReceipt({ hash: hash as Hex });
    if (receipt.status !== 'success') throw new Error(`fork transaction to ${tx.to} failed (used ${receipt.gasUsed} gas)`);
    await anvil('anvil_stopImpersonatingAccount', [from]);
  }

  /** Sends USDC from Tydro's aUSDC contract, which holds the reserve. */
  async function fundUsdc(to: Address, amount: bigint) {
    const [aUsdc] = await pub.readContract({ address: ADDR.TYDRO_DATA_PROVIDER, abi: dataProviderAbi, functionName: 'getReserveTokensAddresses', args: [ADDR.USDC] });
    await anvil('anvil_setBalance', [aUsdc, toHex(parseEther('1'))]);
    await sendAs(aUsdc, { to: ADDR.USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) });
  }

  let rootSlots: Hex[] | undefined;
  /**
   * Makes `root` the live rewards root in Merkl's contract by overwriting its storage. Merkl keeps two roots and
   * switches from the previous to the newest one when its dispute period ends, so both are replaced.
   */
  async function setMerklRoot(root: Hex) {
    if (!rootSlots) {
      const read = (functionName: 'tree' | 'lastTree') => pub.readContract({ address: ADDR.MERKL_DISTRIBUTOR, abi: merklTreesAbi, functionName });
      const roots = (await Promise.all([read('tree'), read('lastTree')])).map(([r]) => r);
      const found: Hex[] = [];
      for (let i = 0; i < 300 && found.length < 2; i++) {
        const slot = pad(toHex(i), { size: 32 });
        const value = await pub.getStorageAt({ address: ADDR.MERKL_DISTRIBUTOR, slot });
        if (value && roots.includes(value)) found.push(slot);
      }
      if (found.length < 2) throw new Error("could not find Merkl's reward roots on the fork");
      rootSlots = found;
    }
    for (const slot of rootSlots) await anvil('anvil_setStorageAt', [ADDR.MERKL_DISTRIBUTOR, slot, root]);
    await anvil('evm_mine', []);
    const live = await pub.readContract({ address: ADDR.MERKL_DISTRIBUTOR, abi: merklDistributorAbi, functionName: 'getMerkleRoot' });
    if (live !== root) throw new Error('could not set the Merkl root on the fork');
  }

  return { anvil, warp, sendAs, fundUsdc, setMerklRoot };
}
