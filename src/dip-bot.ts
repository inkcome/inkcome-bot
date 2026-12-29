import { Bot, GrammyError, InlineKeyboard, type Context } from 'grammy';
import { txLines } from './bot.js';
import { addressUrl, txUrl } from './chain/addresses.js';
import type { UsdPrices } from './chain/price.js';
import type { Config } from './config.js';
import type { Db, DipFundRow, UserRow } from './db.js';
import { dipDepositText, registerDipFundScreens } from './dip-fund-screens.js';
import { dipEventText, num } from './dip-screens.js';
import { errorText, type Deposit, type DipEvent, type FarmService } from './farm/service.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';
import { createUser, isCreating, registerWalletScreens, walletLine, walletName } from './wallet-screens.js';

export { dipDepositText };

// The second Telegram bot: dip funds and nothing else. It is another entrance to the same program, not another program:
// the same users, wallets, funds and locks as the main bot, so whatever is done in one shows up in the other.

const feePercent = (cfg: Pick<Config, 'dipFeePpm'>) => Number(cfg.dipFeePpm) / 10_000;

export function dipHelpText(cfg: Pick<Config, 'dipFeePpm' | 'dipMinFundWei' | 'dipMaxFundWei' | 'DIP_MAX_FUNDS' | 'DIP_WALLETS' | 'DIP_MAX_WALLETS' | 'REFERRAL_SHARE_PERCENT'>): string {
  const fee = feePercent(cfg);
  return `❓ <b>How it works</b>

1. Send ETH on the <b>Ink network</b> to your wallet in this bot.
2. Open a fund: send a coin's contract address, say how much ETH the fund may use (${eth(cfg.dipMinFundWei)} to ${eth(cfg.dipMaxFundWei)} ETH) and pick a style.
3. The bot watches the price. Far under its average it buys a little; when a purchase has risen enough it sells it again. You get a message each time.

<b>You decide</b> how deep a dip must be, the average it is measured against, how much one purchase spends, when to sell, how often it may trade, a crash stop, a stop-loss, where profits go, and when buying is paused. It's all under 🔧 Fine-tune, and you can change it at any time.

You can have ${cfg.DIP_MAX_FUNDS} funds at a time${cfg.DIP_WALLETS === 'on' && cfg.DIP_MAX_WALLETS > 1 ? ` in each wallet, and up to ${cfg.DIP_MAX_WALLETS} wallets to keep money apart (👛 Wallets)` : ''}, add ETH, take ETH out, or close a fund whenever you want.${fee > 0 ? `\nOur fee is ${num(fee)}% of each purchase and sale.` : ''}

⚠️ You can lose money. A coin can fall and never come back. The bot does not know why a price falls: it only follows your rule.

<b>Commands</b>
/menu – your wallet and funds${cfg.DIP_WALLETS === 'on' && cfg.DIP_MAX_WALLETS > 1 ? '\n/wallets – switch between wallets, or add one' : ''}
/dip – your dip funds
/withdraw – send funds to any address
/export – show your private key
/history – recent transactions
/referrals – your invite link and earnings`;
}

/** The first screen: the wallet, what is free in it, and the funds. */
export function dipMenuText(a: { address: string; ethWei: bigint; freeWei: bigint; funds: DipFundRow[]; prices: UsdPrices | null; shared: boolean; canOpen: boolean; dryRun: boolean; /** Its name, for people who have several. */ name?: string }): string {
  const usd = (wei: bigint) => (a.prices && wei > 0n ? ` (${usdHtml(weiToUsd(wei, a.prices))})` : '');
  const funds = a.funds.length
    ? a.funds.map((f) => `• <b>${esc(f.symbol)}</b>: ${eth(f.cashWei)} ETH waiting for a dip${f.options.buying === false ? ' (buying paused)' : ''}`).join('\n')
    : a.canOpen ? 'None yet. Press ➕ to open one.' : 'None. New funds are closed right now.';
  return `📉 <b>Dip funds for Ink coins</b>

💼 <b>${a.name ? `${a.name} on Ink` : 'Your wallet on Ink'}</b>
${code(a.address)}
<a href="${addressUrl(a.address)}">View on explorer</a>
ETH: <b>${eth(a.ethWei)}</b>${usd(a.ethWei)}, of which <b>${eth(a.freeWei)}</b> is free for a new fund

<b>Your funds</b>
${funds}${a.shared ? '\n\n<i>This is the same wallet as in the INKCOME bot, with the same funds. ETH that is free here can be used by airdrop farming there.</i>' : ''}${a.dryRun ? '\n\n🧪 <i>Test mode: transactions are simulated, nothing is sent.</i>' : ''}`;
}

