import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { formatEther, getAddress, isAddress, parseEther } from 'viem';
import { addressUrl } from './chain/addresses.js';
import type { UsdPrices } from './chain/price.js';
import type { Config } from './config.js';
import type { Db, DipFundRow, UserRow } from './db.js';
import { CoinProblem, CoinRefused, DIP_PRESETS, isDipPreset, isNumberOption, sellPrice, stopPrice, type DipPreset, type DipRules, type FundOptions, type NumberOption } from './farm/dip.js';
import { errorText, type Deposit, type DipClosed, type DipOffer, type DipOpened, type DipStatus, type FarmService } from './farm/service.js';
import type { TxResult } from './farm/types.js';
import { coinAmount, crashStopLine, days, dipNowLines, minutes, num, pricePer, printable, rise, signed, span, times } from './dip-screens.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';
import { walletLine } from './wallet-screens.js';

// Users' own dip funds: the list behind the 📉 button, opening a fund step by step, its screen, adding and taking out
// ETH, and closing it. Everything here is read before money moves, so it says plainly what can go wrong. A coin's name
// and symbol come from its contract, where anyone can write anything: they are always escaped.

const FLOW_TTL_MS = 10 * 60_000;

type FundsConfig = Pick<Config, 'DIP_MAX_FUNDS' | 'dipMaxFundWei' | 'dipMinFundWei' | 'dipTestTradeWei' | 'dipFeePpm' | 'gasReserveWei' | 'DRY_RUN'>;
const feePercent = (cfg: Pick<Config, 'dipFeePpm'>) => Number(cfg.dipFeePpm) / 10_000;
const usdTag = (wei: bigint, prices: UsdPrices | null) => (prices && wei > 0n ? ` (${usdHtml(weiToUsd(wei, prices))})` : '');
const percent = (n: number) => (Number.isFinite(n) ? (n < 0.1 ? 'less than 0.1%' : `about ${num(n)}%`) : 'more than the pool can take');
/** "25% under, sold when the price has doubled". */
const styleLine = (r: DipRules) => `buys when the price is ${num(r.dipPercent)}% or more under its ${num(r.averageDays)}-day average, sells a purchase when the price ${rise(r.sellAtPercent)}`;
const presetLabel = (preset: string) => DIP_PRESETS[isDipPreset(preset) ? preset : 'balanced'].label;
/** The style's name, and whether its owner changed something about its rule. */
const styleName = (preset: string, o: FundOptions) => `${presetLabel(preset)}${Object.keys(o).some(isNumberOption) ? ', with your own numbers' : ''}`;
/** What a rule does beyond buying dips and selling rises. Nothing for a rule that has none of it. */
const extraLines = (r: DipRules, o: FundOptions) =>
  `${crashStopLine(r)}${r.stopLossPercent ? ` Stop-loss: a purchase is sold, at a loss, when the price is ${num(r.stopLossPercent)}% under what it was bought at.` : ''}${o.profits === 'free' ? ' The profit of each sale becomes free in your wallet.' : ''}`;

// ---------------- The options of a rule ----------------

interface OptionWords {
  button: string;
  title: string;
  about: string;
  /** The value in words, for the button and the list. */
  show: (n: number) => string;
  /** What to type for a value of one's own. */
  ask: string;
}
const everyText = (m: number) => (m % 1440 === 0 && m > 1440 ? `${m / 1440} days` : m === 1440 ? '1 day' : span(m * 60_000).replace(/^an hour$/, '1 hour'));
export const OPTION_WORDS: Record<NumberOption, OptionWords> = {
  dipPercent: { button: '📉 Dip', title: 'How deep a dip must be', about: "The fund buys when the price is this far under its average. A shallow dip comes more often, and it loses more when the coin keeps falling: in one test on ETH's real prices, waiting for 15% earned, and 5% or 10% lost.", show: (n) => `${num(n)}%`, ask: 'a percentage' },
  averageDays: { button: '📊 Average', title: 'The average a dip is measured against', about: 'A short average forgets a fall quickly, so the fund calls a low price normal again after a day or two. A long one remembers what the coin was worth for weeks. The coin needs this much price history before the fund buys.', show: (n) => days(n), ask: 'a number of days' },
  buyPercent: { button: '🛒 One purchase', title: 'How much one purchase spends', about: "This share of the fund's waiting ETH, within the least and the most per purchase. Small purchases spread the risk over a longer fall.", show: (n) => `${num(n)}%`, ask: 'a percentage' },
  maxBuyEth: { button: '🔝 At most', title: 'The most one purchase spends', about: "A big purchase moves a small coin's price against you, and is worth attacking for others. That is why there is an upper limit.", show: (n) => `${Number(n.toFixed(6))} ETH`, ask: 'an amount of ETH' },
  sellAtPercent: { button: '💰 Sell at', title: 'When a purchase is sold', about: "When the price is this far above what the purchase was bought at. Such a sale never brings less than the purchase cost after our fee. With a low number the pool's own fee (1% each way in a hookit pool) takes a large part of the profit.", show: (n) => `+${num(n)}%`, ask: 'a percentage' },
  tradeEveryMinutes: { button: '⏱ Pause', title: 'The pause between trades', about: 'At most one purchase or sale in this time. A short pause spends the ETH early in a fall, a long one spreads it out.', show: everyText, ask: 'a number of minutes' },
  crashStopPercent: { button: '🛟 Crash stop', title: 'The crash stop', about: "In one fall, the fund spends at most this share of its ETH. After that it only sells, until the price has been back at its average. So a coin that never recovers can't take everything.", show: (n) => (n >= 100 ? 'off' : `${num(n)}%`), ask: 'a percentage' },
  stopLossPercent: { button: '✂️ Stop-loss', title: 'The stop-loss', about: 'A purchase is sold <b>at a loss</b> when the price is this far under what it was bought at, and nothing is bought again until the price has been back at its average. It limits what a dying coin costs you. It also sells in falls that would have recovered. The sale is made at the price of that moment, which can be lower.', show: (n) => (n === 0 ? 'off' : `-${num(n)}%`), ask: 'a percentage' },
};
const optionExample = (key: NumberOption) => (key === 'maxBuyEth' ? '0.01' : key === 'tradeEveryMinutes' ? '45' : key === 'averageDays' ? '5' : '40');
/** What each number is right now, whether from the style, the settings or its owner. */
export function optionValues(r: DipRules): Record<NumberOption, number> {
  return {
    dipPercent: r.dipPercent, averageDays: r.averageDays, buyPercent: r.buyPercent, maxBuyEth: Number(formatEther(r.maxBuyWei)), sellAtPercent: r.sellAtPercent,
    tradeEveryMinutes: r.tradeEveryMs / 60_000, crashStopPercent: r.crashStopPercent ?? 100, stopLossPercent: r.stopLossPercent ?? 0,
  };
}

