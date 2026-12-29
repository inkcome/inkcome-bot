// One-time setup: creates the bot's signing key and registers it with Privy as a key quorum.
// The key owns every user wallet the bot creates. Writes both values into .env.
// Needs PRIVY_APP_ID and PRIVY_APP_SECRET in .env. Run: npm run setup:privy
// (The test bot has its own key in .env.test, created by `npm run test:bot`.)
import 'dotenv/config';
import { createBotKey } from './lib/privy-key.js';

async function main() {
  const { PRIVY_APP_ID, PRIVY_APP_SECRET, PRIVY_BOT_KEY_QUORUM_ID } = process.env;
  if (!PRIVY_APP_ID || !PRIVY_APP_SECRET) throw new Error('Set PRIVY_APP_ID and PRIVY_APP_SECRET in .env first.');
  if (PRIVY_BOT_KEY_QUORUM_ID && !process.argv.includes('--force')) {
    console.error('Setup already ran: PRIVY_BOT_KEY_QUORUM_ID is set in .env.');
    console.error('Running it again creates a NEW key, and the bot loses control of every wallet made with the old one.');
    console.error('If you really mean it: npm run setup:privy -- --force');
    process.exit(1);
  }
  await createBotKey('.env', { appId: PRIVY_APP_ID, appSecret: PRIVY_APP_SECRET });
  console.log(`Done. The bot key and its key quorum ID were written to .env.

Back up .env somewhere safe (e.g. a password manager). If PRIVY_BOT_SIGNER_PRIVATE_KEY is lost,
the bot can no longer control user wallets. If it leaks, whoever has it controls all user funds.`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