export function createDipBot(cfg: Config, db: Db, farm: FarmService, token: string) {
  const bot = new Bot(token);

  // Private chats only: wallets are personal.
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== 'private') return;
    if (ctx.from && !db.isOn(ctx.from.id, 'dip')) db.markOn(ctx.from.id, 'dip');
    await next();
  });

  const send = (ctx: Context, html: string, extra: Parameters<Context['reply']>[1] = {}) =>
    ctx.reply(html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });

  const userOrPrompt = async (ctx: Context): Promise<UserRow | null> => {
    const u = ctx.from ? db.pickedWallet(ctx.from.id) : null; // the wallet they are in
    if (!u) await send(ctx, "You don't have a wallet yet. Send /start to create one.");
    return u;
  };

  const running = new Set<Promise<unknown>>();
  const background = (fn: () => Promise<unknown>): void => {
    const p: Promise<unknown> = fn().catch((err) => console.error('[dip-bot]', err)).finally(() => running.delete(p));
    running.add(p);
  };

  const menuKb = (u: UserRow) => {
    const funds = farm.dipFunds(u.tgId);
    const kb = new InlineKeyboard();
    for (const f of funds) kb.text(`📉 ${f.symbol}`.slice(0, 40), `df:show:${f.id}`).row();
    if (farm.dipAllowed(u.tgId) && funds.length < cfg.DIP_MAX_FUNDS) kb.text('➕ Open a fund', `df:new:${u.walletNo}`).row();
    // Every button names its wallet: this message may still be there when the user is in another one.
    const several = db.walletsOf(u.personTg).length > 1;
    if (several || farm.nextWalletNo(u.personTg) !== null) kb.text(several ? `👛 Wallets (${walletName(u)})` : '👛 Wallets', 'w:list').row();
    return kb
      .text('🔄 Refresh', `m:refresh:${u.walletNo}`).text('📤 Withdraw', `m:withdraw:${u.walletNo}`).row()
      .text('🔑 Export key', `m:export:${u.walletNo}`).text('📜 History', `m:history:${u.walletNo}`).row()
      .text('🎁 Referrals', 'm:ref').text('❓ How it works', 'm:help');
  };
  const menuText = async (u: UserRow) => {
    const [p, prices] = await Promise.all([farm.portfolio(u), farm.prices()]);
    const reserved = farm.reservedWei(u.tgId);
    return dipMenuText({
      address: u.address, ethWei: p.eth, freeWei: p.eth > reserved ? p.eth - reserved : 0n, funds: farm.dipFunds(u.tgId), prices, shared: u.walletNo === 1 && db.isOn(u.tgId, 'main'),
      canOpen: farm.dipAllowed(u.tgId), dryRun: cfg.DRY_RUN, name: db.walletsOf(u.personTg).length > 1 ? walletName(u) : undefined,
    });
  };
  const showMenu = async (ctx: Context, u: UserRow) => {
    try {
      await send(ctx, await menuText(u), { reply_markup: menuKb(u) });
    } catch (err) {
      // The buttons still work when the balance can't be read.
      console.error('[dip-bot]', err);
      await send(ctx, `Your wallet can't be read right now. Please try again in a moment.\n${code(u.address)}`, { reply_markup: menuKb(u) });
    }
  };

  bot.command('start', async (ctx) => {
    const id = ctx.from!.id;
    const existing = db.pickedWallet(id);
    if (existing) return showMenu(ctx, existing);
    if (isCreating(id)) return;
    try {
      await send(ctx, 'Creating your Ink wallet…');
      const made = await createUser({ cfg, db, bot }, id, typeof ctx.match === 'string' ? ctx.match : '', 'dip');
      if (!made) return;
      await send(ctx, `✅ <b>Wallet created</b>

<b>Deposit ETH on the Ink network</b> (chain 57073) to:
${code(made.address)}
Use the official bridge (inkonchain.com/bridge) or withdraw to Ink from an exchange that supports it. Funds sent on another network can be lost.

Then open your first dip fund. Only use what you can afford to lose: a coin can fall and never come back.`);
      // Known starting balances, so the first deposit gets a message.
      await farm.rememberBalances(id);
      await showMenu(ctx, made);
    } catch (err) {
      console.error('[dip-bot] start', err);
      await send(ctx, `Couldn't create your wallet: ${esc(errorText(err))}\nPlease send /start again in a moment.`);
    }
  });

  bot.command(['menu', 'wallet'], async (ctx) => {
    const u = await userOrPrompt(ctx);
    if (u) await showMenu(ctx, u);
  });
  /** The wallet a button names. One without a number (from before there were several) means the wallet the user is in. */
  const walletFrom = async (ctx: Context, walletNo?: string) => (walletNo && ctx.from && db.walletOf(ctx.from.id, Number(walletNo))) || userOrPrompt(ctx);
  bot.callbackQuery(/^m:refresh(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const u = await walletFrom(ctx, ctx.match[1]);
    if (u) await ctx.editMessageText(await menuText(u), { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: menuKb(u) }).catch(() => {});
  });
  bot.command('help', (ctx) => send(ctx, dipHelpText(cfg)));
  bot.callbackQuery('m:help', async (ctx) => {
    await ctx.answerCallbackQuery();
    await send(ctx, dipHelpText(cfg));
  });

  const showHistory = async (ctx: Context, walletNo?: string) => {
    const u = await walletFrom(ctx, walletNo);
    if (!u) return;
    const runs = db.recentRuns(u.tgId, 10);
    if (!runs.length) return void (await send(ctx, 'No transactions yet.'));
    const lines = runs.map((r) => {
      const when = new Date(r.createdAt).toISOString().slice(5, 16).replace('T', ' ');
      if (r.status === 'error') return `❌ ${when} ${esc(r.action)}: ${esc(r.error ?? '')}`;
      if (r.status === 'dry-run') return `🧪 ${when} ${esc(r.action)} (simulated)`;
      return `✅ ${when} <a href="${txUrl(r.txHash!)}">${esc(r.action)}</a>`;
    });
    await send(ctx, `${walletLine(db, u.tgId)}📜 <b>Recent activity</b> (UTC)\n${lines.join('\n')}`);
  };
  bot.command('history', (ctx) => showHistory(ctx));
  bot.callbackQuery(/^m:history(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showHistory(ctx, ctx.match[1]);
  });

  /** Set once the fund screens exist: only one of the two can be waiting for a typed answer. */
  let cancelDipFlow: (tgId: number) => void = () => {};
  const wallet = registerWalletScreens(bot, {
    cfg, db, farm, face: 'dip', shareText: 'This Telegram bot buys the dips of Ink coins for me and sells the rises:', userOrPrompt, send, txLines, background, cancelOther: (tgId) => cancelDipFlow(tgId), showMenu,
  });
  cancelDipFlow = registerDipFundScreens(bot, { cfg, db, farm, userOrPrompt, send, txLines, background, cancelOther: wallet.cancel, ownFund: false }).cancel;

  bot.catch((err) => console.error('[dip-bot]', err.error));

  const notify = async (tgId: number, html: string, reply_markup?: InlineKeyboard) => {
    await bot.api.sendMessage(tgId, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup });
  };
  const deposit = async (d: Deposit) => notify(d.user.personTg, walletLine(db, d.user.tgId) + dipDepositText(d, await farm.prices()), menuKb(d.user));
  const dipEvent = async (e: DipEvent) =>
    notify(db.personOf(e.fund!.tgId), walletLine(db, e.fund!.tgId) + dipEventText(e, await farm.prices(), feePercent(cfg)), new InlineKeyboard().text('📉 Show the fund', `df:show:${e.fund!.id}`));

  /** Resolves once everything started by a button has finished and its message is sent. */
  const finished = () => Promise.allSettled([...running]);
  return { bot, deposit, dipEvent, finished };
}

