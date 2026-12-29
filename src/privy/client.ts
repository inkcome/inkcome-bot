import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import type { Config } from '../config.js';

let client: PrivyClient | undefined;

export function getPrivy(cfg: Pick<Config, 'PRIVY_APP_ID' | 'PRIVY_APP_SECRET'>): PrivyClient {
  client ??= new PrivyClient({ appId: cfg.PRIVY_APP_ID, appSecret: cfg.PRIVY_APP_SECRET });
  return client;
}

/** Signs requests with the bot's key, which owns every user wallet. */
export function botAuth(cfg: Pick<Config, 'PRIVY_BOT_SIGNER_PRIVATE_KEY'>): AuthorizationContext {
  return { authorization_private_keys: [cfg.PRIVY_BOT_SIGNER_PRIVATE_KEY] };
}
