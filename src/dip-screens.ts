import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { addressUrl, txUrl } from './chain/addresses.js';
import type { UsdPrices } from './chain/price.js';
import type { Config } from './config.js';
import { dipPrice, sellPrice, type Coin, type DipRules } from './farm/dip.js';
import { errorText, type DipEvent, type DipStatus, type FarmService } from './farm/service.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';

// The screen of INKCOME's own dip fund. It shows the rule with the numbers from the settings, what the fund sees right
// now, what it holds and what it has done. Everything a user reads here can be checked on the fund's wallet.

/** An error text as it came from the network can hold raw bytes: only what can be read goes into a message. */
export const printable = (text: string) => text.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

/** "1,151,623", or "0.42" for less than one coin. */
export const coinAmount = (raw: bigint, coin: Pick<Coin, 'decimals'>) => {
  const n = Number(raw) / 10 ** coin.decimals;
  if (n >= 1 || n === 0) return Math.floor(n).toLocaleString('en-US');
  return n < 0.01 ? 'under 0.01' : String(Number(n.toPrecision(2)));
};
/** A coin's price is tiny in ETH, so it is shown per million coins: "0.01666". */
export const perMillion = (price: number) => String(Number((price * 1e6).toPrecision(4)));
/** A percentage or a number of days: one decimal at most. */
export const num = (n: number) => String(Number(n.toFixed(1)));
export const days = (n: number) => (n === 1 ? '1 day' : `${num(n)} days`);
export const times = (n: number) => (n === 1 ? 'once' : `${n} times`);
export const minutes = (ms: number) => {
  const m = Math.round(ms / 60_000);
  if (m % 60 === 0) return m === 60 ? 'hour' : `${m / 60} hours`;
  return m === 1 ? 'minute' : `${m} minutes`;
};
/** "an hour", "a minute", "2 hours". */
export const span = (ms: number) => minutes(ms).replace(/^hour$/, 'an hour').replace(/^minute$/, 'a minute');
export const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** "double" for 100%, otherwise "25% above". */
export const rise = (percent: number) => (percent === 100 ? 'has doubled' : `is ${num(percent)}% above what it was bought at`);
export const signed = (wei: bigint) => `${wei < 0n ? '-' : '+'}${eth(wei < 0n ? -wei : wei)}`;

/**
 * A price with its unit: "0.0166 ETH per million $INKCOME" for a coin that costs next to nothing, "41.2 ETH per kBTC"
 * for one that doesn't. `bold` puts the number in bold.
 */
export function pricePer(price: number, coin: Pick<Coin, 'symbol'>, bold = false): string {
  const [amount, unit] = price < 0.001 ? [perMillion(price), `per million ${esc(coin.symbol)}`] : [String(Number(price.toPrecision(4))), `per ${esc(coin.symbol)}`];
  return bold ? `<b>${amount} ETH</b> ${unit}` : `${amount} ETH ${unit}`;
}

/** Why a fund doesn't buy in a dip because of its own protection, or null when that isn't the reason. */
function heldBackLine(s: DipStatus): string | null {
  const why = s.decision?.kind === 'wait' ? s.decision.why : null;
  if (why === 'buying-off') return '⏸ <b>Buying is paused.</b> The fund still sells what it holds by its rule.';
  if (why === 'crash-stop') return `🛟 <b>Crash stop.</b> The fund spent ${eth(s.fall?.spentWei ?? 0n)} ETH in this fall, which is as much as its rule allows (${num(s.rules.crashStopPercent ?? 100)}% of its ETH). It buys again after the price has been back at its average.`;
  if (why === 'stop-near') return '✂️ <b>At the stop-loss.</b> The price has just fallen to it. The fund buys nothing now, and sells in a few minutes if the price stays there.';
  if (why === 'stopped-out') return '✂️ <b>Stopped out.</b> The stop-loss sold in this fall. The fund buys again after the price has been back at its average.';
  return null;
}

/**
 * What a fund sees right now and what it will do, for a user's fund. INKCOME's own screen says the same in its own
 * words (dipText below), which its tests know by heart.
 */
