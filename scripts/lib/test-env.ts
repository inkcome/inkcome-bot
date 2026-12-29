// Decides whether the test bot may start: nothing in .env.test may match production's .env.
export const PUBLIC_INK_RPC = 'https://rpc-gel.inkonchain.com';
/** Checked against Telegram too, in case .env is out of date. */
export const PRODUCTION_BOT = 'inkfarm_helper_bot';

type Env = Record<string, string | undefined>;

const YOU_FILL_IN = ['TELEGRAM_BOT_TOKEN', 'PRIVY_APP_ID', 'PRIVY_APP_SECRET'];
const PRODUCTION_KEYS = [...YOU_FILL_IN, 'PRIVY_BOT_SIGNER_PRIVATE_KEY', 'PRIVY_BOT_KEY_QUORUM_ID'];
const value = (env: Env, key: string) => (env[key] ?? '').trim().replace(/\/+$/, '');
/** The token of the main bot and, if there is one, of the dip bot. */
const BOT_TOKENS = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_DIP_BOT_TOKEN'];
/** A bot token is "<bot id>:<secret>". The id stays the same when the token is replaced. */
const botId = (env: Env, key: string) => value(env, key).split(':')[0];
/**
 * The production dip bot's token may only be on Railway, so .env can't always tell. The test dip bot therefore has to
 * have "test" in its username, which the production one must not have.
 */
export const isTestDipBotName = (username: string) => /test/i.test(username);

/** Reasons not to start, or an empty list. Names settings, never their values. */
export function testEnvProblems(test: Env, production: Env): string[] {
  const unknown = PRODUCTION_KEYS.filter((k) => !value(production, k));
  if (unknown.length) return [`.env has no ${unknown.join(', ')}, so the test keys can't be compared with production.`];

  const problems = YOU_FILL_IN.filter((k) => !value(test, k)).map((k) => `${k} is empty in .env.test.`);
  for (const key of Object.keys(test)) {
    const v = value(test, key);
    if (!v || v === PUBLIC_INK_RPC) continue;
    const same = Object.keys(production).find((p) => value(production, p) === v);
    if (same) problems.push(`${key} in .env.test is the same as production's ${same}.`);
  }
  for (const key of BOT_TOKENS) {
    if (botId(test, key) && BOT_TOKENS.some((p) => botId(production, p) === botId(test, key))) problems.push(`${key} in .env.test belongs to a production bot.`);
  }
  if (botId(test, 'TELEGRAM_DIP_BOT_TOKEN') && botId(test, 'TELEGRAM_DIP_BOT_TOKEN') === botId(test, 'TELEGRAM_BOT_TOKEN')) {
    problems.push('TELEGRAM_DIP_BOT_TOKEN in .env.test is the same bot as TELEGRAM_BOT_TOKEN: the dip bot needs a bot of its own.');
  }
  if (!value(test, 'PRIVY_BOT_SIGNER_PRIVATE_KEY') !== !value(test, 'PRIVY_BOT_KEY_QUORUM_ID')) {
    problems.push('PRIVY_BOT_SIGNER_PRIVATE_KEY and PRIVY_BOT_KEY_QUORUM_ID in .env.test must both be set or both be empty.');
  }
  return problems;
}
