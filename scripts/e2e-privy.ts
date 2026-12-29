// The end-to-end journey (scripts/e2e-test.ts) signed by real Privy wallets instead of a throwaway key: the user's
// wallet and the dip fund's wallet come from the TEST bot's Privy app (.env.test). Still a local fork of Ink with fake
// money, and no Telegram. It refuses to run with any production key, by the same check as the test bot.
// Run: FORK_RPC_URL=http://127.0.0.1:8545 npx tsx scripts/e2e-privy.ts (start anvil first; needs a filled-in .env.test)
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'dotenv';
import { testEnvProblems } from './lib/test-env.js';

const ROOT = resolve(import.meta.dirname, '..');
const TEST_ENV = resolve(ROOT, '.env.test');

function stop(message: string): never {
  console.error(`\nNot started.\n${message}\n`);
  process.exit(1);
}

if (!existsSync(TEST_ENV) || !existsSync(resolve(ROOT, '.env'))) stop("It needs .env.test (the test bot's keys) and .env (to check that none of them is production's).");
const test = parse(readFileSync(TEST_ENV));
const production = parse(readFileSync(resolve(ROOT, '.env')));
const problems = testEnvProblems(test, production);
if (problems.length) stop(problems.map((p) => `  • ${p}`).join('\n'));
if (!test.PRIVY_BOT_KEY_QUORUM_ID) stop('Run `npm run test:bot` once first: it creates the signing key for the test wallets.');
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(process.env.FORK_RPC_URL ?? '')) stop('Set FORK_RPC_URL to a local anvil fork, for example http://127.0.0.1:8545.');

// The bot's settings come from .env.test alone. dotenv would fill any gap from .env, so it's pointed at .env.test.
for (const key of Object.keys(production)) delete process.env[key];
Object.assign(process.env, {
  DOTENV_PATH: TEST_ENV,
  DOTENV_QUIET: 'true',
  TELEGRAM_BOT_TOKEN: test.TELEGRAM_BOT_TOKEN, // never used: Telegram is a stand-in here
  PRIVY_APP_ID: test.PRIVY_APP_ID,
  PRIVY_APP_SECRET: test.PRIVY_APP_SECRET,
  PRIVY_BOT_SIGNER_PRIVATE_KEY: test.PRIVY_BOT_SIGNER_PRIVATE_KEY,
  PRIVY_BOT_KEY_QUORUM_ID: test.PRIVY_BOT_KEY_QUORUM_ID,
  E2E_PRIVY: 'test',
});
const { loadConfig } = await import('../src/config.js');
if (loadConfig().PRIVY_APP_ID !== test.PRIVY_APP_ID || loadConfig().PRIVY_APP_ID === production.PRIVY_APP_ID) stop('The settings that were picked up are not from .env.test.');
await import('./e2e-test.js');