export function dipNowLines(s: DipStatus): string[] {
  const { coin, rules, market } = s;
  if (!market) return [`The pool gives no price for ${esc(coin.symbol)} right now, so the fund waits.`];
  const now = [`Price: ${pricePer(market.price, coin, true)}`];
  if (market.average === null && s.loadingHistory) {
    now.push("⏳ The bot is still reading this coin's price history from the chain. Look again in a minute.");
  } else if (market.average === null && market.readyAt === null) {
    now.push("⏳ <b>Not buying right now.</b> The bot's price history for this coin has holes (the bot was off, or the network didn't answer). It is filling them in and buys again after that.");
  } else if (market.average === null) {
    now.push(`⏳ <b>Not buying yet.</b> The fund needs ${days(rules.averageDays)} of price history for this coin, to know what a dip is. It has that from ${when(market.readyAt!)}.`);
    if (rules.buying === false) now.push(heldBackLine({ ...s, decision: { kind: 'wait', why: 'buying-off' } })!);
  } else {
    const gap = (market.price / market.average - 1) * 100;
    now.push(`${num(rules.averageDays)}-day average: ${pricePer(market.average, coin)}, so the price is <b>${num(Math.abs(gap))}% ${gap < 0 ? 'under' : 'over'}</b> it`);
    const d = s.decision;
    const again = s.retryAt ? ` The last try didn't work; the next one is at ${when(s.retryAt)}.` : '';
    const heldBack = heldBackLine(s);
    if (heldBack) now.push(heldBack);
    else if (d?.kind === 'buy') now.push(`🟢 <b>A dip.</b> The fund buys for ${eth(d.wei)} ETH next.${again}`);
    else if (d?.kind === 'sell' && d.stop) now.push(`✂️ <b>A purchase has fallen to the stop-loss.</b> The fund sells it next.${again}`);
    else if (d?.kind === 'sell') now.push(`🟢 <b>A purchase has risen enough.</b> The fund sells it next.${again}`);
    else if (d?.kind === 'wait' && d.why === 'pause') now.push(`⏸ The fund traded less than ${span(rules.tradeEveryMs)} ago. It looks again after that.`);
    else if (d?.kind === 'wait' && d.why === 'no-cash') now.push(`🟡 <b>A dip, but nothing to buy with.</b> The fund needs at least ${eth(rules.minBuyWei)} ETH waiting.`);
    else now.push(`🟡 <b>Waiting for a dip.</b> It buys below ${pricePer(dipPrice(rules, market.average), coin)}.`);
  }
  return now;
}

/** " In one fall it spends at most half of its ETH…", or nothing without a crash stop. */
export const crashStopLine = (r: DipRules) => ((r.crashStopPercent ?? 100) < 100 ? ` In one fall it spends at most ${num(r.crashStopPercent!)}% of its ETH, and buys again once the price has been back at its average.` : '');

export function dipRuleText(coin: Coin, r: DipRules): string {
  return `The fund collects ETH and waits. When ${esc(coin.symbol)}'s price is ${num(r.dipPercent)}% or more under its ${num(r.averageDays)}-day average, it buys: ${num(r.buyPercent)}% of its waiting ETH at a time (at least ${eth(r.minBuyWei)}, at most ${eth(r.maxBuyWei)} ETH), at most one purchase or sale every ${minutes(r.tradeEveryMs)}. Each purchase is sold again when the price ${rise(r.sellAtPercent)}, and that ETH waits for the next dip.${crashStopLine(r)} Nothing is taken out of the fund.`;
}

