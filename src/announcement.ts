import { GrammyError, InlineKeyboard, type Bot, type Context } from 'grammy';
import type { Config } from './config.js';
import type { Db } from './db.js';

// One message to all users, sent by the admin with /broadcast. The text is fixed here, so the command can't be used to
// send anything else. For a new announcement, change both the ID and the text.

export const ANNOUNCEMENT_ID = 'dip-bot-live';
/** The dip bot's username, which never changes: the message has to point to the right bot. */
export const DIP_BOT = 'inkcome_mm_bot';

export const announcementText = (cfg: Pick<Config, 'dipFeePpm'>) => `📉 <b>INKCOME has a second bot: dip funds for Ink coins</b>

Pick a coin, set your rules, and the bot buys when the price dips and sells when it rises. You get a message for every trade.

🔧 <b>Your rules:</b> how deep a dip must be, how much to buy, when to sell
🛟 <b>Crash stop:</b> limits how much of your fund goes into one fall
✂️ <b>Optional stop-loss</b>
🔑 <b>Your wallet:</b> withdraw or export your key at any time

It's the same wallet as here, and your funds show up in both bots.${cfg.dipFeePpm > 0n ? `\n\nFee: ${Number(cfg.dipFeePpm) / 10_000}% of each purchase and sale.` : ''}

👉 @${DIP_BOT}

<i>You can lose money. Coins can fall and never recover. Not every Ink coin is supported yet.</i>`;

const keyboard = () => new InlineKeyboard().url('📉 Open the dip bot', `https://t.me/${DIP_BOT}`);
/** Why the announcement can't go out right now, or null: nobody hears of a bot they can't use. */
const notReady = (cfg: Pick<Config, 'DIP_ENABLED' | 'TELEGRAM_DIP_BOT_TOKEN'>) =>
  cfg.DIP_ENABLED !== 'on' ? 'Dip funds are not switched on for everyone (DIP_ENABLED), so the announcement is not sent.'
    : !cfg.TELEGRAM_DIP_BOT_TOKEN ? 'The dip bot is not switched on (TELEGRAM_DIP_BOT_TOKEN), so the announcement is not sent.' : null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function registerBroadcast(bot: Bot, d: {
  cfg: Config;
  db: Db;
  isAdmin: (ctx: Context) => boolean;
  send: (ctx: Context, html: string, extra?: { reply_markup?: InlineKeyboard }) => Promise<unknown>;
  notify: (tgId: number, html: string, kb?: InlineKeyboard) => Promise<void>;
  background: (fn: () => Promise<unknown>) => void;
  /** Between two messages. Telegram allows about 30 a second. */
  pauseMs?: number;
}): void {
  const { cfg, db, isAdmin, send, notify, background } = d;
  let sending = false;
  const users = (n: number) => `${n} ${n === 1 ? 'user' : 'users'}`;

  bot.command('broadcast', async (ctx, next) => {
    if (!isAdmin(ctx)) return next();
    const why = notReady(cfg);
    if (why) return send(ctx, why);
    const left = db.notAnnounced(ANNOUNCEMENT_ID).length;
    if (!left) return send(ctx, 'Everyone already got this announcement.');
    await send(ctx, announcementText(cfg), { reply_markup: keyboard() });
    await send(ctx, `👆 This is how it will look. Send it to <b>${users(left)}</b>? This can't be undone.`, {
      reply_markup: new InlineKeyboard().text(`✅ Send to ${users(left)}`, 'bc:go').text('Cancel', 'bc:cancel'),
    });
  });

  bot.callbackQuery(['bc:go', 'bc:cancel'], async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!isAdmin(ctx)) return;
    if (ctx.callbackQuery.data === 'bc:cancel') return void (await send(ctx, 'Cancelled. Nothing was sent.'));
    const why = notReady(cfg);
    if (why) return void (await send(ctx, why));
    if (sending) return void (await send(ctx, 'Already sending…'));
    sending = true;
    background(async () => {
      let [ok, unreachable, failed] = [0, 0, 0];
      try {
        await send(ctx, 'Sending…');
        for (const tgId of db.notAnnounced(ANNOUNCEMENT_ID)) {
          // Written down first: if the bot restarts right here, one user misses it, but nobody gets it twice.
          db.markAnnounced(ANNOUNCEMENT_ID, tgId);
          try {
            for (let attempt = 1; ; attempt++) {
              try {
                await notify(tgId, announcementText(cfg), keyboard());
                break;
              } catch (err) {
                const wait = err instanceof GrammyError ? err.parameters.retry_after : undefined;
                if (wait === undefined || attempt >= 3) throw err;
                await sleep(wait * 1000);
              }
            }
            ok++;
          } catch (err) {
            // 403: blocked the bot. 400: the chat no longer exists. Anything else may work next time.
            if (err instanceof GrammyError && (err.error_code === 403 || err.error_code === 400)) unreachable++;
            // Without an answer from Telegram the message may have arrived, so it isn't sent again either.
            else {
              failed++;
              if (err instanceof GrammyError) db.unmarkAnnounced(ANNOUNCEMENT_ID, tgId);
              console.error(`[broadcast] user ${tgId}:`, err);
            }
          }
          await sleep(d.pauseMs ?? 50);
        }
      } finally {
        sending = false;
      }
      await send(ctx, `✅ Sent to <b>${users(ok)}</b>.${unreachable ? `\n${users(unreachable)} blocked the bot or deleted their account.` : ''}${failed ? `\n⚠️ ${users(failed)}: sending failed. Send /broadcast again to see if any are left; nobody gets it twice.` : ''}`);
    });
  });
}