/** The overview of a rule's options. */
export function dipOptionsText(symbol: string, preset: string, o: FundOptions, r: DipRules): string {
  const v = optionValues(r);
  const lines = (Object.keys(OPTION_WORDS) as NumberOption[]).map((k) => `${OPTION_WORDS[k].button}: <b>${OPTION_WORDS[k].show(v[k])}</b>${o[k] !== undefined ? ' (yours)' : ''}`);
  return `🔧 <b>The rule of your ${esc(symbol)} fund</b>
Style: ${styleName(preset, o)}

${lines.join('\n')}
♻️ Profits: <b>${o.profits === 'free' ? 'free in your wallet after each sale' : 'stay in the fund for the next dip'}</b>
${o.buying === false ? '⏸ Buying: <b>paused</b>' : '▶️ Buying: <b>on</b>'}

Press one to read what it does and to change it. Purchases the fund already holds are sold by the new rule too.`;
}

export function dipOptionText(key: NumberOption, r: DipRules, limits: { min: number; max: number }): string {
  const w = OPTION_WORDS[key];
  return `${w.button.split(' ')[0]} <b>${w.title}</b>
Now: <b>${w.show(optionValues(r)[key])}</b>

${w.about}

Pick one, or type your own (${w.show(limits.min)} to ${w.show(limits.max)}).`;
}

const WARNINGS = (fee: number, testWei: bigint) => `⚠️ <b>Read this first</b>
• You can lose money. A coin can fall and never come back, and small coins can go to zero.
• The bot does not know why a price falls. It only follows the rule.
• Anyone can make a coin, also coins made to trap buyers. Before a fund opens, the bot makes one tiny test trade (${eth(testWei)} ETH, bought and sold right away, which costs a few cents). That shows the coin can be sold today. It can't know what the coin's maker changes tomorrow.${fee > 0 ? `\n• Our fee is ${num(fee)}% of each purchase and sale.` : ''}`;

/** Said before a fund opens, when the wallet already holds the coin: those coins will be the fund's to sell. */
const heldNote = (o: DipOffer) =>
  `⚠️ Your wallet already holds <b>${coinAmount(o.heldCoins, o.coin)} ${esc(o.coin.symbol)}</b>. With a fund for this coin they belong to the fund: it sells them when the price has risen by as much as its style says, and when you close the fund and choose to sell. If you want to keep them, move them out of this wallet first.`;

/** The list of a user's funds, behind the 📉 button. */
export function dipHubText(funds: DipFundRow[], canOpen: boolean, cfg: FundsConfig): string {
  const mine = funds.length
    ? funds.map((f) => `• <b>${esc(f.symbol)}</b>: ${eth(f.cashWei)} ETH waiting for a dip`).join('\n')
    : canOpen ? 'You have none yet.' : 'You have none.';
  const open = !canOpen ? '\n\nNew funds are closed right now. Funds that are open keep working and can be closed at any time.'
    : funds.length >= cfg.DIP_MAX_FUNDS ? `\n\nYou have ${funds.length} funds, which is the most one wallet can have.` : '';
  return `📉 <b>Dip funds</b>

A dip fund waits with some of the ETH in your wallet. When its coin's price falls far under its average, it buys a little. When a purchase has risen enough, it sells it again, and that ETH waits for the next dip. You can have one for any Ink coin with a pool the bot can trade in, up to ${cfg.DIP_MAX_FUNDS} at a time.

<b>Your funds</b>
${mine}${open}`;
}

export function dipAskCoinText(cfg: FundsConfig): string {
  return `➕ <b>Open a dip fund</b>
Send me the coin's contract address on Ink (it starts with 0x).

${WARNINGS(feePercent(cfg), cfg.dipTestTradeWei)}`;
}

/** What the bot found out about the coin, and the question how much ETH the fund may use. */
export function dipOfferText(o: DipOffer, rules: DipRules): string {
  const { coin } = o;
  const lines = [
    `<b>${esc(o.name)}</b> (${esc(coin.symbol)})\n${code(coin.address)}`,
    `Pool: ${o.kind}, against ETH
Price: ${pricePer(o.price, coin, true)}
A purchase of ${eth(rules.minBuyWei)} ETH moves the price by ${percent(o.impactMinPercent)}, one of ${eth(rules.maxBuyWei)} ETH by ${percent(o.impactMaxPercent)}.`,
    o.oldEnough
      ? `The coin has ${days(rules.averageDays)} of price history, so the fund can start as soon as the bot has read it (about a minute).`
      : `This coin is younger than ${days(rules.averageDays)}. The fund starts trading once the coin has ${days(rules.averageDays)} of price history: until then it only waits.`,
    'Check the name and the address. Anyone can make a coin with the same name as another one.',
  ];
  if (o.heldCoins > 0n) lines.push(heldNote(o));
  if (o.maxWei < o.minWei) {
    lines.push(`A fund needs at least ${eth(o.minWei)} ETH that is free in your wallet. You have ${eth(o.freeWei)} ETH free (ETH on Tydro, in a position or in another fund doesn't count, and the gas reserve stays). Deposit ETH and try again.`);
  } else {
    lines.push(`<b>How much ETH may the fund use?</b>\nYou have ${eth(o.freeWei)} ETH free in your wallet (ETH on Tydro doesn't count). Reply with a number between ${eth(o.minWei)} and ${eth(o.maxWei)}, or <b>max</b>.`);
  }
  return lines.join('\n\n');
}

export function dipStyleText(o: DipOffer, amount: bigint, rulesOf: (preset: DipPreset) => DipRules): string {
  const lines = (Object.keys(DIP_PRESETS) as DipPreset[]).map((p) => `${DIP_PRESETS[p].label}: ${styleLine(rulesOf(p))}`);
  return `<b>How should the ${esc(o.coin.symbol)} fund trade with its ${eth(amount)} ETH?</b>

${lines.join('\n')}

A shallow dip comes more often, and it loses more when the coin keeps falling. In a test on ETH's real prices, waiting for deep dips earned and shallow ones lost.`;
}