export function dipText(s: DipStatus, prices: UsdPrices | null, admin?: { mode: Config['DIP_ENABLED']; dryRun: boolean }): string {
  const { coin, rules, market } = s;
  const usd = (wei: bigint) => (prices && wei > 0n ? ` (${usdHtml(weiToUsd(wei, prices))})` : '');
  const sections = [`📉 <b>INKCOME dip fund</b>\n\n${dipRuleText(coin, rules)}`];

  const now: string[] = [];
  if (!market) {
    now.push(`The pool gives no price for ${esc(coin.symbol)} right now, so the fund waits.`);
  } else {
    now.push(`Price: <b>${perMillion(market.price)} ETH</b> per million ${esc(coin.symbol)}`);
    if (market.average === null && s.loadingHistory) {
      now.push("⏳ The bot has just started and is still reading this coin's price history. Look again in a minute.");
    } else if (market.average === null && market.readyAt === null) {
      now.push("⏳ <b>Not buying right now.</b> The bot's price history for this coin has holes (the bot was off, or the network didn't answer). It is filling them in and buys again after that.");
    } else if (market.average === null) {
      now.push(`⏳ <b>Not buying yet.</b> The fund needs ${days(rules.averageDays)} of price history for this coin, to know what a dip is. It has that from ${when(market.readyAt!)}.`);
    } else {
      const gap = (market.price / market.average - 1) * 100;
      now.push(`${num(rules.averageDays)}-day average: ${perMillion(market.average)}, so the price is <b>${num(Math.abs(gap))}% ${gap < 0 ? 'under' : 'over'}</b> it`);
      const d = s.decision;
      const again = s.retryAt ? ` The last try didn't work; the next one is at ${when(s.retryAt)}.` : '';
      const heldBack = heldBackLine(s);
      if (heldBack) now.push(heldBack);
      else if (d?.kind === 'buy') now.push(`🟢 <b>A dip.</b> The fund buys for ${eth(d.wei)} ETH next.${again}`);
      else if (d?.kind === 'sell') now.push(`🟢 <b>A purchase has risen enough.</b> The fund sells it next.${again}`);
      else if (d?.kind === 'wait' && d.why === 'pause') now.push(`⏸ The fund traded less than ${span(rules.tradeEveryMs)} ago. It looks again after that.`);
      else if (d?.kind === 'wait' && d.why === 'no-cash') now.push(`🟡 <b>A dip, but nothing to buy with.</b> The fund needs at least ${eth(rules.minBuyWei)} ETH waiting.`);
      else now.push(`🟡 <b>Waiting for a dip.</b> It buys below ${perMillion(dipPrice(rules, market.average))} ETH per million.`);
    }
  }
  sections.push(`<b>Now</b>\n${now.join('\n')}`);

  const holds = [`ETH waiting for a dip: <b>${eth(s.cashWei)} ETH</b>${usd(s.cashWei)}`];
  if (s.coinsHeld > 0n || s.lots.length) {
    const worth = market ? BigInt(Math.floor((Number(s.coinsHeld) / 10 ** coin.decimals) * market.price * 1e18)) : null;
    holds.push(`${esc(coin.symbol)}: <b>${coinAmount(s.coinsHeld, coin)}</b>${worth === null ? '' : `, worth about ${eth(worth)} ETH${usd(worth)}`}`);
    if (s.lots.length) {
      const next = Math.min(...s.lots.map((l) => sellPrice(rules, l)));
      holds.push(`In ${s.lots.length === 1 ? '1 purchase' : `${s.lots.length} purchases`}. The next one is sold at ${perMillion(next)} ETH per million.`);
    }
  } else {
    holds.push(`${esc(coin.symbol)}: none yet`);
  }
  sections.push(`<b>The fund holds</b>\n${holds.join('\n')}`);

  const t = s.totals;
  const soFar = t.buys === 0 ? 'No purchase yet.' : `Bought ${times(t.buys)} for ${eth(t.spentWei)} ETH.`;
  const sold = t.sells === 0 ? '' : ` Sold ${times(t.sells)} for ${eth(t.receivedWei)} ETH; those had cost ${eth(t.soldCostWei)} ETH (<b>${signed(t.receivedWei - t.soldCostWei)} ETH</b>).`;
  sections.push(`<b>So far</b>\n${soFar}${sold}`);

  sections.push(`Check it yourself: <a href="${addressUrl(s.wallet)}">the fund's wallet</a> shows every purchase and sale.`);
  sections.push("<i>The numbers of the rule can change. A fund like this can lose value when the coin keeps falling, and it is no promise about the coin's price.</i>");
  if (admin) {
    const who = admin.mode === 'on' ? 'working, and every user can see this screen' : admin.mode === 'admin' ? 'working, and only you can see this screen' : 'off';
    sections.push(`<b>Only you see this (admin)</b>
Dip fund: ${who}${admin.dryRun ? ' (test mode: it only simulates)' : ''}
To add to the fund, send ETH on the <b>Ink network</b> to its wallet:
${code(s.wallet)}
The bot has no command that takes ETH or coins out of it again. ${eth(s.gasReserveWei)} ETH always stays there for gas.
The numbers are settings (DIP_… in Railway): a change takes effect when the bot restarts.`);
  }
  return sections.join('\n\n');
}