/** Telegram won't deliver to this user from this bot: they blocked it, or deleted the chat. */
const unreachable = (err: unknown) => err instanceof GrammyError && (err.error_code === 403 || err.error_code === 400);

interface Voices {
  deposit: (d: Deposit) => Promise<void>;
  dipEvent: (e: DipEvent) => Promise<void>;
}
/**
 * Which bot tells a user what. A bot can only write to people who have written to it. News of a user's fund comes from
 * the dip bot when they use it; a deposit is told by the main bot when they use that, because airdrop farming may be
 * waiting for it. One in an extra wallet can only be meant for dip funds: the dip bot tells of it. News of INKCOME's own fund always goes to the admin through the main bot.
 */
export function routeMessages(db: Pick<Db, 'isOn'>, main: Voices, dip: Voices | null): Voices {
  return {
    deposit: async (d) => {
      const [onMain, extra] = [db.isOn(d.user.tgId, 'main'), d.user.walletNo > 1];
      if (!dip || (extra ? !db.isOn(d.user.tgId, 'dip') : onMain)) return main.deposit(d);
      try {
        await dip.deposit(d);
      } catch (err) {
        if (!unreachable(err) || !onMain) throw err;
        await main.deposit(d);
      }
    },
    dipEvent: async (e) => {
      if (!e.fund || !dip || !db.isOn(e.fund.tgId, 'dip')) return main.dipEvent(e);
      try {
        await dip.dipEvent(e);
      } catch (err) {
        // Money moved: if the dip bot can't tell them, the main one tries.
        if (!unreachable(err) || !db.isOn(e.fund.tgId, 'main')) throw err;
        await main.dipEvent(e);
      }
    },
  };
}

