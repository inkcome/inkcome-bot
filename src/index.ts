import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { FarmService } from './farm/service.js';
import { createBot, cycleText, failedRoundText } from './bot.js';
import { startScheduler } from './scheduler.js';
import { startWatcher } from './watcher.js';
import { startLpWatcher } from './lp-watcher.js';
import { startDipWatcher } from './dip-watcher.js';
import { createDipBot, routeMessages, runDipBot } from './dip-bot.js';
import { applyPendingRestore, sendBackup, startBackups } from './backup.js';

const cfg = loadConfig();

// On Railway, the database must live on the persistent volume, or every deploy would start from an empty database
// and lose all users' wallet links, strategies and referrals. Refuse to start instead.
if (process.env.RAILWAY_ENVIRONMENT) {
  const mount = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (!mount) {
    throw new Error('No Railway volume is attached. Add a volume (e.g. mounted at /data) and set DATABASE_PATH=/data/farm-bot.db.');
  }
  if (!resolve(cfg.DATABASE_PATH).startsWith(resolve(mount) + '/')) {
    throw new Error(`DATABASE_PATH (${cfg.DATABASE_PATH}) is not on the Railway volume (${mount}). Set DATABASE_PATH=${mount}/farm-bot.db.`);
  }
}

const restored = applyPendingRestore(cfg.DATABASE_PATH);
const db = new Db(cfg.DATABASE_PATH);
const farm = new FarmService(cfg, db);

