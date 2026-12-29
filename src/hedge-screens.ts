import { InlineKeyboard, type Bot, type Context } from 'grammy';
import type { HedgeStatus } from './farm/hedge.js';
import { errorText, type FarmService, type HedgeEvent, type HedgeOffer } from './farm/service.js';
import type { TxResult } from './farm/types.js';
import type { Config } from './config.js';
import type { UserRow } from './db.js';
import { esc, eth, usdHtml, weiToUsd } from './format.js';

// The "Price protection" screens: a switch on a Yield farming position. Everything here is shown to the user before
// their money moves, so it says what they give up and what can go wrong.

const CONFIRM_TTL_MS = 10 * 60_000;
/** Under this share of the bet, the screen warns that the cushion is getting thin. */
const THIN_SHARE = 0.15;
/** About this share of a position is ETH; the rest is dollars. Only for telling how big a position must be. */
const ETH_SHARE = 0.45;

type HedgeConfig = Pick<Config, 'HEDGE_MARGIN_PERCENT'>;

export function hedgeIntroText(o: HedgeOffer, cfg: HedgeConfig): string {
  const at = { eth: o.ethUsd };
  const intro = `🛡 <b>Price protection</b>

Your position holds ETH, so it loses dollars when ETH falls. With protection on, the bot places a bet on Nado (an exchange on Ink) that pays when ETH falls. What your position loses from a price drop, the bet pays back. You keep earning fees.

<b>What you give up</b>
• If ETH rises, the bet loses what your position gains. You stay about where you are in dollars.
• The bet needs a cushion on Nado, worth ${cfg.HEDGE_MARGIN_PERCENT}% of your position. It earns nothing there and comes back when you switch protection off.
• It isn't exact: the bet follows your position in steps of about $100, and you can still lose a few percent.
• If ETH rises a lot, the bet's losses eat into the cushion. Before Nado would close the bet by force, the bot makes it smaller and tells you. From then on you are protected less.
• Switching off takes up to half an hour, because that's how long Nado needs to send the cushion back. Nado keeps 1 USDT0 of it.
• Nado is a separate service with risks of its own. While protection is on, the cushion is held by Nado, not in your wallet.`;
  if (o.blocked === 'position') return `${intro}\n\nProtection needs an open 💧 Yield farming position. Open one first.`;
  if (o.blocked === 'small') {
    const need = Math.ceil((o.minBetEth * o.ethUsd) / ETH_SHARE / 10) * 10;
    return `${intro}\n\n<b>Your position is too small for this.</b> Nado takes no bet under $100, so the position has to be worth about $${need} or more.`;
  }
  const cushion = `${eth(o.marginWei)} ETH (${usdHtml(weiToUsd(o.marginWei, at))})`;
  if (o.blocked === 'eth') {
    return `${intro}\n\n<b>You need ${cushion} free in your wallet for the cushion</b>, on top of what's kept for gas. You have ${eth(o.freeWei)} ETH free.`;
  }
  return `${intro}\n\n<b>Switch it on?</b>\n• Cushion: ${cushion} of your free ETH goes to Nado as USDT0.\n• Bet: against ${o.betEth.toFixed(3)} ETH (${usdHtml(o.betEth * o.ethUsd)}), the ETH your position holds now.`;
}

