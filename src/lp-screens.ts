import { InlineKeyboard, type Bot, type Context } from 'grammy';
import type { LpStatus } from './farm/lp.js';
import { errorText, type FarmService, type LpEvent, type LpOffer } from './farm/service.js';
import type { TxResult } from './farm/types.js';
import type { Config } from './config.js';
import type { UserRow } from './db.js';
import { esc, eth, usdHtml, weiToUsd } from './format.js';
import { hedgeStatusText } from './hedge-screens.js';

// The "Yield farming" screens. Everything here is shown to the user before their money moves, so it says what can go wrong.

const CONFIRM_TTL_MS = 10 * 60_000;
const AMOUNTS_USD = [50, 100, 250, 500];

type LpConfig = Pick<Config, 'LP_FEE_PERCENT' | 'LP_RANGE_PERCENT' | 'LP_MIN_USD' | 'LP_MAX_USD' | 'feeAddress'>;
const feePercent = (cfg: LpConfig) => (cfg.feeAddress ? cfg.LP_FEE_PERCENT : 0);
const price = (usd: number) => `$${Math.round(usd).toLocaleString('en-US')}`;
/** "$3.10 better" or "$3.10 worse". */
const compared = (usd: number) => (Math.abs(usd) < 0.01 ? 'about the same' : `${usdHtml(Math.abs(usd))} ${usd > 0 ? 'better' : 'worse'}`);

export function lpIntroText(offer: LpOffer, cfg: LpConfig): string {
  const fee = feePercent(cfg);
  const intro = `💧 <b>Yield farming</b>

People swap ETH and dollars on Aero all day and pay a small fee each time. Put some ETH into that pool and you get a share of those fees. The bot looks after it for you.

<b>How it works</b>
• About half of your ETH becomes digital dollars (USDT0), because the pool needs both.
• You earn while ETH stays within about ${cfg.LP_RANGE_PERCENT}% of its price now. If it leaves that range, the bot sets a new one.
• You can close it any time and get ETH back.
${fee > 0 ? `• We keep ${fee}% of the fees you earn, never any of your deposit.\n` : ''}
⚠️ <b>You can lose money</b>
• If ETH falls, your position loses dollars too.
• If ETH rises a lot, you'd have done better just keeping it.
• Fees change every day and don't always make up for this.
• This ETH earns no Ink Points, and Aero's contracts could have a bug.`;
  if (offer.full) return `${intro}\n\n<b>It's full right now.</b> We limit the total so everyone still earns. Please check again later.`;
  if (offer.maxWei < offer.minWei) {
    return `${intro}\n\nYou need at least ${usdHtml(cfg.LP_MIN_USD)} in ETH, on top of what's kept for gas. You have ${usdHtml(weiToUsd(offer.maxWei, { eth: offer.ethUsd }))} available.`;
  }
  return `${intro}\n\n<b>How much do you want to put in?</b>`;
}

/** The amounts to offer as buttons, in USD. The last one may be "everything you can put in". */
export function lpAmounts(offer: LpOffer): { label: string; usd: number | 'max' }[] {
  if (offer.full || offer.maxWei < offer.minWei) return [];
  const usd = (wei: bigint) => weiToUsd(wei, { eth: offer.ethUsd });
  const fixed = AMOUNTS_USD.filter((v) => v >= usd(offer.minWei) - 0.01 && v <= usd(offer.maxWei) + 0.01).map((v) => ({ label: `$${v}`, usd: v as number | 'max' }));
  const max = usd(offer.maxWei);
  if (!fixed.some((f) => Math.abs((f.usd as number) - max) < 1)) fixed.push({ label: `Max ($${Math.floor(max)})`, usd: 'max' });
  return fixed;
}

export function lpConfirmText(amount: bigint, offer: LpOffer, cfg: LpConfig): string {
  const usd = weiToUsd(amount, { eth: offer.ethUsd });
  const r = 1 + cfg.LP_RANGE_PERCENT / 100;
  const fee = feePercent(cfg);
  return `💧 <b>Put ${eth(amount)} ETH (${usdHtml(usd)}) to work?</b>

• About ${usdHtml(usd / 2)} of it becomes USDT0.
• It earns while ETH is between about <b>${price(offer.ethUsd / r)}</b> and <b>${price(offer.ethUsd * r)}</b> (now ${price(offer.ethUsd)}).${amount > offer.freeWei ? `\n• ${eth(amount - offer.freeWei)} ETH of it comes from Tydro, where it stops earning Ink Points.` : ''}${fee > 0 ? `\n• Our share is ${fee}% of the fees you earn.` : ''}

⚠️ You can end up with less than you put in, and with less than if you had just kept your ETH.`;
}