/** What the admin is told when the fund bought, sold, or couldn't. */
export function dipEventText(e: DipEvent, prices: UsdPrices | null, feePercent = 0): string {
  const usd = (wei: bigint) => (prices ? ` (${usdHtml(weiToUsd(wei, prices))})` : '');
  const symbol = esc(e.coin.symbol);
  if (e.kind === 'crash-stop') {
    return `🛟 <b>${e.fund ? `Your ${symbol} dip fund` : 'The dip fund'} stopped buying for now</b>
It spent ${eth(e.spentWei)} ETH${usd(e.spentWei)} in this fall, which is as much as its rule allows (${num(e.percent)}% of its ETH). The rest stays safe if the coin keeps falling.
It still sells what it holds, and buys again after the price has been back at its average.`;
  }
  if (e.fund) {
    // A user's own fund: said to its owner.
    const fee = feePercent > 0 ? ` Our fee of ${num(feePercent)}% is in that.` : '';
    if (e.kind === 'failed') {
      return `📉 <b>Your ${symbol} dip fund couldn't ${e.what === 'buy' ? 'buy' : 'sell'}</b>
It tried three times. The last answer was:
${esc(printable(e.error))}
Its ETH and coins are still in your wallet. It tries again every ${e.stop ? '5 minutes' : 'hour'}. If a trade went through after all, the records correct themselves from what your wallet holds.`;
    }
    if (e.kind === 'bought') {
      return `📉 <b>Your dip fund bought ${coinAmount(e.coins, e.coin)} ${symbol}</b>
<a href="${txUrl(e.result.hash!)}">Bought</a> for ${eth(e.wei)} ETH${usd(e.wei)}.${fee} The price is ${num(e.underPercent)}% under its average.`;
    }
    const kept = e.receivedWei - BigInt(Math.floor(Number(e.receivedWei) * (feePercent / 100)));
    if (e.stop) {
      return `✂️ <b>Your dip fund sold ${coinAmount(e.coins, e.coin)} ${symbol} at its stop-loss</b>
<a href="${txUrl(e.result.hash!)}">Sold</a> for ${eth(e.receivedWei)} ETH${usd(e.receivedWei)}. They had cost ${eth(e.costWei)} ETH: <b>${signed(e.receivedWei - e.costWei)} ETH</b>.${feePercent > 0 ? ` After our fee of ${num(feePercent)}%, ${eth(kept)} ETH` : ' The ETH'} stays in the fund. It buys again after the price has been back at its average.`;
    }
    if (e.freedWei) {
      return `📈 <b>Your dip fund sold ${coinAmount(e.coins, e.coin)} ${symbol}</b>
<a href="${txUrl(e.result.hash!)}">Sold</a> for ${eth(e.receivedWei)} ETH${usd(e.receivedWei)}. They had cost ${eth(e.costWei)} ETH: <b>${signed(e.receivedWei - e.costWei)} ETH</b>.
The profit${feePercent > 0 ? ` after our fee of ${num(feePercent)}%` : ''}, <b>${eth(e.freedWei)} ETH</b>, is free in your wallet, as you set it. The rest waits for the next dip.`;
    }
    return `📈 <b>Your dip fund sold ${coinAmount(e.coins, e.coin)} ${symbol}</b>
<a href="${txUrl(e.result.hash!)}">Sold</a> for ${eth(e.receivedWei)} ETH${usd(e.receivedWei)}. They had cost ${eth(e.costWei)} ETH: <b>${signed(e.receivedWei - e.costWei)} ETH</b>.${feePercent > 0 ? ` After our fee of ${num(feePercent)}%, ${eth(kept)} ETH` : ' The ETH'} waits for the next dip.`;
  }
  if (e.kind === 'failed') {
    return `📉 <b>The dip fund couldn't ${e.what === 'buy' ? 'buy' : 'sell'}</b>
It tried three times. The last answer was:
${esc(printable(e.error))}
The fund's ETH and coins stay in its wallet. It tries again every hour. If a trade went through after all, the records correct themselves from what the wallet holds.`;
  }
  if (e.kind === 'bought') {
    return `📉 <b>The dip fund bought ${coinAmount(e.coins, e.coin)} ${symbol}</b>
<a href="${txUrl(e.result.hash!)}">Bought</a> for ${eth(e.wei)} ETH${usd(e.wei)}. The price is ${num(e.underPercent)}% under its average.`;
  }
  const profit = e.receivedWei - e.costWei;
  return `📈 <b>The dip fund sold ${coinAmount(e.coins, e.coin)} ${symbol}</b>
<a href="${txUrl(e.result.hash!)}">Sold</a> for ${eth(e.receivedWei)} ETH${usd(e.receivedWei)}. They had cost ${eth(e.costWei)} ETH: <b>${signed(profit)} ETH</b>. The ETH waits for the next dip.`;
}

export function registerDipScreens(bot: Bot, d: {
  cfg: Config;
  farm: FarmService;
  isAdmin: (ctx: Context) => boolean;
  send: (ctx: Context, html: string, extra?: { reply_markup?: InlineKeyboard }) => Promise<unknown>;
}): void {
  const { cfg, farm, isAdmin, send } = d;

  const show = async (ctx: Context) => {
    try {
      const [status, prices] = await Promise.all([farm.dipStatus(), farm.prices()]);
      const admin = isAdmin(ctx) ? { mode: cfg.DIP_ENABLED, dryRun: cfg.DRY_RUN } : undefined;
      await send(ctx, dipText(status, prices, admin), { reply_markup: new InlineKeyboard().text('🔄 Refresh', 'dip:own').text('⬅️ Dip funds', 'm:dip') });
    } catch (err) {
      console.error('[dip]', err);
      await send(ctx, `The dip fund can't be read right now: ${esc(errorText(err))}`);
    }
  };

  // Hidden until the fund is switched on for this user, like an unknown command. /dip and the 📉 button open the list
  // of the user's own funds (dip-fund-screens.ts), which has a button to this screen.
  const allowed = (ctx: Context) => ctx.from !== undefined && farm.dipAllowed(ctx.from.id);
  bot.command('dipfund', (ctx, next) => (allowed(ctx) ? show(ctx) : next()));
  bot.callbackQuery('dip:own', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (allowed(ctx)) await show(ctx);
  });
}