export function dipConfirmText(o: DipOffer, amount: bigint, preset: DipPreset, r: DipRules, prices: UsdPrices | null, cfg: FundsConfig, options: FundOptions = {}): string {
  const fee = feePercent(cfg);
  return `📉 <b>Open this fund?</b>

Coin: <b>${esc(o.name)}</b> (${esc(o.coin.symbol)})
${code(o.coin.address)}
ETH for the fund: <b>${eth(amount)} ETH</b>${usdTag(amount, prices)}. It stays in your wallet, and airdrop farming and withdrawals leave it alone.
Style: ${styleName(preset, options)}. It ${styleLine(r)}. One purchase is ${num(r.buyPercent)}% of its waiting ETH (at least ${eth(r.minBuyWei)}, at most ${eth(r.maxBuyWei)} ETH), at most one purchase or sale every ${minutes(r.tradeEveryMs)}.${extraLines(r, options)}${o.historyDays < r.averageDays ? `\n⏳ The coin is younger than ${days(r.averageDays)}, so the fund only waits until it has that much price history.` : ''}

<b>First, a test trade:</b> the bot buys ${esc(o.coin.symbol)} for ${eth(cfg.dipTestTradeWei)} ETH and sells it straight back. If that doesn't work, no fund is opened and the test's coins stay in your wallet.${fee > 0 ? `\n<b>Our fee:</b> ${num(fee)}% of each purchase and sale.` : ''}

${o.heldCoins > 0n ? `${heldNote(o)}\n\n` : ''}⚠️ You can lose money. The coin can fall and never come back, and you can end up with coins that are worth less than the ETH they cost. You can add ETH, take ETH out or close the fund at any time.${cfg.DRY_RUN ? '\n🧪 <i>Test mode: this will only be simulated, and no fund is opened.</i>' : ''}`;
}

export function dipOpenedText(o: DipOffer, res: DipOpened, txLines: (r: TxResult[]) => string, rules: DipRules): string {
  if (!res.fund) return `🧪 <b>Simulated</b>\n${txLines(res.results)}\nTest mode: the test purchase was only simulated, and no fund was opened.`;
  return `✅ <b>Your ${esc(o.coin.symbol)} dip fund is open</b>
The test trade worked: the coin could be bought and sold again. It cost ${eth(res.testCostWei)} ETH.
${txLines(res.results)}

The fund has <b>${eth(res.fund.cashWei)} ETH</b> waiting. ${o.historyDays >= rules.averageDays ? 'It buys when the price dips, and tells you each time.' : `It starts trading once the coin has ${days(rules.averageDays)} of price history, and tells you each time it buys or sells.`}`;
}

/** The screen of one of the user's funds. */
export function dipFundText(s: DipStatus, prices: UsdPrices | null, cfg: FundsConfig): string {
  const f = s.fund!;
  const { coin, rules, market } = s;
  const fee = feePercent(cfg);
  const sections = [
    `📉 <b>Your ${esc(coin.symbol)} dip fund</b>\n${esc(f.name)} · ${code(coin.address)}`,
    `Style: ${styleName(f.preset, f.options)}. It ${styleLine(rules)}. One purchase is ${num(rules.buyPercent)}% of its waiting ETH (at least ${eth(rules.minBuyWei)}, at most ${eth(rules.maxBuyWei)} ETH), at most one purchase or sale every ${minutes(rules.tradeEveryMs)}.${extraLines(rules, f.options)}${fee > 0 ? ` Our fee is ${num(fee)}% of each purchase and sale.` : ''}`,
    `<b>Now</b>\n${dipNowLines(s).join('\n')}`,
  ];

  const holds = [`ETH waiting for a dip: <b>${eth(s.cashWei)} ETH</b>${usdTag(s.cashWei, prices)}`];
  // The fund's ETH is a number in the records. If the wallet holds less than that above its gas reserve, say so.
  if (s.spendableWei !== undefined && s.spendableWei < s.cashWei) {
    holds.push(`⚠️ Your wallet only has ${eth(s.spendableWei)} ETH free for it right now. The fund can only spend what is in the wallet.`);
  }
  if (s.coinsHeld > 0n || s.lots.length) {
    const worth = market ? BigInt(Math.floor((Number(s.coinsHeld) / 10 ** coin.decimals) * market.price * 1e18)) : null;
    holds.push(`${esc(coin.symbol)}: <b>${coinAmount(s.coinsHeld, coin)}</b>${worth === null ? '' : `, worth about ${eth(worth)} ETH${usdTag(worth, prices)}`}`);
    if (s.lots.length) {
      const next = Math.min(...s.lots.map((l) => sellPrice(rules, l)));
      holds.push(`In ${s.lots.length === 1 ? '1 purchase' : `${s.lots.length} purchases`}, which cost ${eth(s.lots.reduce((a, l) => a + l.costWei, 0n))} ETH. The next one is sold at ${pricePer(next, coin)}.`);
      if (rules.stopLossPercent) holds.push(`The stop-loss sells the first one at ${pricePer(Math.max(...s.lots.map((l) => stopPrice(rules, l)!)), coin)}.`);
    }
  } else {
    holds.push(`${esc(coin.symbol)}: none yet`);
  }
  sections.push(`<b>The fund holds</b>\n${holds.join('\n')}`);

  const t = s.totals;
  const soFar = [`You gave it ${eth(f.putInWei)} ETH${f.takenOutWei > 0n ? ` and took ${eth(f.takenOutWei)} ETH out again` : ''}. The test trade at the start cost ${eth(f.testCostWei)} ETH.`];
  soFar.push(t.buys === 0 ? 'No purchase yet.' : `Bought ${times(t.buys)} for ${eth(t.spentWei)} ETH.${t.sells === 0 ? '' : ` Sold ${times(t.sells)} for ${eth(t.receivedWei)} ETH; those had cost ${eth(t.soldCostWei)} ETH (<b>${signed(t.receivedWei - t.soldCostWei)} ETH</b>).`}`);
  if (f.feesPaidWei + f.feeOwedWei > 0n) soFar.push(`Our fee so far: ${eth(f.feesPaidWei + f.feeOwedWei)} ETH.`);
  sections.push(`<b>So far</b>\n${soFar.join('\n')}`);

  sections.push(`Everything is in <a href="${addressUrl(s.wallet)}">your own wallet</a>. Coins of this kind that are in it or arrive in it belong to the fund and are sold by its rule.`);
  sections.push('<i>A fund like this can lose money when the coin keeps falling. The numbers of the rule can change.</i>');
  return sections.join('\n\n');
}