/** The lines about protection on the Yield farming screen. */
export function hedgeStatusText(h: HedgeStatus): string {
  const cushion = usdHtml(Math.max(0, h.equityUsd));
  switch (h.row.step) {
    case 'funding':
      return '🛡 <b>Price protection:</b> ⏳ being switched on. The cushion is on its way to Nado.';
    case 'closing':
      return '🛡 <b>Price protection:</b> ⏳ being switched off.';
    case 'withdrawing':
      return `🛡 <b>Price protection is off.</b> ${usdHtml(Number(h.row.expectUsdt0) / 1e6)} is on its way back from Nado. That takes up to half an hour.`;
    case 'open': {
      const put = `you sent ${usdHtml(Number(h.row.marginUsdt0) / 1e6)}`;
      if (h.shortEth < 0.0005) {
        // No bet: the position holds too little ETH, or (after the bet was cut) the cushion carries too little.
        const why = h.row.reducedAt !== null
          ? 'the cushion on Nado may be too small for the smallest bet, or your position holds too little ETH at this price. To start over with a full cushion, switch protection off and on again.'
          : 'at this price your position holds too little ETH to bet against. The bot places one again when that changes.';
        return `🛡 <b>Price protection is on</b>, with no bet right now: ${why}\nCushion on Nado: <b>${cushion}</b> (${put}).`;
      }
      const thin = h.marginShare !== null && h.marginShare < THIN_SHARE ? '\n⚠️ The cushion is getting thin. If ETH keeps rising, the bot makes the bet smaller.' : '';
      return `🛡 <b>Price protection is on.</b>\nBet against ETH's fall: <b>${h.shortEth.toFixed(3)} ETH</b> (${usdHtml(h.shortEth * h.price)})\nCushion on Nado: <b>${cushion}</b> (${put})${thin}`;
    }
  }
}

export function hedgeEventText(e: HedgeEvent, txLines: (r: TxResult[]) => string): string {
  const note = e.note ? `\nℹ️ ${esc(e.note)}` : '';
  const lines = e.results.length ? `\n${txLines(e.results)}` : '';
  switch (e.kind) {
    case 'on':
      return `🛡 <b>Price protection is on</b>\n${usdHtml(e.usd ?? 0)} went to Nado as the cushion.${lines}${note}`;
    case 'cancelled':
      return '🛡 <b>Price protection was not switched on</b>\nNothing went to Nado, and your ETH is still in your wallet. You can start again under 💧 Yield farming.';
    case 'thin':
      return e.ended
        ? "🛡 <b>Your protection's bet was ended</b>\nETH rose, and the bet's losses have eaten into the cushion on Nado. What is left of it no longer carries the smallest bet Nado takes, so the bot ended the bet. Your position is not protected against a fall right now.\nTo protect it again, switch protection off and on again under 💧 Yield farming."
        : "🛡 <b>Your protection was made smaller</b>\nETH rose, and the bet's losses have eaten into the cushion on Nado. To keep Nado from closing the bet by force, the bot made it smaller. Your position is now only partly protected against a fall.\nTo protect all of it again, switch protection off and on again under 💧 Yield farming.";
    case 'off':
      return (e.usd ?? 0) > 0
        ? `🛡 <b>Price protection is off</b>\n${usdHtml(e.usd ?? 0)} came back from Nado.${lines}${note}`
        : `🛡 <b>Price protection is off</b>\nNothing was left on Nado to send back.${lines}${note}`;
    case 'unseen':
      return `🛡 <b>Price protection is off</b>\nNado has sent back ${usdHtml(e.usd ?? 0)}. The bot didn't see it arrive by itself: it landed while the bot was working on your wallet, so it may have been swapped to ETH already. Any USDT0 that was in your wallet was turned into ETH now. Please check your balance.${lines}${note}`;
    case 'failed':
      return `🛡 <b>Price protection needs another try</b>\n${esc(e.note ?? '')}\nThe bot tries again every few minutes. Until then the bet may not match your position.`;
  }
}