export function lpStatusText(s: LpStatus, cfg: LpConfig): string {
  const at = { eth: s.usdPerEth };
  const usd = (wei: bigint) => weiToUsd(wei, at);
  const share = feePercent(cfg) / 100;
  const fees = usd(s.row.feesWei + s.waitingFeesWei);
  // Fees booked at earlier moves are already part of the value, after our share. Waiting ones aren't yet.
  const now = usd(s.valueWei) + usd(s.waitingFeesWei) * (1 - share);
  const putIn = weiToUsd(s.row.depositWei, { eth: s.row.entryPrice });
  const change = now - putIn;
  const ethMove = (s.usdPerEth / s.row.entryPrice - 1) * 100;
  const sinceStart = `${Math.abs(change) < 0.01 ? 'about the same' : `${usdHtml(Math.abs(change))} ${change > 0 ? 'more' : 'less'}`}</b>${Math.abs(ethMove) < 0.5 ? '' : ` (ETH ${ethMove > 0 ? 'rose' : 'fell'} ${Math.abs(ethMove).toFixed(0)}%)`}`;
  const both = `${eth(s.valueWei)} ETH (${usdHtml(usd(s.valueWei))})`;
  const state =
    s.row.step !== 'open' ? '⏳ The bot is still working on it. It carries on by itself.'
      : s.earning ? `🟢 <b>Earning.</b> ETH is ${price(s.usdPerEth)}, inside your range of ${price(s.rangeUsd!.low)} to ${price(s.rangeUsd!.high)}.`
        : `🟡 <b>Not earning right now.</b> ETH is ${price(s.usdPerEth)}, outside your range of ${price(s.rangeUsd!.low)} to ${price(s.rangeUsd!.high)}. The bot sets a new range if it stays there for about 30 minutes.`;
  return `💧 <b>Yield farming</b>

${state}

Worth now: <b>${both}</b>
Fees earned: <b>${usdHtml(fees)}</b>${share > 0 && fees > 0 ? `, of which ${usdHtml(fees * share)} is our share` : ''}
You put in: ${eth(s.row.depositWei)} ETH (${usdHtml(putIn)} at the time)
Since you started: <b>${sinceStart}

<b>Was it worth it so far?</b>
Against keeping it all in ETH: <b>${compared(now - usd(s.row.depositWei))}</b>
Against half ETH, half dollars: <b>${compared(now - usd(s.heldWei))}</b>${s.row.moves ? `\n\nRange moved ${s.row.moves === 1 ? 'once' : `${s.row.moves} times`}.` : ''}`;
}

export function lpEventText(e: LpEvent, txLines: (r: TxResult[]) => string): string {
  const note = e.note ? `\nℹ️ ${esc(e.note)}` : '';
  switch (e.kind) {
    case 'moved':
      return `💧 <b>Your range was moved</b>\nETH's price left it, so the bot took the position out and set a new range around the current price. It's earning again.\n${txLines(e.results)}${note}`;
    case 'opened':
      return `💧 <b>Your position is open and earning</b>\n${txLines(e.results)}${note}`;
    case 'cancelled':
      return '💧 <b>Your position was not opened</b>\nNothing was put in, and your ETH is still in your wallet. You can start again under 💧 Yield farming.';
    case 'closed':
      return `💧 <b>Your position is closed</b>\nThe money is back in your wallet.\n${txLines(e.results)}${note}`;
    case 'gone':
      return "💧 Your yield farming position is no longer in this wallet, so the bot stopped managing it. That's normal if you moved or closed it yourself with your private key.";
    case 'failed':
      return `💧 <b>Your yield farming position needs another try</b>\n${esc(e.note ?? '')}\nThe money is still in your wallet. The bot tries again in about an hour, or you can close it under 💧 Yield farming.`;
  }
}

