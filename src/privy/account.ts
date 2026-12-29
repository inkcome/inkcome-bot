import { createWalletClient, http, type Address } from 'viem';
import { ink } from 'viem/chains';
import { createViemAccount } from '@privy-io/node/viem';
import type { Config } from '../config.js';
import type { FarmWalletClient } from '../farm/types.js';
import { botAuth, getPrivy } from './client.js';

/** A viem wallet client that signs through Privy as the bot signer and broadcasts through our own RPC. */
export function privyWalletClient(cfg: Config, walletId: string, address: Address): FarmWalletClient {
  const account = createViemAccount(getPrivy(cfg), { walletId, address, authorizationContext: botAuth(cfg) });
  return createWalletClient({ account, chain: ink, transport: http(cfg.INK_RPC_URL) }) as FarmWalletClient;
}
