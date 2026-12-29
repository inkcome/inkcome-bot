// Checks the Privy setup end to end without spending anything: gets a test wallet (Telegram id 0),
// signs a transaction without broadcasting it, signs an order and a withdrawal for Nado without sending them
// (price protection needs such signatures), and confirms an exported key controls the same address.
// Run: npm run privy:smoke
import { privateKeyToAccount } from 'viem/accounts';
import { parseEther, verifyTypedData } from 'viem';
import { loadConfig } from '../src/config.js';
import { getOrCreateWallet, exportPrivateKey } from '../src/privy/wallets.js';
import { privyWalletClient } from '../src/privy/account.js';
import { appendix, NADO, orderNonce, orderTypedData, signTyped, subaccountOf, withdrawTypedData } from '../src/nado/client.js';

async function main() {
  const cfg = loadConfig();
  const a = await getOrCreateWallet(cfg, 0);
  const b = await getOrCreateWallet(cfg, 0);
  console.log(`${a.walletId === b.walletId ? 'OK  ' : 'FAIL'} same wallet returned twice for one Telegram id (${a.address})`);

  const wallet = privyWalletClient(cfg, a.walletId, a.address);
  const signed = await wallet.account.signTransaction!({
    type: 'eip1559', chainId: 57073, nonce: 0, to: a.address, value: parseEther('0.0001'),
    gas: 21_000n, maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000n,
  });
  console.log(`${signed.startsWith('0x02') ? 'OK  ' : 'FAIL'} signed a transaction through Privy (not broadcast)`);

  // Nado takes orders and withdrawals as signed typed data (EIP-712), not as transactions. Nothing is sent to Nado here.
  // A sell order on purpose: its amount is negative, which the Privy library refuses unless it is written as text.
  const order = orderTypedData(NADO.ETH_PERP, { sender: subaccountOf(a.address), priceX18: 1500n * 10n ** 18n, amount: -(10n ** 17n), expiration: 4294967295n, nonce: orderNonce(Date.now()), appendix: appendix(true) });
  const withdrawal = withdrawTypedData({ sender: subaccountOf(a.address), productId: NADO.QUOTE_PRODUCT, amount: 1_000_000n, nonce: 0n });
  const orderOk = await verifyTypedData({ address: a.address, ...order, signature: await signTyped(wallet, order) });
  const withdrawalOk = await verifyTypedData({ address: a.address, ...withdrawal, signature: await signTyped(wallet, withdrawal) });
  console.log(`${orderOk && withdrawalOk ? 'OK  ' : 'FAIL'} signed an order and a withdrawal for Nado through Privy, and the signatures are the wallet's (not sent)`);
  if (!orderOk || !withdrawalOk) process.exitCode = 1;

  const key = await exportPrivateKey(cfg, a.walletId);
  const derived = privateKeyToAccount(key as `0x${string}`).address;
  console.log(`${derived === a.address ? 'OK  ' : 'FAIL'} exported key controls the wallet address (key not printed)`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