export function dipCloseAskText(f: DipFundRow, q: { coins: bigint; wouldBringWei: bigint | null; costWei: bigint }, price: number | null, prices: UsdPrices | null, cfg: FundsConfig): string {
  const symbol = esc(f.symbol);
  const fee = feePercent(cfg);
  const lines = [`🛑 <b>Close your ${symbol} dip fund?</b>`];
  if (q.coins === 0n) {
    lines.push(`It holds no ${symbol}. Its ${eth(f.cashWei)} ETH becomes free in your wallet again.`);
    return lines.join('\n');
  }
  const held = `It holds ${coinAmount(q.coins, f)} ${symbol}${q.costWei > 0n ? `, which cost ${eth(q.costWei)} ETH` : ''}.`;
  if (q.wouldBringWei === null) {
    lines.push(`${held} The pool gives no price for selling them right now, so they can only be kept.`);
  } else {
    // What the same coins are worth at the price of a small trade: selling everything at once moves the price.
    const small = price === null ? null : BigInt(Math.floor((Number(q.coins) / 10 ** f.decimals) * price * 1e18));
    const under = small && small > 0n ? (1 - Number(q.wouldBringWei) / Number(small)) * 100 : 0;
    lines.push(`${held} Selling them all now would bring about <b>${eth(q.wouldBringWei)} ETH</b>${usdTag(q.wouldBringWei, prices)}${fee > 0 ? `, before our fee of ${num(fee)}%` : ''}.${under > 3 ? ` That is ${num(under)}% under the price of a small sale, because selling this much at once moves the price.` : ''}`);
  }
  lines.push(`• <b>Sell the coins:</b> you get ETH for them, at the price of this moment.\n• <b>Keep the coins:</b> they stay in your wallet as they are, and the bot stops trading them.`);
  lines.push(`Either way the fund's ${eth(f.cashWei)} ETH becomes free in your wallet again.${cfg.DRY_RUN ? '\n🧪 <i>Test mode: selling is not possible, only "Keep the coins".</i>' : ''}`);
  return lines.join('\n\n');
}

export function dipClosedText(c: DipClosed, txLines: (r: TxResult[]) => string): string {
  const symbol = esc(c.fund.symbol);
  const what = c.fund.closedHow === 'sold'
    ? `Its ${symbol} were sold for ${eth(c.receivedWei)} ETH${c.feeWei > 0n ? ` (our fee: ${eth(c.feeWei)} ETH)` : ''}.`
    : c.coinsKept > 0n ? `Its ${coinAmount(c.coinsKept, c.fund)} ${symbol} stay in your wallet. To move them, use 🔑 Export key.` : `It held no ${symbol}.`;
  return `✅ <b>Your ${symbol} dip fund is closed</b>
${what}
${eth(c.freedWei)} ETH is free in your wallet again.${c.results.length ? `\n${txLines(c.results)}` : ''}`;
}

/** ETH or USDC arrived in a wallet that is used for dip funds. */
export function dipDepositText(d: Pick<Deposit, 'eth' | 'usdc'>, prices: UsdPrices | null): string {
  const lines = [];
  if (d.eth > 0n) lines.push(`✅ Received <b>${eth(d.eth)} ETH</b>${prices ? ` (${usdHtml(weiToUsd(d.eth, prices))})` : ''}\nOpen a dip fund to put it to work, or add it to a fund you have.`);
  if (d.usdc > 0n) lines.push(`✅ Received <b>${Number(d.usdc) / 1e6} USDC</b>\nDip funds work with ETH. You can send the USDC on with 📤 Withdraw.`);
  return lines.join('\n\n');
}

/** What a user is in the middle of. `wallet`, added when it is kept, is the wallet it is about, whatever they look at meanwhile. */
type Flow =
  | { kind: 'coin'; at: number }
  | { kind: 'amount'; offer: DipOffer; at: number }
  | { kind: 'style'; offer: DipOffer; amount: bigint; at: number }
  | { kind: 'confirm'; offer: DipOffer; amount: bigint; preset: DipPreset; options: FundOptions; at: number }
  /** A number typed for one option of an open fund, or (`draft`) of the one being opened. */
  | { kind: 'option'; key: NumberOption; fundId: number; at: number }
  | { kind: 'option'; key: NumberOption; draft: Extract<Flow, { kind: 'confirm' }>; at: number }
  | { kind: 'add' | 'take'; fundId: number; at: number };

/** An amount of ETH as a person types it: "0.05" or "0,05". Null when it is no amount. */
export function parseAmount(text: string): bigint | null {
  const clean = text.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,18})?$/.test(clean)) return null;
  try {
    return parseEther(clean);
  } catch {
    return null;
  }
}

/** A coin's address, optionally followed by the fee and tick spacing of its plain Uniswap v4 pool ("0x… 3000 60"). */
export function parseCoin(text: string): { address: `0x${string}`; extra?: { fee: number; tickSpacing: number } } | null {
  const m = /^(0x[0-9a-fA-F]{40})(?:\s+(\d{1,7})\s+(\d{1,5}))?$/.exec(text.trim());
  if (!m || !isAddress(m[1], { strict: false })) return null;
  const [fee, tickSpacing] = [Number(m[2]), Number(m[3])];
  if (m[2] === undefined) return { address: getAddress(m[1]) };
  if (fee > 1_000_000 || tickSpacing < 1 || tickSpacing > 32_767) return null;
  return { address: getAddress(m[1]), extra: { fee, tickSpacing } };
}

/** A number as a person types it for an option: "25", "25%", "0,01", "12 days". Null when it is none. */
export function parseOption(text: string): number | null {
  const m = /^[+-]?(\d{1,6}(?:[.,]\d{1,6})?)\s*(?:%|eth|days?|minutes?|min)?$/i.exec(text.trim());
  return m ? Number(m[1].replace(',', '.')) : null;
}

