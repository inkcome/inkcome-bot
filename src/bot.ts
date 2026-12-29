import { Bot, InlineKeyboard, type Context } from 'grammy';
import { formatEther } from 'viem';
import type { Config } from './config.js';
import type { Db, UserRow } from './db.js';
import { addressUrl, txUrl } from './chain/addresses.js';
import { PRESETS, presetOf, type PresetName, type Strategy, type TxResult } from './farm/types.js';
import { errorText, RoundFailedError, type Deposit, type DipEvent, type FarmService, type HedgeEvent, type LpEvent, type PointsSummary, type WeeklyReport } from './farm/service.js';
import { MIN_CLAIM_USDC } from './farm/rewards.js';
import { swapIntervalMs, type CycleResult } from './farm/runner.js';
import { checkBackupFile, sendBackup, stageRestore } from './backup.js';
import type { UsdPrices } from './chain/price.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';
import { registerBroadcast } from './announcement.js';
import { lpEventText, registerLpScreens } from './lp-screens.js';
import { hedgeEventText, registerHedgeScreens } from './hedge-screens.js';
import { registerHookScreens } from './hook-screens.js';
import { dipEventText, registerDipScreens } from './dip-screens.js';
import { registerDipFundScreens, dipDepositText } from './dip-fund-screens.js';
import type { Portfolio } from './farm/types.js';
import { createUser, isCreating, lpWorth, portfolioUsd, registerWalletScreens, stableToUsd, usdc, walletLine } from './wallet-screens.js';


const RISK = `⚠️ There is no guarantee of an INK airdrop: Ink hasn't published its rules and says it will filter out sybil farming. Swaps cost fees, and DeFi apps carry smart-contract risk. Only deposit what you can afford to lose.`;

const TIPS = `📚 <b>Ink airdrop tips</b> (from public Ink guides, Dec 2026)
INK launches in Q1 2027. Nothing is guaranteed, but these are the main paths:

<b>What this bot does for you</b>
• Tydro: supplying ETH and USDC earns Ink Points, and USDC also earns USDC rewards. The bot claims both for you; see 🏆 Points.
• Daily GM on Ink's official GM app, plus swaps on Uniswap and Velodrome.

<b>Do these yourself</b>
• <b>Kraken Pro points:</b> trading, holding and staking on Kraken Pro earn weekly points. API trading doesn't count, so no bot can do this for you.
• <b>Ink dashboard:</b> export your key (🔑), import it into MetaMask or Rabby, and connect at inkonchain.com/dashboard to track points.
• <b>Optional extras:</b> an INKSCORE NFT, a .ink domain (ZNS), and Guild or Layer3 quests. These are unconfirmed and some cost money.
• <b>Nado:</b> its points program ended on Nov 13; watch for new incentives.

<b>Supply USDC:</b> send native USDC on Ink (not USDC.e) to your wallet, and the bot supplies it on Tydro.

Don't spread activity over many wallets. Ink says it will filter out sybil farming.`;

const HELP = `<b>Commands</b>
/menu – main menu
/wallet – balances and deposit address
/withdraw – send funds to any address
/export – show your private key
/strategy – choose what the bot does
/farm · /pause – start or stop airdrop farming
/run – run one airdrop farming round now
/points – your Ink Points and rewards
/report – your last 7 days
/history – recent transactions
/referrals – your invite link and earnings
/tips – Ink airdrop tips`;

