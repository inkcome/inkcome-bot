// Tries "price protection"'s requests against the REAL Nado, on Nado's test network (Ink Sepolia, play money).
// This is the one part the fork test can only imitate: Nado's own server. It uses the same client code as the bot.
//
// Run: npx tsx scripts/nado-testnet.ts
// The first run makes a throwaway wallet for the test network only (kept in the git-ignored file .env.nado-testnet)
// and already checks what needs no money: that Nado's server accepts the bot's signatures. For the full journey
// (deposit, bet, bet smaller, end, withdraw) the wallet needs a little test ETH for gas: get it from a faucet for
// Ink Sepolia (https://docs.inkonchain.com/tools/faucets), send it to the address the script prints, and run it again.
// Not part of test:all.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, hashTypedData, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { inkSepolia } from 'viem/chains';
import type { FarmWalletClient } from '../src/farm/types.js';
import { appendix, endpointAbi, HttpNado, isTooSmall, NADO, NADO_TESTNET, NadoError, offchainExchangeAbi, orderNonce, orderTypedData, subaccountName, subaccountOf, type NadoAccount } from '../src/nado/client.js';

const RPC = process.env.INK_SEPOLIA_RPC_URL ?? 'https://rpc-gel-sepolia.inkonchain.com';
const KEY_FILE = '.env.nado-testnet';
const USDT0 = '0x60F50F902b2E91aef7D6c700Eb22599e297fa86F';
const OFFCHAIN_EXCHANGE = '0x1e38180CFa9100b653c1Ea73B1B8175Aca1a45d0';
const tokenAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);
const SIGNATURE_ERRORS = [2027, 2028, 2034, 2035];
const DEPOSIT = 200_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const findings: string[] = [];
const found = (line: string) => {
  findings.push(line);
  console.log(`>>> ${line}`);
};
const say = (err: unknown) => (err instanceof NadoError ? `${err.code ?? 'no code'}: ${err.message}` : err instanceof Error ? err.message.split('\n')[0] : String(err));