export function registerLpScreens(bot: Bot, d: {
  cfg: Config;
  farm: FarmService;
  userOrPrompt: (ctx: Context) => Promise<UserRow | null>;
  send: (ctx: Context, html: string, extra?: { reply_markup?: InlineKeyboard }) => Promise<unknown>;
  txLines: (r: TxResult[]) => string;
  /** Runs something slow without holding up other users' buttons. */
  background: (fn: () => Promise<unknown>) => void;
}): void {
  const { cfg, farm, userOrPrompt, send, txLines, background } = d;
  const working = (ctx: Context) => send(ctx, "⏳ The bot is already working on your wallet. You'll get a message when it's done.");
  const pending = new Map<number, { amount: bigint; at: number }>();
  const statusKb = (protection: boolean) => {
    const kb = new InlineKeyboard().text('🔄 Refresh', 'lp:show').text('📤 Close position', 'lp:close');
    return protection ? kb.row().text('🛡 Price protection', 'hg:show') : kb;
  };

  const show = async (ctx: Context) => {
    const u = await userOrPrompt(ctx);
    if (!u) return;
    pending.delete(u.tgId);
    try {
      const status = await farm.lpStatus(u);
      if (status) {
        // Protection is shown with the position. If Nado can't be read, the position is still shown.
        const hedge = await farm.hedgeStatus(u).then((h) => (h ? `\n\n${hedgeStatusText(h)}` : ''), () => "\n\n🛡 Price protection can't be read right now.");
        return void (await send(ctx, lpStatusText(status, cfg) + hedge, { reply_markup: statusKb(hedge !== '' || farm.hedgeAllowed(u.tgId)) }));
      }
      if (!farm.lpAllowed(u.tgId)) return void (await send(ctx, "💧 Yield farming isn't open for new deposits right now."));
      const offer = await farm.lpOffer(u);
      const kb = new InlineKeyboard();
      for (const a of lpAmounts(offer)) kb.text(a.label, `lp:amt:${a.usd}`);
      await send(ctx, lpIntroText(offer, cfg), { reply_markup: kb });
    } catch (err) {
      console.error('[lp]', err);
      await send(ctx, `This can't be read right now: ${esc(errorText(err))}`);
    }
  };
  bot.command('yield', show);

  const on = (data: string | RegExp, fn: (ctx: Context & { match: RegExpMatchArray | string }, u: UserRow) => Promise<unknown>) =>
    bot.callbackQuery(data, async (ctx) => {
      await ctx.answerCallbackQuery();
      const u = await userOrPrompt(ctx);
      if (u) await fn(ctx, u);
    });

  on(/^(m:lp|lp:show)$/, (ctx) => show(ctx));

  on(/^lp:amt:(\d+|max)$/, async (ctx, u) => {
    try {
      const offer = await farm.lpOffer(u);
      const choice = ctx.match[1];
      // Whole-dollar amounts next to a limit may be a few cents off it by now: use the limit.
      const wanted = choice === 'max' ? offer.maxWei : BigInt(Math.floor((Number(choice) / offer.ethUsd) * 1e9)) * 1_000_000_000n;
      const amount = wanted > offer.maxWei ? offer.maxWei : wanted;
      if (!farm.lpAllowed(u.tgId) || offer.full || amount < offer.minWei) return show(ctx);
      pending.set(u.tgId, { amount, at: Date.now() });
      await send(ctx, lpConfirmText(amount, offer, cfg), { reply_markup: new InlineKeyboard().text('✅ Yes, start', 'lp:go').text('Cancel', 'lp:cancel') });
    } catch (err) {
      await send(ctx, `That didn't work: ${esc(errorText(err))}`);
    }
  });

  on('lp:cancel', async (ctx, u) => {
    pending.delete(u.tgId);
    await send(ctx, 'Cancelled. Nothing was changed.');
  });

  on('lp:go', async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    const p = pending.get(u.tgId);
    pending.delete(u.tgId);
    if (!p || Date.now() - p.at > CONFIRM_TTL_MS) return send(ctx, 'This expired. Please start again with 💧 Yield farming.');
    await send(ctx, 'Opening your position… This takes up to a minute.');
    background(async () => { try {
      const res = await farm.openLp(u, p.amount);
      await send(ctx, `✅ <b>${cfg.DRY_RUN ? 'Simulated' : "Done, you're earning fees"}</b>\n${txLines(res.results)}${res.note ? `\nℹ️ ${esc(res.note)}` : ''}`, { reply_markup: cfg.DRY_RUN ? undefined : new InlineKeyboard().text('💧 Show position', 'lp:show') });
    } catch (err) {
      const started = await farm.lpStatus(u).catch(() => null);
      await send(ctx, `⚠️ <b>That stopped:</b> ${esc(errorText(err))}\n${started ? 'Your money is still in your wallet. The bot checks within a few minutes and either finishes this or cancels it, and tells you which.' : 'Nothing was put in. Your money is still in your wallet.'}`);
    } });
  });

  on('lp:close', async (ctx, u) => {
    const s = await farm.lpStatus(u).catch(() => null);
    const worth = s ? ` It's worth about ${eth(s.valueWei)} ETH (${usdHtml(weiToUsd(s.valueWei, { eth: s.usdPerEth }))}) plus the fees waiting in it.` : '';
    await send(ctx, `📤 <b>Close your position?</b>\nEverything comes back to your wallet as ETH.${worth}`, { reply_markup: new InlineKeyboard().text('✅ Close it', 'lp:closego').text('Keep it', 'lp:show') });
  });

  on('lp:closego', async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    await send(ctx, 'Closing your position…');
    background(async () => { try {
      const res = await farm.closeLp(u);
      await send(ctx, `✅ <b>Closed.</b> The money is back in your wallet.\n${txLines(res.results)}${res.note ? `\nℹ️ ${esc(res.note)}` : ''}`);
    } catch (err) {
      await send(ctx, `⚠️ <b>Closing stopped:</b> ${esc(errorText(err))}\nYour money is still in your wallet or in the position. The bot keeps trying, or press Close again.`);
    } });
  });
}