export function createBot(cfg: Config, db: Db, farm: FarmService, opts: { restart: () => Promise<void> }) {
  const bot = new Bot(cfg.TELEGRAM_BOT_TOKEN);

  // Private chats only: wallets are personal.
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== 'private') return;
    // Someone who came through the dip bot and now writes here can get messages from this bot too.
    if (ctx.from && !db.isOn(ctx.from.id, 'main')) db.markOn(ctx.from.id, 'main');
    await next();
  });

  const send = (ctx: Context, html: string, extra: Parameters<Context['reply']>[1] = {}) =>
    ctx.reply(html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });

  const userOrPrompt = async (ctx: Context): Promise<UserRow | null> => {
    const u = ctx.from ? db.getUser(ctx.from.id) : null;
    if (!u) await send(ctx, 'You don\'t have a wallet yet. Send /start to create one.');
    return u;
  };

  /**
   * grammY handles one update at a time, for all users together. So anything that waits for transactions runs next to
   * it: otherwise one user's position or withdrawal would freeze everyone's buttons.
   */
  const running = new Set<Promise<unknown>>();
  const background = (fn: () => Promise<unknown>): void => {
    const p: Promise<unknown> = fn().catch((err) => console.error('[bot]', err)).finally(() => running.delete(p));
    running.add(p);
  };

  // ---------- Main menu ----------

  const menuKb = (u: UserRow) => {
    const kb = new InlineKeyboard()
      .text('🔄 Refresh', 'm:refresh').text('⚙️ Strategy', 'm:strategy').row()
      .text(u.active ? '⏸ Pause airdrop farming' : '▶️ Start airdrop farming', u.active ? 'm:pause' : 'm:farm').row()
      .text('⚡ Run now', 'm:run');
    if (farm.lpAllowed(u.tgId) || db.currentLp(u.tgId)) kb.text('💧 Yield farming', 'm:lp');
    kb.row()
      .text('🏆 Points', 'm:points').text('📊 My week', 'm:report').row()
      .text('📤 Withdraw', 'm:withdraw').text('🔑 Export key', 'm:export').row()
      .text('📜 History', 'm:history').text('🎁 Referrals', 'm:ref').row()
      .text('📚 Ink tips', 'm:tips');
    if (farm.hookAllowed(u.tgId)) kb.text('🪝 INKCOME hook', 'm:hook');
    if (farm.dipAllowed(u.tgId) || farm.dipFunds(u.tgId).length) kb.row().text('📉 Dip funds', 'm:dip');
    return kb;
  };

  const walletCard = async (u: UserRow) => {
    const [p, prices, lp] = await Promise.all([farm.portfolio(u), farm.prices(), lpWorth(farm, u)]);
    const funds = farm.dipFunds(u.tgId);
    const dip = funds.length ? { funds: funds.length, waitingWei: funds.reduce((a, f) => a + f.cashWei, 0n) } : undefined;
    return renderWalletCard({ lpWei: lp, dip, address: u.address, active: u.active, dryRun: cfg.DRY_RUN, portfolio: p, prices, totals: db.totals(u.tgId) });
  };

  const showMenu = async (ctx: Context, u: UserRow) => send(ctx, await walletCard(u), { reply_markup: menuKb(u) });

  bot.command('start', async (ctx) => {
    const id = ctx.from!.id;
    const existing = db.getUser(id);
    if (existing) return showMenu(ctx, existing);
    if (isCreating(id)) return;
    try {
      await send(ctx, 'Creating your Ink wallet…');
      const made = await createUser({ cfg, db, bot }, id, typeof ctx.match === 'string' ? ctx.match : '', 'main');
      if (!made) return;
      const { address } = made;
      await send(
        ctx,
        `✅ <b>Wallet created</b>

<b>Deposit ETH on the Ink network</b> (chain 57073) to:
${code(address)}
Use the official bridge (inkonchain.com/bridge) or withdraw to Ink from an exchange that supports it. Funds sent on another network can be lost.

Then press <b>Start airdrop farming</b>. The bot supplies ETH on Tydro and swaps on Uniswap on your schedule (see ⚙️ Strategy).

${feeLine(cfg)}

${RISK}`,
      );
      // Known starting balances, so the first deposit gets a message.
      await farm.rememberBalances(id);
      await showMenu(ctx, db.getUser(id)!);
    } catch (err) {
      console.error('[start]', err);
      await send(ctx, `Couldn't create your wallet: ${esc(errorText(err))}\nPlease send /start again in a moment.`);
    }
  });

  bot.command(['menu', 'wallet'], async (ctx) => {
    const u = await userOrPrompt(ctx);
    if (u) await showMenu(ctx, u);
  });

  bot.command('help', (ctx) => send(ctx, HELP));
  bot.command('tips', (ctx) => send(ctx, TIPS));
  bot.callbackQuery('m:tips', async (ctx) => {
    await ctx.answerCallbackQuery();
    await send(ctx, TIPS);
  });

  bot.callbackQuery('m:refresh', async (ctx) => {
    await ctx.answerCallbackQuery();
    const u = db.getUser(ctx.from.id);
    if (!u) return;
    await ctx.editMessageText(await walletCard(u), { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: menuKb(u) }).catch(() => {});
  });

  bot.callbackQuery('m:help', async (ctx) => {
    await ctx.answerCallbackQuery();
    await send(ctx, HELP);
  });

  // ---------- Strategy ----------

  const strategyText = (s: Strategy, tgId: number) => `⚙️ <b>Strategy: ${presetLabel(s)}</b>
• Tydro ETH: ${s.tydro ? `on, keep ${s.tydroTargetPct}% of your ETH supplied` : 'off'}
• Tydro USDC: ${s.tydroStables ? 'on, any native USDC you deposit gets supplied' : 'off'}
• Tydro rewards: ${s.claimRewards ? 'claimed for you when enough is waiting' : 'not claimed'}
• Daily GM: ${s.dailyGm ? 'on, once a day on Ink\'s GM app' : 'off'}
• Swaps: ${s.swapsPerWeek === 0 ? 'off' : `${s.swapsPerWeek}× per week, ${s.swapPct}% of free ETH, alternating Uniswap and Velodrome, swapped back next time`}${s.swapsPerWeek > 0 && farm.hookAllowed(tgId) ? "\n• INKCOME hook: a swap that would go to Velodrome goes through INKCOME's hook when that gives at least as good a rate. It is then not cut down to Velodrome's small size. See 🪝 in /menu." : ''}
• ${eth(cfg.gasReserveWei)} ETH is always kept for gas.

<i>Tydro is the main Ink Points source. Swaps cost fees, so keep them modest.</i>
${feeLine(cfg)}${farm.hookAllowed(tgId) ? `\n🪝 Swaps through INKCOME's hook pay 0.2% to INKCOME's dip fund${cfg.swapFeePpm > 0n ? ' instead of the platform fee' : ''}.` : ''}`;

  const presetKb = (s: Strategy) => {
    const current = presetOf(s);
    const kb = new InlineKeyboard();
    for (const name of Object.keys(PRESETS) as PresetName[]) kb.text(`${current === name ? '✅ ' : ''}${PRESET_LABELS[name]}`, `ps:${name}`);
    return kb.row().text('🔧 Customize', 'ps:custom');
  };

  const PRESET_HELP = `

<b>Pick a style</b>
🛡 Conservative: 90% on Tydro, no swaps, lowest costs
⚖️ Balanced: 75% on Tydro, 2 swaps a week
🔥 Active: 50% on Tydro, 4 bigger swaps a week, highest costs`;

  const strategyKb = (s: Strategy) => {
    const mark = (on: boolean, label: string) => (on ? `✅ ${label}` : label);
    const kb = new InlineKeyboard()
      .text(s.tydro ? '✅ Tydro ETH' : 'Tydro ETH: off', 'st:tydro')
      .text(s.tydroStables ? '✅ Tydro USDC' : 'Tydro USDC: off', 'st:stables')
      .row()
      .text(s.claimRewards ? '✅ Claim rewards' : 'Claim rewards: off', 'st:claim')
      .text(s.dailyGm ? '✅ Daily GM' : 'Daily GM: off', 'st:gm').row();
    for (const v of [50, 75, 90]) kb.text(mark(s.tydroTargetPct === v, `Tydro ${v}%`), `st:pct:${v}`);
    kb.row();
    for (const v of [0, 1, 2, 4]) kb.text(mark(s.swapsPerWeek === v, v === 0 ? 'No swaps' : `${v}/wk`), `st:swaps:${v}`);
    kb.row();
    for (const v of [5, 10, 20]) kb.text(mark(s.swapPct === v, `Swap ${v}%`), `st:size:${v}`);
    kb.row().text('⬅️ Back to styles', 'ps:back');
    return kb;
  };

  const showStrategy = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (u) await send(ctx, strategyText(u.strategy, u.tgId) + PRESET_HELP, { reply_markup: presetKb(u.strategy) });
  };
  bot.command('strategy', showStrategy);
  bot.callbackQuery('m:strategy', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showStrategy(ctx);
  });

  bot.callbackQuery(/^ps:(conservative|balanced|active|custom|back)$/, async (ctx) => {
    const u = db.getUser(ctx.from.id);
    if (!u) return ctx.answerCallbackQuery({ text: 'Send /start first.' });
    const choice = ctx.match[1] as PresetName | 'custom' | 'back';
    let s = u.strategy;
    if (choice !== 'custom' && choice !== 'back') {
      s = { ...PRESETS[choice] };
      db.setStrategy(u.tgId, s);
    }
    await ctx.answerCallbackQuery(choice === 'custom' || choice === 'back' ? undefined : { text: `${PRESET_LABELS[choice]} saved` });
    const custom = choice === 'custom';
    await ctx.editMessageText(custom ? strategyText(s, u.tgId) : strategyText(s, u.tgId) + PRESET_HELP, { parse_mode: 'HTML', reply_markup: custom ? strategyKb(s) : presetKb(s) }).catch(() => {});
  });

  bot.callbackQuery(/^st:(tydro|stables|claim|gm|pct|swaps|size)(?::(\d+))?$/, async (ctx) => {
    const u = db.getUser(ctx.from.id);
    if (!u) return ctx.answerCallbackQuery({ text: 'Send /start first.' });
    const [, key, raw] = ctx.match;
    const v = Number(raw);
    const s: Strategy = { ...u.strategy };
    if (key === 'tydro') s.tydro = !s.tydro;
    if (key === 'stables') s.tydroStables = !s.tydroStables;
    if (key === 'claim') s.claimRewards = !s.claimRewards;
    if (key === 'gm') s.dailyGm = !s.dailyGm;
    if (key === 'pct' && [50, 75, 90].includes(v)) s.tydroTargetPct = v;
    if (key === 'swaps' && [0, 1, 2, 4].includes(v)) s.swapsPerWeek = v;
    if (key === 'size' && [5, 10, 20].includes(v)) s.swapPct = v;
    db.setStrategy(u.tgId, s);
    await ctx.answerCallbackQuery({ text: 'Saved' });
    await ctx.editMessageText(strategyText(s, u.tgId), { parse_mode: 'HTML', reply_markup: strategyKb(s) }).catch(() => {});
  });

  // ---------- Farming ----------

  const startFarming = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    const p = await farm.portfolio(u);
    // ETH that belongs to the user's dip funds is not there for farming.
    const reserved = farm.reservedWei(u.tgId);
    if (p.eth + p.tydroWeth <= reserved) {
      return send(ctx, reserved > cfg.gasReserveWei
        ? `Airdrop farming needs ETH of its own. ${eth(reserved - cfg.gasReserveWei)} ETH in your wallet belongs to your dip funds and ${eth(cfg.gasReserveWei)} ETH is kept for gas. Deposit more ETH on Ink, or take ETH out of a dip fund:\n${code(u.address)}`
        : `Deposit more than ${eth(cfg.gasReserveWei)} ETH on Ink first:\n${code(u.address)}`);
    }
    db.setActive(u.tgId, true);
    db.setLowAlerted(u.tgId, null);
    const ms = swapIntervalMs(u.strategy);
    const every = Number.isFinite(ms) ? `about every ${Math.round(ms / 3_600_000)} hours` : 'never (swaps are off)';
    await send(ctx, `🟢 Airdrop farming is on. The first round runs within a few minutes; swaps then run ${every}. I'll message you after each round.`);
  };
  const pauseFarming = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    db.setActive(u.tgId, false);
    const lp = db.currentLp(u.tgId) ? '\n\n💧 Your yield farming position is separate and keeps running. You can close it under 💧 Yield farming.' : '';
    await send(ctx, `⏸ Airdrop farming paused. Your funds stay where they are.${lp}`);
  };
  const runNow = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    await send(ctx, '⚡ Running one round now…');
    background(async () => {
      try {
        const res = await farm.runUser(u, true);
        await send(ctx, cycleText(res, await farm.prices()) || 'Nothing to do.');
      } catch (err) {
        await send(ctx, failedRoundText(err, await farm.prices()));
      }
    });
  };
  bot.command(['farm', 'resume'], startFarming);
  bot.command('pause', pauseFarming);
  bot.command('run', runNow);
  for (const [data, fn] of [['m:farm', startFarming], ['m:pause', pauseFarming], ['m:run', runNow]] as const) {
    bot.callbackQuery(data, async (ctx) => {
      await ctx.answerCallbackQuery();
      await fn(ctx);
    });
  }

  // ---------- Points and weekly report ----------

  const showPoints = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    try {
      await send(ctx, pointsText(await farm.points(u), u.strategy.claimRewards));
    } catch (err) {
      console.error('[points]', err);
      await send(ctx, "Your points can't be read right now. They keep growing in the meantime; please try again in a few minutes.");
    }
  };
  const showReport = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    const [report, prices] = await Promise.all([farm.weeklyReport(u), farm.prices()]);
    await send(ctx, reportText(report, prices));
  };
  bot.command('points', showPoints);
  bot.command('report', showReport);
  for (const [data, fn] of [['m:points', showPoints], ['m:report', showReport]] as const) {
    bot.callbackQuery(data, async (ctx) => {
      await ctx.answerCallbackQuery();
      await fn(ctx);
    });
  }

  const showHistory = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    const runs = db.recentRuns(u.tgId, 10);
    if (!runs.length) return send(ctx, 'No transactions yet.');
    const lines = runs.map((r) => {
      const when = new Date(r.createdAt).toISOString().slice(5, 16).replace('T', ' ');
      if (r.status === 'error') return `❌ ${when} ${esc(r.action)}: ${esc(r.error ?? '')}`;
      if (r.status === 'dry-run') return `🧪 ${when} ${esc(r.action)} (simulated)`;
      return `✅ ${when} <a href="${txUrl(r.txHash!)}">${esc(r.action)}</a>`;
    });
    await send(ctx, `📜 <b>Recent activity</b> (UTC)\n${lines.join('\n')}`);
  };
  bot.command('history', showHistory);
  bot.callbackQuery('m:history', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showHistory(ctx);
  });

  registerLpScreens(bot, { cfg, farm, userOrPrompt, send, txLines, background });
  registerHedgeScreens(bot, { cfg, farm, userOrPrompt, send, txLines, background });
  /** Set once the dip fund screens exist: ends a fund the user was in the middle of opening. */
  let cancelDipFlow: (tgId: number) => void = () => {};
  const wallet = registerWalletScreens(bot, {
    cfg, db, farm, face: 'main', shareText: 'I farm the INK airdrop on Ink automatically with this Telegram bot:', userOrPrompt, send, txLines, background,
    cancelOther: (tgId) => cancelDipFlow(tgId),
  });

  // ---------- Admin: backups and restore (only ADMIN_TELEGRAM_ID; silent for everyone else) ----------

  const isAdmin = (ctx: Context) => cfg.ADMIN_TELEGRAM_ID !== undefined && ctx.from?.id === cfg.ADMIN_TELEGRAM_ID;

  bot.command('backup', async (ctx, next) => {
    if (!isAdmin(ctx)) return next();
    try {
      await sendBackup(db, bot, cfg.ADMIN_TELEGRAM_ID!, 'requested');
    } catch (err) {
      await send(ctx, `Backup failed: ${esc(errorText(err))}`);
    }
  });

  bot.on('message:document', async (ctx, next) => {
    if (!isAdmin(ctx) || ctx.message.caption?.trim() !== '/restore') return next();
    const existing = db.userCount();
    if (existing > 0) {
      return send(ctx, `Restore refused: this database already has ${existing} user(s), and restoring would overwrite them. Restore only works on a fresh, empty database.`);
    }
    try {
      const file = await ctx.getFile();
      if (!file.file_path) throw new Error('Telegram did not provide the file.');
      const res = await fetch(`https://api.telegram.org/file/bot${cfg.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
      if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const users = checkBackupFile(bytes);
      stageRestore(cfg.DATABASE_PATH, bytes);
      await send(ctx, `✅ Backup checked: ${users} user(s). Restarting to load it… Send /menu in a minute.${process.env.RAILWAY_ENVIRONMENT ? '' : '\n(Not on Railway: start the bot again yourself with npm start.)'}`);
      await opts.restart();
    } catch (err) {
      await send(ctx, `Restore failed: ${esc(errorText(err))}`);
    }
  });

  bot.catch((err) => console.error('[bot]', err.error));

  const notify = async (tgId: number, html: string, reply_markup?: InlineKeyboard) => {
    await bot.api.sendMessage(tgId, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup });
  };

  registerBroadcast(bot, { cfg, db, isAdmin, send, notify, background });
  registerHookScreens(bot, { cfg, farm, isAdmin, send });
  registerDipScreens(bot, { cfg, farm, isAdmin, send });
  cancelDipFlow = registerDipFundScreens(bot, { cfg, db, farm, userOrPrompt, send, txLines, background, cancelOther: wallet.cancel }).cancel;

  /** Messages the bot sends by itself, outside a chat command. */
  const alerts = {
    deposit: async (d: Deposit) => d.user.walletNo > 1
      // An extra wallet, when the dip bot can't tell of it: only for dip funds, so no word about farming.
      ? notify(d.user.personTg, walletLine(db, d.user.tgId) + dipDepositText(d, await farm.prices()), new InlineKeyboard().text('👛 Wallets', 'w:list'))
      : notify(d.user.tgId, depositText(d, cfg.gasReserveWei, await farm.prices()), d.user.active ? undefined : new InlineKeyboard().text('▶️ Start airdrop farming', 'm:farm')),
    lowBalance: async (u: UserRow) => notify(u.tgId, lowBalanceText(u.address, await farm.portfolio(u), cfg.gasReserveWei, db.dipReservedWei(u.tgId))),
    report: async (u: UserRow, r: WeeklyReport) =>
      notify(u.tgId, reportText(r, await farm.prices()), new InlineKeyboard().text('🏆 Points', 'm:points').text('⚙️ Strategy', 'm:strategy')),
  };

  const lpEvent = async (e: LpEvent) =>
    notify(e.user.tgId, lpEventText(e, txLines), e.kind === 'gone' ? undefined : new InlineKeyboard().text('💧 Yield farming', 'm:lp'));

  const hedgeEvent = async (e: HedgeEvent) => notify(e.user.tgId, hedgeEventText(e, txLines), new InlineKeyboard().text('💧 Yield farming', 'm:lp'));

  /** What INKCOME's own dip fund buys and sells is reported to the admin, and what a user's fund does to its owner. */
  const dipEvent = async (e: DipEvent) => {
    if (e.fund) return notify(db.personOf(e.fund.tgId), walletLine(db, e.fund.tgId) + dipEventText(e, await farm.prices(), Number(cfg.dipFeePpm) / 10_000), new InlineKeyboard().text('📉 Show the fund', `df:show:${e.fund.id}`));
    if (cfg.ADMIN_TELEGRAM_ID !== undefined) await notify(cfg.ADMIN_TELEGRAM_ID, dipEventText(e, await farm.prices()), new InlineKeyboard().text('📉 Dip fund', 'dip:own'));
  };

  /** Resolves once everything started by a button has finished and its message is sent. */
  const finished = () => Promise.allSettled([...running]);

  return { bot, notify, alerts, lpEvent, hedgeEvent, dipEvent, finished };
}

const PRESET_LABELS: Record<PresetName, string> = { conservative: '🛡 Conservative', balanced: '⚖️ Balanced', active: '🔥 Active' };
const presetLabel = (s: Strategy) => {
  const name = presetOf(s);
  return name ? PRESET_LABELS[name] : '🔧 Custom';
};

/** "1,234.57", "12.35", "0.0083": small point counts keep enough digits to see them grow. */
export function formatPoints(n: number): string {
  if (n === 0) return '0';
  if (n >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0.0001 ? '&lt;0.0001' : String(Number(n.toPrecision(2)));
}
const days = (n: number) => (n === 1 ? 'day' : `${n} days`);
/** USDC amounts below a cent still show, so small rewards don't look like zero. */
const usdcFine = (v: bigint) => (v > 0n && v < 10_000n ? '&lt;0.01' : usdc(v));

export function pointsText(p: PointsSummary, autoClaim: boolean): string {
  const sections = [
    `🏆 <b>Your Tydro Ink Points: ${formatPoints(p.points)}</b>${p.gained ? `\n📈 +${formatPoints(p.gained.points)} in the last ${days(p.gained.days)}` : ''}${p.points === 0 ? '\nNone yet. Points start once ETH or USDC is supplied on Tydro, and can take a few hours to show up.' : ''}`,
  ];
  if (p.usdcClaimed + p.usdcReady + p.usdcPending > 0n) {
    sections.push(`💵 <b>USDC rewards</b>
Claimed so far: ${usdcFine(p.usdcClaimed)} USDC
Ready to claim: ${usdcFine(p.usdcReady)} USDC
Building up: ${usdcFine(p.usdcPending)} USDC
<i>${autoClaim ? `The bot claims them for you from ${usdc(MIN_CLAIM_USDC)} USDC, so gas stays small.` : 'Automatic claiming is off. Turn it on under ⚙️ Strategy → Customize.'}</i>`);
  }
  if (p.rates) {
    const { ethPointsPer100: e, usdcPointsPer100: u, usdcApr } = p.rates;
    const better = e > 0 && u > 0 ? (e >= u ? `ETH earns ${(e / u).toFixed(1)}× more points per dollar.` : `USDC earns ${(u / e).toFixed(1)}× more points per dollar.`) : '';
    sections.push(`⚡ <b>Rates right now</b>
$100 of ETH: ${formatPoints(e)} points a day
$100 of USDC: ${formatPoints(u)} points a day, plus about ${usdcApr.toFixed(1)}% a year in USDC${better ? `\n${better}` : ''}
<i>Tydro sets these rates and can change them any time.</i>`);
  }
  sections.push('<i>Points are counted by Tydro and Merkl. They are no guarantee of an INK airdrop.</i>');
  return sections.join('\n\n');
}

export function reportText(r: WeeklyReport, prices: UsdPrices | null): string {
  const { activity: a, earnings: e, points: p } = r;
  const usdTag = (v: number) => (prices ? ` (${usdHtml(v)})` : '');
  const lines = [];
  if (p) lines.push(`🏆 Tydro Ink Points: <b>${formatPoints(p.points)}</b>${p.gained ? ` (+${formatPoints(p.gained.points)} in ${p.gained.days === 1 ? '1 day' : days(p.gained.days)})` : ''}`);
  if (e.reward_usdc > 0n) lines.push(`🎁 Rewards claimed: <b>${usdcFine(e.reward_usdc)} USDC</b>`);
  if (e.interest_usdc > 0n) lines.push(`🏦 Interest on USDC: <b>${usdcFine(e.interest_usdc)} USDC</b>`);
  if (e.interest_eth > 0n) lines.push(`🏦 Interest on ETH: <b>${e.interest_eth < 1_000_000_000_000n ? '&lt;0.000001' : eth(e.interest_eth)} ETH</b>${usdTag(prices ? weiToUsd(e.interest_eth, prices) : 0)}`);
  if (r.lp) {
    const at = { eth: r.lp.usdPerEth };
    lines.push(`💧 Yield farming: <b>${usdHtml(weiToUsd(r.lp.valueWei, at))}</b>, ${usdHtml(weiToUsd(r.lp.row.feesWei + r.lp.waitingFeesWei, at))} in fees since you started`);
  }
  if (a.txCount) {
    const apps = [['Tydro', 'Tydro'], ['Uniswap', 'Uniswap'], ['Velodrome', 'Velodrome'], ['Aero', 'Aero'], ['INKCOME hook', "INKCOME's hook"], ['Ink: daily GM', 'Daily GM'], ['Dip fund', 'your dip funds']].filter(([prefix]) => a.actions.some((x) => x.startsWith(prefix))).map(([, name]) => name);
    lines.push(`📅 Active days: <b>${a.activeDays} of 7</b>`, `🔁 Transactions: <b>${a.txCount}</b>${apps.length ? ` on ${apps.join(', ')}` : ''}`, `⛽ Gas: ${a.gasWei > 0n && a.gasWei < 1_000_000_000_000n ? '&lt;0.000001' : eth(a.gasWei)} ETH${usdTag(prices ? weiToUsd(a.gasWei, prices) : 0)}`);
  } else {
    lines.push('No airdrop farming in the last 7 days. Press ▶️ Start airdrop farming in /menu to begin.');
  }
  return `📊 <b>Your last 7 days</b>\n\n${lines.join('\n')}`;
}

export function depositText(d: Deposit, gasReserveWei: bigint, prices: UsdPrices | null): string {
  const got = [];
  if (d.eth > 0n) got.push(`<b>${eth(d.eth)} ETH</b>${prices ? ` (${usdHtml(weiToUsd(d.eth, prices))})` : ''}`);
  if (d.usdc > 0n) got.push(`<b>${usdc(d.usdc)} USDC</b>`);
  let next = 'Press <b>Start airdrop farming</b> to put it to work.';
  if (d.ethBalance <= gasReserveWei) next = `You also need more than ${eth(gasReserveWei)} ETH in the wallet for gas before airdrop farming can run.`;
  else if (d.user.active) next = 'Airdrop farming is on, so the bot puts it to work within a day. To start now, press ⚡ Run now in /menu.';
  return `✅ Received ${got.join(' and ')}\n${next}`;
}

export function lowBalanceText(address: string, p: Portfolio, gasReserveWei: bigint, dipWei = 0n): string {
  const onTydro = p.tydroWeth > 0n || p.tydroUsdc > 0n;
  const kept = dipWei > 0n ? `${eth(dipWei)} ETH of it belongs to your dip funds, and the bot always keeps ${eth(gasReserveWei)} ETH for gas. You can also take ETH out of a dip fund (📉 in /menu).` : `and the bot always keeps ${eth(gasReserveWei)} ETH for gas.`;
  return `⚠️ <b>Low balance: airdrop farming is waiting</b>
Your wallet has ${eth(p.eth)} ETH${dipWei > 0n ? '. ' : ', '}${kept}${onTydro ? ' Your funds on Tydro are safe and keep earning.' : ''}

Send ETH on the <b>Ink network</b> to:
${code(address)}
Airdrop farming continues by itself a few minutes after it arrives.`;
}

export function txLines(results: TxResult[]): string {
  if (!results.length) return 'No transactions were needed.';
  return results
    .map((r) => (r.hash ? `• <a href="${txUrl(r.hash)}">${esc(r.action)}</a>${claimedTag(r)}` : `• ${esc(r.action)} (simulated${r.note ? `; ${esc(r.note)}` : ''})`))
    .join('\n');
}

/** What a reward claim paid, e.g. " (+0.31 USDC, +1.20 points)". */
function claimedTag(r: TxResult): string {
  const parts = [];
  if (r.claimedUsdc) parts.push(`+${usdcFine(r.claimedUsdc)} USDC`);
  if (r.claimedPoints) parts.push(`+${formatPoints(Number(formatEther(r.claimedPoints)))} points`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Message for a round that stopped with an error, listing anything that did go through first. */
export function failedRoundText(err: unknown, prices: UsdPrices | null = null): string {
  const done = err instanceof RoundFailedError && err.done.results.length ? `${cycleText(err.done, prices)}\n\n` : '';
  return `${done}⚠️ <b>The round stopped:</b> ${esc(errorText(err))}\nYour funds are safe in your wallet. The bot tries again next round, or press ⚡ Run now.`;
}

/** The wallet card at the top of the menu: balances with USD values (when prices are available) and a total. */
export function renderWalletCard(a: {
  address: string;
  active: boolean;
  dryRun: boolean;
  portfolio: Portfolio;
  prices: UsdPrices | null;
  totals: { txCount: number; gasWei: bigint };
  /** Value of the "Yield farming" position: 0 or left out without one, null if it can't be read right now. */
  lpWei?: bigint | null;
  /** The user's open dip funds: how many, and the ETH that waits in them (part of the wallet's ETH). */
  dip?: { funds: number; waitingWei: bigint };
}): string {
  const lp = a.lpWei ?? 0n;
  const { portfolio: p, prices } = a;
  const ethUsd = (wei: bigint) => (prices ? ` (${usdHtml(weiToUsd(wei, prices))})` : '');
  const stableUsd = (v: bigint) => (prices ? ` (${usdHtml(stableToUsd(v, prices))})` : '');

  const balances = [`ETH: <b>${eth(p.eth)}</b>${ethUsd(p.eth)}`];
  if (p.weth > 0n) balances.push(`WETH: <b>${eth(p.weth)}</b>${ethUsd(p.weth)}`);
  if (p.usdc > 0n) balances.push(`USDC: <b>${usdc(p.usdc)}</b>${stableUsd(p.usdc)}`);
  if (p.usdcE > 0n) balances.push(`USDC.e: <b>${usdc(p.usdcE)}</b>${stableUsd(p.usdcE)}`);
  if (p.usdt0 > 0n) balances.push(`USDT0: <b>${usdc(p.usdt0)}</b>${stableUsd(p.usdt0)}`);
  if (p.tydroWeth > 0n || p.tydroUsdc > 0n) {
    const parts = [];
    if (p.tydroWeth > 0n) parts.push(`<b>${eth(p.tydroWeth)}</b> ETH${ethUsd(p.tydroWeth)}`);
    if (p.tydroUsdc > 0n) parts.push(`<b>${usdc(p.tydroUsdc)}</b> USDC${stableUsd(p.tydroUsdc)}`);
    balances.push(`🏦 On Tydro: ${parts.join(' + ')}`);
  }
  if (lp > 0n) balances.push(`💧 Yield farming: <b>${eth(lp)}</b> ETH${ethUsd(lp)}`);
  if (a.lpWei === null) balances.push("💧 Yield farming: can't be read right now, so it's not in the total");
  if (a.dip) balances.push(`📉 ${a.dip.funds === 1 ? 'Dip fund' : `${a.dip.funds} dip funds`}: <b>${eth(a.dip.waitingWei)}</b> of the ETH above waits for a dip${ethUsd(a.dip.waitingWei)}. Coins a fund bought are not in the total.`);

  const sections = [
    `💼 <b>Your Ink wallet</b>\n${code(a.address)}\n<a href="${addressUrl(a.address)}">View on explorer</a>`,
    ...(prices ? [`💰 Total: <b>${usdHtml(portfolioUsd(p, prices) + weiToUsd(lp, prices))}</b>`] : []),
    balances.join('\n'),
    [
      ...(prices ? [`ETH price: ${usdHtml(prices.eth)}`] : []),
      `Airdrop farming: ${a.active ? '🟢 on' : '⏸ off'} · ${a.totals.txCount} txs · gas ${eth(a.totals.gasWei)} ETH${ethUsd(a.totals.gasWei)}`,
      ...(a.dryRun ? ['🧪 <i>Test mode: transactions are simulated, nothing is sent.</i>'] : []),
    ].join('\n'),
  ];
  return sections.join('\n\n');
}

function feeLine(cfg: Config): string {
  if (cfg.swapFeePpm === 0n) return '💸 No platform fees right now.';
  return `💸 Fee: ${Number(cfg.swapFeePpm) / 10_000}% of each swap the bot makes. Tydro supply, GM and withdrawals have no platform fee (only network gas).`;
}

export function cycleText(res: CycleResult, prices: UsdPrices | null = null): string {
  const parts = [];
  const simulated = res.results.length > 0 && res.results.every((r) => r.dryRun);
  if (res.results.length) {
    const gas = res.results.reduce((a, r) => a + r.costWei, 0n);
    const gasLine = gas > 0n ? `\nGas: ${eth(gas)} ETH${prices ? ` (${usdHtml(weiToUsd(gas, prices))})` : ''}` : '';
    parts.push(`<b>${simulated ? '🧪 Simulated farming round' : 'Farming round'}</b>\n${txLines(res.results)}${gasLine}`);
  }
  if (simulated) {
    parts.push('<i>Test mode: nothing was sent and balances don\'t change, so pressing Run now again simulates the same supply and swap.</i>');
  }
  if (res.notes.length) parts.push(res.notes.map((n) => `ℹ️ ${esc(n)}`).join('\n'));
  return parts.join('\n\n');
}