async function main() {
  if (!existsSync(KEY_FILE)) writeFileSync(KEY_FILE, `# A throwaway wallet for Nado's TEST network only (Ink Sepolia). Never send it real money.\nNADO_TESTNET_PRIVATE_KEY=${generatePrivateKey()}\n`, { mode: 0o600 });
  const key = /NADO_TESTNET_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/.exec(readFileSync(KEY_FILE, 'utf8'))?.[1] as `0x${string}` | undefined;
  if (!key) throw new Error(`${KEY_FILE} holds no key. Delete the file and run again.`);
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain: inkSepolia, transport: http(RPC) });
  const wallet = createWalletClient({ account, chain: inkSepolia, transport: http(RPC) }) as unknown as FarmWalletClient;
  const nado = new HttpNado(NADO_TESTNET);
  const me = account.address;
  if ((await pub.getChainId()) !== NADO_TESTNET.chainId) throw new Error('this is not Ink Sepolia');
  console.log(`Test wallet: ${me} (Ink Sepolia)\n`);

  // ---------- What needs no money ----------
  const said = (await (await fetch(`${NADO_TESTNET.gateway}/query?type=contracts`, { headers: { 'Accept-Encoding': 'gzip, br, deflate' } })).json()) as { data: { chain_id: string; endpoint_addr: string } };
  if (said.data.chain_id !== String(NADO_TESTNET.chainId) || said.data.endpoint_addr.toLowerCase() !== NADO_TESTNET.endpoint.toLowerCase()) throw new Error(`Nado's test server names other contracts: ${JSON.stringify(said.data)}`);
  const sample = { sender: subaccountOf(me), priceX18: 1500n * 10n ** 18n, amount: -(10n ** 17n), expiration: 4294967295n, nonce: orderNonce(Date.now()), appendix: appendix(true) };
  const theirs = await pub.readContract({ address: OFFCHAIN_EXCHANGE, abi: offchainExchangeAbi, functionName: 'getDigest', args: [NADO.ETH_PERP, sample] });
  if (theirs !== hashTypedData(orderTypedData(NADO.ETH_PERP, sample, NADO_TESTNET.chainId))) throw new Error("the order hash differs from the one Nado's test contract computes");
  console.log("OK  Nado's test server and contracts are where the client expects them, and they hash an order the way the bot signs it");

  let a = await nado.account(me);
  const book = await nado.book();
  console.log(`OK  account read: exists ${a.exists}, USDT0 ${a.usdt0}, bet ${a.shortEth} ETH; ETH ${a.price}, book ${book.bid} / ${book.ask}, smallest order $${a.minOrderUsd}, steps ${a.sizeStep} ETH and $${a.priceStep}`);

  if (!a.exists) {
    // An account with nothing in it: Nado must refuse, and how it refuses shows whether it could read the signature.
    for (const [what, go] of [
      ['an order', () => nado.order(wallet, me, -0.1, book.bid * 0.997, false, a)],
      ['a withdrawal', async () => nado.withdraw(wallet, me, 1_000_000n, await nado.txNonce(me))],
    ] as const) {
      const err = await go().then(() => null, (e) => e);
      if (!err) found(`UNEXPECTED: Nado accepted ${what} from an account with no money`);
      else if (err instanceof NadoError && err.code !== null && SIGNATURE_ERRORS.includes(err.code)) found(`PROBLEM: Nado could not accept the signature of ${what}: ${say(err)}`);
      else found(`${what} from an empty account is read by Nado and refused (${say(err)}). Nado checks for deposits first, so this shows the request is well formed; the signature itself is only proven by the full journey (and by the hash check above)`);
    }
  }

  // ---------- The full journey, with play money ----------
  const gas = await pub.getBalance({ address: me });
  if (gas < 20_000_000_000_000n && !a.exists) {
    console.log(`\nThe wallet has ${formatEther(gas)} test ETH: not enough for the full journey.\nSend a little Ink Sepolia ETH (0.001 is plenty) to ${me} from a faucet: https://docs.inkonchain.com/tools/faucets\nThen run this script again.`);
    return summary(false);
  }
  const send = async (label: string, to: `0x${string}`, data: `0x${string}`) => {
    const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to, data });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${label} reverted (${hash})`);
    console.log(`OK  ${label} (${hash})`);
  };
  const usdt0 = () => pub.readContract({ address: USDT0, abi: tokenAbi, functionName: 'balanceOf', args: [me] });
  const until = async (label: string, ok: (x: NadoAccount) => boolean, seconds: number): Promise<number> => {
    const from = Date.now();
    for (;;) {
      a = await nado.account(me);
      if (ok(a)) return Math.round((Date.now() - from) / 1000);
      if (Date.now() - from > seconds * 1000) throw new Error(`${label}: not within ${seconds} seconds`);
      await sleep(2000);
    }
  };

  if (a.usdt0 < 150 && Math.abs(a.shortEth) < 0.0005) {
    if ((await usdt0()) < DEPOSIT) await send('minted 300 test USDT0', USDT0, encodeFunctionData({ abi: tokenAbi, functionName: 'mint', args: [me, 300_000_000n] }));
    await send('approved USDT0 for Nado', USDT0, encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [NADO_TESTNET.endpoint, DEPOSIT] }));
    const before = a.usdt0;
    await send(`deposited 200 USDT0 into the "${NADO.SUBACCOUNT}" compartment`, NADO_TESTNET.endpoint, encodeFunctionData({ abi: endpointAbi, functionName: 'depositCollateral', args: [subaccountName(), NADO.QUOTE_PRODUCT, DEPOSIT] }));
    found(`a deposit was counted by Nado after ${await until('deposit', (x) => x.exists && x.usdt0 >= before + 199, 600)} seconds`);
  }

  // The bet: sell 0.1 ETH.
  if (Math.abs(a.shortEth) < 0.0005) {
    const b = await nado.book();
    await nado.order(wallet, me, -0.1, b.bid * 0.997, false, a);
    await until('the bet', (x) => Math.abs(x.shortEth - 0.1) < 0.0005, 30);
    found(`an order to sell 0.1 ETH was filled at once: bet ${a.shortEth} ETH, account worth $${a.equityUsd.toFixed(2)}, $${a.untilLiquidationUsd.toFixed(2)} from being closed by force`);
  }

  // Smaller than Nado's smallest order: may a bet be made smaller by that little?
  const tryBuy = async (eth: number, label: string): Promise<boolean> => {
    const b = await nado.book();
    const was = a.shortEth;
    const err = await nado.order(wallet, me, eth, b.ask * 1.003, true, a).then(() => null, (e) => e);
    if (err) {
      found(`${label} ($${(eth * b.ask).toFixed(0)}, reduce-only) is REFUSED${isTooSmall(err) ? ' as too small' : ''}: ${say(err)}`);
      return false;
    }
    await until(label, (x) => Math.abs(x.shortEth - (was - eth)) < 0.0005, 30);
    found(`${label} ($${(eth * b.ask).toFixed(0)}, reduce-only) is ACCEPTED: bet now ${a.shortEth} ETH`);
    return true;
  };
  if (a.shortEth > 0.09) await tryBuy(0.04, 'making the bet smaller by less than the smallest order');
  if (a.shortEth > 0.0005 && !(await tryBuy(a.shortEth, 'ending a bet that is smaller than the smallest order'))) {
    // The bot's way around it: make the bet big enough first, then buy all of it back.
    const b = await nado.book();
    const extra = Math.ceil(((a.minOrderUsd * 1.05) / a.price) / a.sizeStep) * a.sizeStep;
    await nado.order(wallet, me, -extra, b.bid * 0.997, false, a);
    await until('the extra', (x) => x.shortEth > extra, 30);
    await nado.order(wallet, me, a.shortEth, b.ask * 1.003, true, a);
    await until('ending', (x) => Math.abs(x.shortEth) < 0.0005, 30);
    found("the bot's way around it works: sell a little more first, then buy all of it back in one order");
  }

  // The cushion back.
  const free = await nado.withdrawable(me);
  found(`with no bet, Nado lets ${Number(free) / 1e6} USDT0 out; the account holds ${a.usdt0} USDT0 and is worth $${a.equityUsd.toFixed(2)}${a.equityUsd - Number(free) / 1e6 > 1 ? ' (the difference is not settled yet)' : ''}`);
  const walletBefore = await usdt0();
  let asked = free;
  const nonce = await nado.txNonce(me);
  const first = await nado.withdraw(wallet, me, free, nonce).then(() => null, (e) => e);
  if (first) {
    found(`asking for all of it is REFUSED (${say(first)}): the fee comes on top`);
    asked = free - 1_000_000n;
    await nado.withdraw(wallet, me, asked, nonce);
  } else found('asking for all of it is ACCEPTED');
  const counted = await nado.txNonce(me);
  found(`Nado's count of accepted requests went from ${nonce} to ${counted}${counted === nonce + 1 ? ': a refused request does not count, an accepted one does' : ' (the bot expects exactly one more: CHECK)'}`);
  const from = Date.now();
  for (;;) {
    const got = (await usdt0()) - walletBefore;
    if (got > 0n) {
      found(`the withdrawal arrived after ${Math.round((Date.now() - from) / 1000)} seconds: asked for ${Number(asked) / 1e6}, received ${Number(got) / 1e6} USDT0 (${asked === got ? 'the fee was taken on top' : `${Number(asked - got) / 1e6} was kept from the amount`})`);
      break;
    }
    if (Date.now() - from > 60 * 60_000) {
      found('PROBLEM: the withdrawal did not arrive within an hour');
      break;
    }
    await sleep(15_000);
  }
  a = await nado.account(me);
  found(`left on Nado afterwards: ${a.usdt0} USDT0, worth $${a.equityUsd.toFixed(2)}`);
  summary(true);
}

function summary(full: boolean) {
  console.log(`\n=== What the real Nado (test network) said ===\n${findings.map((f) => `- ${f}`).join('\n') || '- nothing yet'}`);
  console.log(full ? '\nThe full journey ran.' : '\nOnly the part that needs no money ran.');
  if (findings.some((f) => /PROBLEM|UNEXPECTED/.test(f))) process.exit(1);
}
main().catch((e) => {
  console.error(e);
  summary(false);
  process.exit(1);
});