const RETRY_MS = 30_000;
/**
 * Runs the dip bot next to the main one. Whatever goes wrong with it (a wrong token, Telegram refusing it for a moment
 * while an old copy still runs) is said in the log and never stops the main bot. Returns a function that stops it.
 * `wallets`: everyone can have several, so Telegram's command list shows /wallets.
 */
export function runDipBot(bot: Bot, retryMs = RETRY_MS, wallets = false): () => Promise<void> {
  let stopped = false;
  let wake = () => {};
  const loop = async () => {
    while (!stopped) {
      try {
        await bot.api.setMyCommands([
          { command: 'menu', description: 'Your wallet and funds' },
          { command: 'dip', description: 'Your dip funds' },
          ...(wallets ? [{ command: 'wallets', description: 'Your wallets: switch or add one' }] : []),
          { command: 'withdraw', description: 'Send funds to any address' },
          { command: 'export', description: 'Show your private key' },
          { command: 'history', description: 'Recent transactions' },
          { command: 'referrals', description: 'Invite friends, earn fees' },
          { command: 'help', description: 'How it works' },
        ]);
        if (stopped) return;
        await bot.start({ onStart: (me) => console.log(`Dip bot running as @${me.username}`) });
        return; // stopped on purpose
      } catch (err) {
        if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404)) {
          console.error('[dip-bot] Telegram does not accept TELEGRAM_DIP_BOT_TOKEN: the dip bot stays off. The main bot is not affected.');
          return;
        }
        console.error(`[dip-bot] stopped, trying again in ${Math.round(retryMs / 1000)}s: ${errorText(err)}`);
        await new Promise<void>((done) => {
          const t = setTimeout(done, retryMs);
          wake = () => (clearTimeout(t), done());
        });
      }
    }
  };
  void loop();
  return async () => {
    stopped = true;
    wake();
    if (bot.isRunning()) await bot.stop().catch(() => {});
  };
}