let shuttingDown = false;
/** Set when the dip bot starts, which is after everything else: a shutdown can come before that. */
let stopDipBot: () => Promise<void> = async () => {};
/** Stops taking new work, lets any running round or withdrawal finish, then exits. */
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${reason}: stopping the scheduler and waiting for running rounds to finish…`);
  stopScheduler();
  stopWatcher();
  stopLpWatcher();
  stopDipWatcher();
  stopBackups();
  await Promise.all([bot.stop().catch(() => {}), stopDipBot()]);
  const finished = await farm.idle(80_000);
  if (!finished) console.warn('[shutdown] a round was still running after 80s; exiting anyway (it will be retried next round).');
  // The lock is released just before the user is told the result.
  await Promise.race([Promise.all([messagesSent(), dipBot?.finished()]), new Promise((r) => setTimeout(r, 5_000))]);
  db.close();
  process.exit(0);
}

const { bot, notify, alerts, lpEvent, hedgeEvent, dipEvent, finished: messagesSent } = createBot(cfg, db, farm, { restart: () => shutdown('restore requested') });

// The second Telegram bot, only for dip funds. Two bots can't share one token: then only the main one runs.
const dipToken = cfg.TELEGRAM_DIP_BOT_TOKEN;
if (dipToken && dipToken === cfg.TELEGRAM_BOT_TOKEN) console.error('[dip-bot] TELEGRAM_DIP_BOT_TOKEN is the main bot\'s token: the dip bot stays off. Make a second bot with @BotFather.');
const dipBot = dipToken && dipToken !== cfg.TELEGRAM_BOT_TOKEN ? createDipBot(cfg, db, farm, dipToken) : null;
const tell = routeMessages(db, { deposit: alerts.deposit, dipEvent }, dipBot);

const stopScheduler = startScheduler({
  db,
  farm,
  tickSeconds: cfg.SCHEDULER_TICK_SECONDS,
  onResult: async (tgId, res) => notify(tgId, cycleText(res, await farm.prices())),
  onError: async (tgId, err) => notify(tgId, failedRoundText(err, await farm.prices())),
  onLowBalance: alerts.lowBalance,
});

const stopWatcher = startWatcher({ db, farm, onDeposit: tell.deposit, onReport: alerts.report });

const stopLpWatcher = startLpWatcher({ farm, onEvent: lpEvent, onHedgeEvent: hedgeEvent });

// Off: the bot notes no prices, never trades and never makes the fund's wallet.
const stopDipWatcher = cfg.DIP_ENABLED === 'off' ? () => {} : startDipWatcher({ farm, onEvent: tell.dipEvent, everySeconds: cfg.SCHEDULER_TICK_SECONDS });

const stopBackups = cfg.ADMIN_TELEGRAM_ID ? startBackups(db, bot, cfg.ADMIN_TELEGRAM_ID, cfg.BACKUP_EVERY_HOURS) : () => {};

await bot.api.setMyCommands([
  { command: 'menu', description: 'Main menu' },
  { command: 'wallet', description: 'Balances and deposit address' },
  { command: 'withdraw', description: 'Send funds to any address' },
  { command: 'export', description: 'Show your private key' },
  { command: 'strategy', description: 'Choose what the bot does' },
  { command: 'farm', description: 'Start airdrop farming' },
  { command: 'pause', description: 'Stop airdrop farming' },
  { command: 'run', description: 'Run one round now' },
  ...(cfg.LP_ENABLED === 'on' ? [{ command: 'yield', description: 'Yield farming with your ETH' }] : []),
  ...(cfg.HOOK_ENABLED === 'on' ? [{ command: 'hook', description: "INKCOME's hook and what it has paid" }] : []),
  ...(cfg.DIP_ENABLED === 'on' ? [{ command: 'dip', description: 'Dip funds: buy dips of any Ink coin' }] : []),
  { command: 'points', description: 'Your Ink Points and rewards' },
  { command: 'report', description: 'Your last 7 days' },
  { command: 'history', description: 'Recent transactions' },
  { command: 'referrals', description: 'Invite friends, earn fees' },
  { command: 'tips', description: 'Ink airdrop tips' },
  { command: 'help', description: 'Commands' },
]);

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

console.log(`Bot starting${cfg.DRY_RUN ? ' in DRY_RUN mode (no transactions are sent)' : ''}…`);
console.log(`Database: ${cfg.DATABASE_PATH} (${db.userCount()} users)${restored ? ', just restored from a backup' : ''}`);
console.log(cfg.feeAddress ? `Swap fee ${cfg.SWAP_FEE_PERCENT}% to ${cfg.feeAddress}, referrers get ${cfg.REFERRAL_SHARE_PERCENT}%` : 'Swap fees are OFF (FEE_ADDRESS not set)');
console.log(`Yield farming: new deposits ${cfg.LP_ENABLED === 'admin' ? 'for the admin only' : cfg.LP_ENABLED}, ${db.currentLps().length} open position(s)`);
console.log(`Price protection: ${cfg.HEDGE_ENABLED === 'admin' ? 'for the admin only' : cfg.HEDGE_ENABLED}, ${db.currentHedges().length} in use`);
console.log(`INKCOME hook: ${cfg.HOOK_ENABLED === 'admin' ? 'for the admin only' : cfg.HOOK_ENABLED}`);
console.log(cfg.DIP_ENABLED === 'off' ? 'Dip fund: off' : `Dip fund: working${cfg.DIP_ENABLED === 'admin' ? ', shown to the admin only' : ''}. A dip is ${cfg.DIP_PERCENT}% under the ${cfg.DIP_AVERAGE_DAYS}-day average; at most ${cfg.DIP_MAX_BUY_ETH} ETH per purchase; sold at +${cfg.DIP_SELL_AT_PERCENT}%; crash stop ${cfg.DIP_CRASH_STOP_PERCENT >= 100 ? 'off' : `at ${cfg.DIP_CRASH_STOP_PERCENT}%`}`);
console.log(`Users' dip funds: ${cfg.DIP_ENABLED === 'off' ? 'not trading' : cfg.DIP_ENABLED === 'admin' ? 'the admin can open them' : 'everyone can open them'}, ${db.openDipFunds().length} open; fee ${cfg.DIP_FEE_PERCENT}% per trade, at most ${cfg.DIP_MAX_FUND_ETH} ETH per fund and ${cfg.DIP_MAX_FUNDS} funds per wallet; extra wallets ${cfg.DIP_WALLETS === 'admin' ? 'for the admin only' : cfg.DIP_WALLETS}, at most ${cfg.DIP_MAX_WALLETS} per person`);
if (cfg.DIP_ENABLED !== 'off' && !cfg.ADMIN_TELEGRAM_ID) console.warn('Dip fund: ADMIN_TELEGRAM_ID is not set, so nobody is told about its purchases, sales and failures.');
console.log(cfg.ADMIN_TELEGRAM_ID ? `Backups to admin ${cfg.ADMIN_TELEGRAM_ID} every ${cfg.BACKUP_EVERY_HOURS}h` : 'Backups are OFF (ADMIN_TELEGRAM_ID not set)');

if (cfg.ADMIN_TELEGRAM_ID && restored) {
  await sendBackup(db, bot, cfg.ADMIN_TELEGRAM_ID, 'right after restore').catch((err) => console.error('[backup]', err));
}
if (dipBot && !shuttingDown) stopDipBot = runDipBot(dipBot.bot, undefined, cfg.DIP_WALLETS === 'on' && cfg.DIP_ENABLED === 'on');
if (!dipBot) console.log('Dip bot: off (TELEGRAM_DIP_BOT_TOKEN not set)');
await bot.start({ onStart: (me) => console.log(`Running as @${me.username}`) });