export function registerHedgeScreens(bot: Bot, d: {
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
  const offered = new Map<number, number>();
  const back = () => new InlineKeyboard().text('💧 Show position', 'lp:show');

  const on = (data: string, fn: (ctx: Context, u: UserRow) => Promise<unknown>) =>
    bot.callbackQuery(data, async (ctx) => {
      await ctx.answerCallbackQuery();
      const u = await userOrPrompt(ctx);
      if (u) await fn(ctx, u);
    });

  on('hg:show', async (ctx, u) => {
    // Looking again starts over: an earlier confirmation only counts for the screen it was shown on.
    offered.delete(u.tgId);
    try {
      const status = await farm.hedgeStatus(u);
      if (status) {
        const kb = status.row.step !== 'withdrawing' ? new InlineKeyboard().text('🛡 Switch off', 'hg:off').text('💧 Show position', 'lp:show') : back();
        return void (await send(ctx, hedgeStatusText(status), { reply_markup: kb }));
      }
      if (!farm.hedgeAllowed(u.tgId)) return void (await send(ctx, "🛡 Price protection can't be switched on right now.", { reply_markup: back() }));
      const offer = await farm.hedgeOffer(u);
      if (offer.blocked) return void (await send(ctx, hedgeIntroText(offer, cfg), { reply_markup: back() }));
      offered.set(u.tgId, Date.now());
      await send(ctx, hedgeIntroText(offer, cfg), { reply_markup: new InlineKeyboard().text('✅ Yes, switch on', 'hg:go').text('Cancel', 'lp:show') });
    } catch (err) {
      console.error('[hedge]', err);
      await send(ctx, `This can't be read right now: ${esc(errorText(err))}`, { reply_markup: back() });
    }
  });

  on('hg:go', async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    const at = offered.get(u.tgId);
    offered.delete(u.tgId);
    if (!at || Date.now() - at > CONFIRM_TTL_MS) return send(ctx, 'This expired. Please start again under 💧 Yield farming.', { reply_markup: back() });
    await send(ctx, 'Switching protection on… This takes up to a minute.');
    background(async () => { try {
      const res = await farm.hedgeOn(u);
      const text = res.note?.kind === 'cancelled'
        ? hedgeEventText({ user: u, kind: 'cancelled', results: res.results }, txLines)
        : hedgeEventText({ user: u, kind: 'on', usd: res.note?.usd, note: res.note?.note, results: res.results }, txLines);
      await send(ctx, text, { reply_markup: back() });
    } catch (err) {
      // From the bot's own records: Nado may be the very thing that can't be reached.
      const started = farm.hedgeStep(u.tgId) !== null;
      await send(ctx, `⚠️ <b>That stopped:</b> ${esc(errorText(err))}\n${started ? 'The bot checks within a few minutes and either finishes this or cancels it, and tells you which.' : 'Nothing went to Nado. Your ETH is still in your wallet.'}`, { reply_markup: back() });
    } });
  });

  on('hg:off', (ctx) => send(ctx, "🛡 <b>Switch price protection off?</b>\nThe bet is ended now. The cushion comes back from Nado within about half an hour and is turned into ETH. Until you switch it on again, your position follows ETH's price.", {
    reply_markup: new InlineKeyboard().text('✅ Switch off', 'hg:offgo').text('Keep it on', 'lp:show'),
  }));

  on('hg:offgo', async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    await send(ctx, 'Switching protection off…');
    background(async () => { try {
      const res = await farm.hedgeOff(u);
      const n = res.note;
      const text = n?.kind === 'requested'
        ? `🛡 <b>The bet is ended.</b>\n${usdHtml(n.usd ?? 0)} is on its way back from Nado. That takes up to half an hour; you get a message when it has arrived.`
        : hedgeEventText({ user: u, kind: 'off', usd: n?.usd, note: n?.note, results: res.results }, txLines);
      await send(ctx, text, { reply_markup: back() });
    } catch (err) {
      // Only a protection that has started to end is finished by the bot itself.
      const step = farm.hedgeStep(u.tgId);
      const next = step === null ? 'There is nothing to switch off right now.'
        : step === 'open' || step === 'funding' ? 'Protection is still on. Please try again in a minute under 🛡 Price protection.'
          : 'The bot keeps trying every few minutes. You can also try again yourself under 🛡 Price protection.';
      await send(ctx, `⚠️ <b>Switching off stopped:</b> ${esc(errorText(err))}\n${next}`, { reply_markup: new InlineKeyboard().text('🛡 Price protection', 'hg:show').text('💧 Show position', 'lp:show') });
    } });
  });
}
