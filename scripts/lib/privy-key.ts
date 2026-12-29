import { readFileSync, writeFileSync } from 'node:fs';
import { PrivyClient, generateP256KeyPair } from '@privy-io/node';

function setEnvValues(envPath: string, values: Record<string, string>) {
  let text = readFileSync(envPath, 'utf8');
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, () => line) : `${text.trimEnd()}\n${line}\n`;
  }
  writeFileSync(envPath, text, { mode: 0o600 });
}

/** Creates a new bot signing key, registers it with the Privy app as a key quorum, and writes both into `envPath`. */
export async function createBotKey(envPath: string, app: { appId: string; appSecret: string }) {
  const key = await generateP256KeyPair();
  const quorum = await new PrivyClient(app).keyQuorums().create({ public_keys: [key.publicKey], authorization_threshold: 1, display_name: 'ink-farm bot' });
  const values = { PRIVY_BOT_SIGNER_PRIVATE_KEY: key.privateKey, PRIVY_BOT_KEY_QUORUM_ID: quorum.id };
  setEnvValues(envPath, values);
  return values;
}
