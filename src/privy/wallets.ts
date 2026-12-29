import { getAddress, type Address } from 'viem';
import type { Config } from '../config.js';
import { botAuth, getPrivy } from './client.js';

/**
 * Gets this Telegram user's wallet, creating it if needed. The wallet is owned by the bot's key quorum,
 * so the bot can sign anything for it (send, swap, export). The Telegram ID is stored as the wallet's
 * external ID, so a retry after a crash finds the same wallet instead of making a second one.
 */
export function getOrCreateWallet(cfg: Config, telegramId: number, walletNo = 1): Promise<{ walletId: string; address: Address }> {
  // The first wallet keeps the name it always had. The extra ones (for dip funds) have their number in it.
  const extra = walletNo > 1;
  return walletFor(cfg, `tg-${telegramId}${extra ? `-${walletNo}` : ''}`, `Telegram ${telegramId}${extra ? `, wallet ${walletNo}` : ''}`);
}

/**
 * The dip fund's wallet. It holds the ETH that waits for a dip and the $INKCOME bought in one. The bot has no command
 * that takes anything out of it.
 */
export function getOrCreateDipFund(cfg: Config): Promise<{ walletId: string; address: Address }> {
  return walletFor(cfg, 'inkcome-dip-fund', 'INKCOME dip fund');
}

async function walletFor(cfg: Config, externalId: string, displayName: string): Promise<{ walletId: string; address: Address }> {
  const privy = getPrivy(cfg);

  for await (const w of privy.wallets().list({ external_id: externalId, chain_type: 'ethereum' })) {
    return { walletId: w.id, address: getAddress(w.address) };
  }

  const w = await privy.wallets().create({
    chain_type: 'ethereum',
    owner_id: cfg.PRIVY_BOT_KEY_QUORUM_ID,
    external_id: externalId,
    display_name: displayName,
    idempotency_key: externalId,
  });
  return { walletId: w.id, address: getAddress(w.address) };
}

/** The wallet's private key, as a 0x-prefixed hex string. */
export async function exportPrivateKey(cfg: Config, walletId: string): Promise<string> {
  const { private_key } = await getPrivy(cfg).wallets().exportPrivateKey(walletId, { authorization_context: botAuth(cfg) });
  return private_key.startsWith('0x') ? private_key : `0x${private_key}`;
}