export function registerDipFundScreens(bot: Bot, d: {
  cfg: Config;
  db: Db;
  farm: FarmService;
  userOrPrompt: (ctx: Context) => Promise<UserRow | null>;
  send: (ctx: Context, html: string, extra?: { reply_markup?: InlineKeyboard }) => Promise<unknown>;
  txLines: (r: TxResult[]) => string;
  /** Runs something slow without holding up other users' buttons. */
  background: (fn: () => Promise<unknown>) => void;
  /** Ends a withdrawal the user had started: only one of the two can be waiting for a typed answer. */
  cancelOther: (tgId: number) => void;
  /** INKCOME's own fund has a screen in this bot too. */
  ownFund?: boolean;
}): { cancel: (tgId: number) => void } {
  const { cfg, db, farm, userOrPrompt, txLines, background, cancelOther } = d;
  /** By person, like every typed answer: one at a time, whichever wallet it is about. */
  const flows = new Map<number, Flow & { wallet: number }>();
  const keep = (u: UserRow, flow: Flow) => void flows.set(u.personTg, { ...flow, wallet: u.tgId });
  const send = d.send;
  /** A screen about one wallet: says which one to people who have several. */
  const say = (ctx: Context, u: UserRow, html: string, extra?: { reply_markup?: InlineKeyboard }) => send(ctx, walletLine(db, u.tgId) + html, extra);
  const working = (ctx: Context) => send(ctx, "⏳ The bot is already working on your wallet. You'll get a message when it's done.");
  /** Whether this user gets the 📉 screens at all: they may open funds, or they have one. */
  const visible = (person: number) => farm.dipAllowed(person) || db.walletsOf(person).some((w) => farm.dipFunds(w.tgId).length > 0);
  /**
   * The wallet a button is about: the one its fund trades in, the one it names, or the one an opening was started in.
   * Never simply the one the user looks at now, because buttons of older messages stay where they are.
   */
  const walletOfButton = (person: number, data: string): UserRow | null => {
    if (/^(df:(preset|go|cancel)|do:(new|done))/.test(data)) {
      const flow = flows.get(person);
      return flow ? db.getUser(flow.wallet) : null;
    }
    const n = /:(\d+)/.exec(data)?.[1];
    if (n === undefined) return null;
    return /^(m:dip|df:new)/.test(data) ? db.walletOf(person, Number(n)) : db.walletOfFund(person, Number(n));
  };
  const start = (u: UserRow, flow: Flow) => {
    cancelOther(u.personTg);
    keep(u, flow);
  };
  const fundKb = (f: DipFundRow) =>
    new InlineKeyboard()
      .text('🔄 Refresh', `df:show:${f.id}`).text('⚙️ Style', `df:style:${f.id}`).row()
      .text('🔧 Fine-tune', `do:${f.id}`).text(f.options.buying === false ? '▶️ Buy again' : '⏸ Pause buying', `do:${f.id}:buying:${f.options.buying === false ? 'on' : 'off'}:show`).row()
      .text('➕ Add ETH', `df:add:${f.id}`).text('➖ Take ETH out', `df:take:${f.id}`).row()
      .text('🛑 Close the fund', `df:close:${f.id}`).text('⬅️ Dip funds', `m:dip:${db.getUser(f.tgId)?.walletNo ?? 1}`);

  const hub = async (ctx: Context, u: UserRow) => {
    flows.delete(u.personTg);
    const funds = farm.dipFunds(u.tgId);
    const canOpen = farm.dipAllowed(u.tgId);
    const kb = new InlineKeyboard();
    for (const f of funds) kb.text(`📉 ${f.symbol}`.slice(0, 40), `df:show:${f.id}`).row();
    if (canOpen && funds.length < cfg.DIP_MAX_FUNDS) kb.text('➕ Open a fund', `df:new:${u.walletNo}`).row();
    if (db.walletsOf(u.personTg).length > 1) kb.text('👛 Wallets', 'w:list').row();
    if (canOpen && d.ownFund !== false) kb.text("INKCOME's own fund", 'dip:own');
    await say(ctx, u, dipHubText(funds, canOpen, cfg), { reply_markup: kb });
  };

  const showFund = async (ctx: Context, u: UserRow, id: number) => {
    flows.delete(u.personTg);
    const f = farm.dipFundOf(u.tgId, id);
    if (!f) return hub(ctx, u);
    try {
      const [status, prices] = await Promise.all([farm.dipFundStatus(f), farm.prices()]);
      await say(ctx, u, dipFundText(status, prices, cfg), { reply_markup: fundKb(f) });
    } catch (err) {
      console.error('[dip]', err);
      await send(ctx, `This fund can't be read right now: ${esc(printable(errorText(err)))}`, { reply_markup: fundKb(f) });
    }
  };

  /** The last step of opening: everything on one screen, with a way to change the rule first. */
  const showConfirm = async (ctx: Context, u: UserRow, flow: Extract<Flow, { kind: 'confirm' }>) => {
    keep(u, { ...flow, at: Date.now() });
    await say(ctx, u, dipConfirmText(flow.offer, flow.amount, flow.preset, farm.dipFundRules(flow.preset, flow.options), await farm.prices(), cfg, flow.options), {
      reply_markup: new InlineKeyboard().text('✅ Open the fund', 'df:go').row().text('🔧 Change the rule', 'do:new').text('Cancel', 'df:cancel'),
    });
  };

  // Hidden from users who can't open a fund and have none, like an unknown command.
  bot.command('dip', async (ctx, next) => {
    if (!ctx.from || !visible(ctx.from.id)) return next();
    const u = await userOrPrompt(ctx);
    if (u) await hub(ctx, u);
  });

  const on = (data: string | RegExp, fn: (ctx: Context & { match: RegExpMatchArray | string }, u: UserRow) => Promise<unknown>) =>
    bot.callbackQuery(data, async (ctx) => {
      await ctx.answerCallbackQuery();
      if (!visible(ctx.from.id)) return;
      const here = await userOrPrompt(ctx);
      if (here) await fn(ctx, walletOfButton(ctx.from.id, ctx.callbackQuery.data) ?? here);
    });

  on(/^m:dip(?::\d+)?$/, (ctx, u) => hub(ctx, u));
  on(/^df:show:(\d+)$/, (ctx, u) => showFund(ctx, u, Number(ctx.match[1])));

  // ---------- Opening: coin -> amount -> style -> confirm ----------

  on(/^df:new(?::\d+)?$/, async (ctx, u) => {
    if (!farm.dipAllowed(u.tgId)) return hub(ctx, u);
    start(u, { kind: 'coin', at: Date.now() });
    await say(ctx, u, dipAskCoinText(cfg), { reply_markup: new InlineKeyboard().text('Cancel', 'df:cancel') });
  });

  on('df:cancel', async (ctx, u) => {
    flows.delete(u.personTg);
    await send(ctx, 'Cancelled. Nothing was changed.');
  });

  on(/^df:preset:(careful|balanced|eager)$/, async (ctx, u) => {
    const flow = flows.get(u.personTg);
    if (!flow || (flow.kind !== 'style' && flow.kind !== 'confirm') || Date.now() - flow.at > FLOW_TTL_MS) return send(ctx, 'This expired. Please start again with 📉 in /menu.');
    await showConfirm(ctx, u, { kind: 'confirm', offer: flow.offer, amount: flow.amount, preset: ctx.match[1] as DipPreset, options: {}, at: Date.now() });
  });

  on('df:go', async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    const flow = flows.get(u.personTg);
    flows.delete(u.personTg);
    if (!flow || flow.kind !== 'confirm' || Date.now() - flow.at > FLOW_TTL_MS) return send(ctx, 'This expired. Please start again with 📉 in /menu.');
    await send(ctx, `Making the test trade with ${esc(flow.offer.coin.symbol)}… This takes up to a minute.`);
    background(async () => {
      try {
        const res = await farm.openDipFund(u, flow.offer, flow.amount, flow.preset, flow.options);
        await say(ctx, u, dipOpenedText(flow.offer, res, txLines, farm.dipFundRules(flow.preset, flow.options)), { reply_markup: res.fund ? new InlineKeyboard().text('📉 Show the fund', `df:show:${res.fund.id}`) : undefined });
      } catch (err) {
        const text = err instanceof CoinRefused
          ? `🚫 <b>No fund was opened</b>\n${esc(printable(err.message))}`
          : `⚠️ <b>That stopped:</b> ${esc(printable(errorText(err)))}\nNo fund was opened. Your ETH is still in your wallet. If the test purchase had already gone through, its coins (worth about ${eth(cfg.dipTestTradeWei)} ETH) are in your wallet too.`;
        await send(ctx, text);
      }
    });
  });

  // ---------- Options: one fund's own numbers ----------

  /** What an options screen is about: an open fund, or the one that is being opened (`new`). */
  interface Target {
    id: string;
    symbol: string;
    preset: string;
    options: FundOptions;
    save: (change: FundOptions) => void;
  }
  const targetOf = (u: UserRow, id: string): Target | null => {
    if (id !== 'new') {
      const f = farm.dipFundOf(u.tgId, Number(id));
      return f && { id, symbol: f.symbol, preset: f.preset, options: f.options, save: (change) => void farm.setDipOptions(u, f.id, change) };
    }
    const flow = flows.get(u.personTg);
    // While a number is being typed, the fund being opened is kept in that step.
    const draft = flow?.kind === 'confirm' ? flow : flow?.kind === 'option' && 'draft' in flow ? flow.draft : null;
    if (!draft || Date.now() - flow!.at > FLOW_TTL_MS) return null;
    return { id, symbol: draft.offer.coin.symbol, preset: draft.preset, options: draft.options, save: (change) => keep(u, { ...draft, options: farm.dipChangeOption(draft.options, change), at: Date.now() }) };
  };
  const gone = (ctx: Context, u: UserRow, id: string) => (id === 'new' ? send(ctx, 'This expired. Please start again with 📉 in /menu.') : hub(ctx, u));

  const showOptions = async (ctx: Context, u: UserRow, id: string) => {
    const t = targetOf(u, id);
    if (!t) return gone(ctx, u, id);
    // Leaves the step of typing a number, if that is where the user was.
    if (id === 'new') t.save({});
    else flows.delete(u.personTg);
    const v = optionValues(farm.dipFundRules(t.preset, t.options));
    const kb = new InlineKeyboard();
    (Object.keys(OPTION_WORDS) as NumberOption[]).forEach((k, i) => {
      kb.text(`${OPTION_WORDS[k].button}: ${OPTION_WORDS[k].show(v[k])}`, `do:${id}:${k}`);
      if (i % 2 === 1) kb.row();
    });
    kb.text(t.options.profits === 'free' ? '♻️ Profits: to my wallet' : '♻️ Profits: stay in the fund', `do:${id}:profits:${t.options.profits === 'free' ? 'reuse' : 'free'}`).row();
    if (id !== 'new') kb.text(t.options.buying === false ? '▶️ Buy again' : '⏸ Pause buying', `do:${id}:buying:${t.options.buying === false ? 'on' : 'off'}`);
    if (Object.keys(t.options).some(isNumberOption)) kb.text("↩️ Back to the style's numbers", `do:${id}:reset`);
    kb.row().text(id === 'new' ? '⬅️ Done' : '⬅️ Back', id === 'new' ? 'do:done' : `df:show:${id}`);
    await say(ctx, u, dipOptionsText(t.symbol, t.preset, t.options, farm.dipFundRules(t.preset, t.options)), { reply_markup: kb });
  };

  on('do:done', async (ctx, u) => {
    const flow = flows.get(u.personTg);
    if (flow?.kind !== 'confirm' || Date.now() - flow.at > FLOW_TTL_MS) return gone(ctx, u, 'new');
    await showConfirm(ctx, u, flow);
  });

  on(/^do:(new|\d+)$/, (ctx, u) => showOptions(ctx, u, ctx.match[1]));

  on(/^do:(new|\d+):reset$/, async (ctx, u) => {
    const t = targetOf(u, ctx.match[1]);
    if (!t) return gone(ctx, u, ctx.match[1]);
    t.save(Object.fromEntries(Object.keys(OPTION_WORDS).map((k) => [k, undefined])));
    await showOptions(ctx, u, t.id);
  });

  on(/^do:(new|\d+):(profits|buying):(reuse|free|on|off)(:show)?$/, async (ctx, u) => {
    const [, id, what, value, back] = ctx.match as RegExpMatchArray;
    const t = targetOf(u, id);
    if (!t) return gone(ctx, u, id);
    t.save(what === 'profits' ? { profits: value === 'free' ? 'free' : 'reuse' } : { buying: value !== 'off' });
    if (back) await showFund(ctx, u, Number(id));
    else await showOptions(ctx, u, id);
  });

  // One number: what it does, buttons with common values, and typing one's own.
  on(/^do:(new|\d+):([a-zA-Z]+)$/, async (ctx, u) => {
    const [, id, key] = ctx.match as RegExpMatchArray;
    if (!isNumberOption(key)) return;
    const t = targetOf(u, id);
    if (!t) return gone(ctx, u, id);
    const rules = farm.dipFundRules(t.preset, t.options);
    const limits = farm.dipOptionLimits(key);
    const now = optionValues(rules)[key];
    const kb = new InlineKeyboard();
    const values = limits.off === undefined ? limits.choices : [...limits.choices, limits.off];
    values.forEach((n, i) => {
      kb.text(`${n === now ? '✅ ' : ''}${OPTION_WORDS[key].show(n)}`, `do:${id}:${key}:${n}`);
      if (i % 3 === 2) kb.row();
    });
    kb.row().text('⬅️ Back', `do:${id}`);
    const flow = flows.get(u.personTg);
    const at = Date.now();
    if (id !== 'new') start(u, { kind: 'option', key, fundId: Number(id), at });
    else start(u, { kind: 'option', key, draft: flow?.kind === 'option' && 'draft' in flow ? flow.draft : (flow as Extract<Flow, { kind: 'confirm' }>), at });
    await send(ctx, dipOptionText(key, rules, limits), { reply_markup: kb });
  });

  /** Saves one number and shows the options again. Says why when it can't be used, and lets the user try again. */
  const setOption = async (ctx: Context, u: UserRow, id: string, key: NumberOption, value: number) => {
    const t = targetOf(u, id);
    if (!t) return gone(ctx, u, id);
    try {
      t.save({ [key]: value });
    } catch (err) {
      return send(ctx, esc(errorText(err)));
    }
    await showOptions(ctx, u, id);
  };
  on(/^do:(new|\d+):([a-zA-Z]+):(\d+(?:\.\d+)?)$/, async (ctx, u) => {
    const [, id, key, value] = ctx.match as RegExpMatchArray;
    if (isNumberOption(key)) await setOption(ctx, u, id, key, Number(value));
  });

  // ---------- Style, adding and taking out ETH ----------

  on(/^df:style:(\d+)$/, async (ctx, u) => {
    const f = farm.dipFundOf(u.tgId, Number(ctx.match[1]));
    if (!f) return hub(ctx, u);
    const kb = new InlineKeyboard();
    for (const p of Object.keys(DIP_PRESETS) as DipPreset[]) kb.text(`${f.preset === p ? '✅ ' : ''}${DIP_PRESETS[p].label}`, `df:setstyle:${f.id}:${p}`);
    kb.row().text('⬅️ Back', `df:show:${f.id}`);
    const lines = (Object.keys(DIP_PRESETS) as DipPreset[]).map((p) => `${DIP_PRESETS[p].label}: ${styleLine(farm.dipFundRules(p, { averageDays: f.options.averageDays }))}`);
    await send(ctx, `⚙️ <b>Style of your ${esc(f.symbol)} fund</b>\n\n${lines.join('\n')}\n\nThe purchases the fund already holds are sold by the style you pick. A style sets how deep a dip must be and when a purchase is sold; everything else you set under 🔧 Fine-tune stays.`, { reply_markup: kb });
  });

  on(/^df:setstyle:(\d+):(careful|balanced|eager)$/, async (ctx, u) => {
    try {
      farm.setDipPreset(u, Number(ctx.match[1]), ctx.match[2] as DipPreset);
    } catch (err) {
      return send(ctx, esc(errorText(err)));
    }
    await showFund(ctx, u, Number(ctx.match[1]));
  });

  on(/^df:(add|take):(\d+)$/, async (ctx, u) => {
    const f = farm.dipFundOf(u.tgId, Number(ctx.match[2]));
    if (!f) return hub(ctx, u);
    const kind = ctx.match[1] as 'add' | 'take';
    const cancel = new InlineKeyboard().text('Cancel', 'df:cancel');
    if (kind === 'add') {
      const room = await farm.dipAddRoom(u, f);
      if (room === 0n) return send(ctx, `Nothing can be added right now: either no ETH is free in your wallet, or the fund already works with the most a fund may have (${eth(cfg.dipMaxFundWei)} ETH).`);
      start(u, { kind, fundId: f.id, at: Date.now() });
      return say(ctx, u, `➕ How much ETH do you want to add to your ${esc(f.symbol)} fund? Up to ${eth(room)} ETH is possible. Reply with a number, or <b>max</b>.\nIt is ETH that is already in your wallet: nothing is sent anywhere.`, { reply_markup: cancel });
    }
    if (f.cashWei === 0n) return send(ctx, 'The fund has no waiting ETH to take out. Its coins come back as ETH when they are sold, or when you close the fund.');
    start(u, { kind, fundId: f.id, at: Date.now() });
    await say(ctx, u, `➖ How much ETH do you want to take out of your ${esc(f.symbol)} fund? It has ${eth(f.cashWei)} ETH waiting. Reply with a number, or <b>all</b>.\nThe ETH stays in your wallet and is free again: for ${u.walletNo > 1 ? 'another fund' : 'airdrop farming'}, or to send somewhere with 📤 Withdraw.`, { reply_markup: cancel });
  });

  // ---------- Closing ----------

  on(/^df:close:(\d+)$/, async (ctx, u) => {
    const f = farm.dipFundOf(u.tgId, Number(ctx.match[1]));
    if (!f) return hub(ctx, u);
    try {
      const [q, status, prices] = await Promise.all([farm.dipCloseQuote(f), farm.dipFundStatus(f).catch(() => null), farm.prices()]);
      const kb = new InlineKeyboard();
      if (q.coins === 0n) kb.text('✅ Close it', `df:closekeep:${f.id}`);
      else {
        if (q.wouldBringWei !== null && !cfg.DRY_RUN) kb.text('💰 Sell the coins', `df:closesell:${f.id}`);
        kb.text('📦 Keep the coins', `df:closekeep:${f.id}`);
      }
      kb.row().text('Cancel', `df:show:${f.id}`);
      await say(ctx, u, dipCloseAskText(f, q, status?.market?.price ?? null, prices, cfg), { reply_markup: kb });
    } catch (err) {
      // Whatever is wrong with the coin or the network, the owner can still close the fund and keep the coins.
      await send(ctx, `The fund's coins can't be read right now: ${esc(printable(errorText(err)))}\nYou can try again in a moment, or close the fund without selling: its coins then stay in your wallet as they are, and its ${eth(f.cashWei)} ETH becomes free again.`, {
        reply_markup: new InlineKeyboard().text('📦 Close, keep the coins', `df:closekeep:${f.id}`).text('Cancel', `df:show:${f.id}`),
      });
    }
  });

  on(/^df:close(sell|keep):(\d+)$/, async (ctx, u) => {
    if (farm.isBusy(u.tgId)) return working(ctx);
    const [sell, id] = [ctx.match[1] === 'sell', Number(ctx.match[2])];
    const f = farm.dipFundOf(u.tgId, id);
    if (!f) return hub(ctx, u);
    await send(ctx, sell ? `Selling your ${esc(f.symbol)} and closing the fund…` : 'Closing the fund…');
    background(async () => {
      try {
        await say(ctx, u, dipClosedText(await farm.closeDipFund(u, id, sell), txLines));
      } catch (err) {
        await send(ctx, `⚠️ <b>The fund was not closed:</b> ${esc(printable(errorText(err)))}\nIts ETH and coins are still in your wallet.${sell ? ' You can try again, or close it and keep the coins.' : ''}`, { reply_markup: fundKb(f) });
      }
    });
  });

  // ---------- Typed answers: the coin's address and amounts ----------

  bot.on('message:text', async (ctx, next) => {
    const flow = flows.get(ctx.from.id);
    const text = ctx.message.text.trim();
    if (!flow || text.startsWith('/') || flow.kind === 'style' || flow.kind === 'confirm') return next();
    const u = db.getUser(flow.wallet);
    if (!u) return;
    if (Date.now() - flow.at > FLOW_TTL_MS) {
      flows.delete(u.personTg);
      return send(ctx, 'That expired. Please start again with 📉 in /menu.');
    }

    if (flow.kind === 'option') {
      const value = parseOption(text);
      if (value === null) return send(ctx, `Please reply with ${OPTION_WORDS[flow.key].ask}, like ${optionExample(flow.key)}.`);
      return setOption(ctx, u, 'draft' in flow ? 'new' : String(flow.fundId), flow.key, value);
    }

    if (flow.kind === 'coin') {
      const coin = parseCoin(text);
      if (!coin) return send(ctx, "That isn't a coin's address. It starts with 0x and is 42 characters long.");
      await send(ctx, 'Looking for the coin and its pool…');
      try {
        const offer = await farm.dipOffer(u, coin.address, coin.extra);
        if (offer.maxWei >= offer.minWei) keep(u, { kind: 'amount', offer, at: Date.now() });
        else flows.delete(u.personTg);
        return await say(ctx, u, dipOfferText(offer, farm.dipFundRules('balanced')), { reply_markup: new InlineKeyboard().text('Cancel', 'df:cancel') });
      } catch (err) {
        if (err instanceof CoinProblem) return send(ctx, `🚫 ${esc(err.message)}\n\nYou can send another address.`);
        console.error('[dip]', err);
        return send(ctx, `The coin can't be looked up right now: ${esc(printable(errorText(err)))}\nPlease send the address again in a moment.`);
      }
    }

    if (flow.kind === 'amount') {
      const { offer } = flow;
      const amount = text.toLowerCase() === 'max' ? offer.maxWei : parseAmount(text);
      if (amount === null) return send(ctx, 'Please reply with a number like 0.05, or max.');
      if (amount < offer.minWei || amount > offer.maxWei) return send(ctx, `Please choose between ${eth(offer.minWei)} and ${eth(offer.maxWei)} ETH.`);
      keep(u, { kind: 'style', offer, amount, at: Date.now() });
      const kb = new InlineKeyboard();
      for (const p of Object.keys(DIP_PRESETS) as DipPreset[]) kb.text(DIP_PRESETS[p].label, `df:preset:${p}`);
      return send(ctx, dipStyleText(offer, amount, (p) => farm.dipFundRules(p)), { reply_markup: kb.row().text('Cancel', 'df:cancel') });
    }

    // Adding to a fund or taking ETH out of it.
    const f = farm.dipFundOf(u.tgId, flow.fundId);
    if (!f) {
      flows.delete(u.personTg);
      return send(ctx, 'This fund is closed.');
    }
    const word = text.toLowerCase();
    try {
      if (flow.kind === 'add') {
        const amount = word === 'max' ? await farm.dipAddRoom(u, f) : parseAmount(text);
        if (amount === null || amount === 0n) return await send(ctx, 'Please reply with a number like 0.05, or max.');
        const after = await farm.dipAddEth(u, f.id, amount);
        flows.delete(u.personTg);
        return await send(ctx, `✅ Added ${eth(amount)} ETH. Your ${esc(f.symbol)} fund now has ${eth(after.cashWei)} ETH waiting.`, { reply_markup: new InlineKeyboard().text('📉 Show the fund', `df:show:${f.id}`) });
      }
      const amount = word === 'all' || word === 'max' ? 'all' : parseAmount(text);
      if (amount === null || amount === 0n) return await send(ctx, 'Please reply with a number like 0.05, or all.');
      const res = await farm.dipTakeEth(u, f.id, amount);
      flows.delete(u.personTg);
      return await send(ctx, `✅ Took ${eth(res.takenWei)} ETH out. It is free in your wallet again, and your ${esc(f.symbol)} fund has ${eth(res.fund.cashWei)} ETH waiting.`, { reply_markup: new InlineKeyboard().text('📉 Show the fund', `df:show:${f.id}`) });
    } catch (err) {
      return send(ctx, `That didn't work: ${esc(printable(errorText(err)))}`);
    }
  });

  return { cancel: (tgId) => void flows.delete(tgId) };
}
