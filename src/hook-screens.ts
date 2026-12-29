import { InlineKeyboard, type Bot, type Context } from 'grammy';
import type { Address } from 'viem';
import { addressUrl, INKCOME_HOOK } from './chain/addresses.js';
import type { UsdPrices } from './chain/price.js';
import type { Config } from './config.js';
import type { HookState } from './farm/hook.js';
import { errorText, type FarmService } from './farm/service.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';

// The 🪝 screen: INKCOME's own Uniswap v4 hook and what it has paid to the dip fund. The numbers come straight from
// the contract.

const INTRO = `🪝 <b>INKCOME hook</b>

INKCOME has its own small program on Ink, a Uniswap v4 hook. When the bot swaps ETH and USDT0 it goes through the hook if that gives at least as good a rate as the usual way. 0.2% of such a swap goes straight to the wallet of INKCOME's dip fund.

The wallet is written into the hook, and nobody can change it, not even us. What the fund does with the money is this bot's rule, not the hook's: it buys $INKCOME when its price dips and sells each purchase again after a big rise. That rule can change.`;

const SMALL_PRINT = '<i>The hook is new and has not been audited, so one swap through it is limited to 0.1 ETH. It is no promise about the price of $INKCOME.</i>';

/** Amounts under a millionth of an ETH would show as 0. */
const small = (wei: bigint) => (wei > 0n && wei < 1_000_000_000_000n ? '&lt;0.000001' : eth(wei));

/** `fundWallet`: the wallet of this bot's own dip fund, or null when it has none or it can't be read. */
export function hookText(s: HookState | null, prices: UsdPrices | null, admin?: { mode: Config['HOOK_ENABLED']; fundWallet: Address | null }): string {
  const sections = [INTRO];
  if (!s) {
    sections.push("It isn't on Ink yet, so it has paid nothing.");
  } else {
    const usdTag = (wei: bigint) => (prices && wei > 0n ? ` (${usdHtml(weiToUsd(wei, prices))})` : '');
    sections.push(
      `Paid to the dip fund so far: <b>${small(s.totalFeesWei)} ETH</b>${usdTag(s.totalFeesWei)}`,
      `Check it yourself: <a href="${addressUrl(INKCOME_HOOK.HOOK)}">the hook</a> · <a href="${addressUrl(INKCOME_HOOK.FUND)}">the dip fund's wallet</a>`,
    );
  }
  sections.push(SMALL_PRINT);
  if (admin) {
    const who = admin.mode === 'on' ? 'on for everyone' : admin.mode === 'admin' ? 'on for you only' : 'off';
    const pays = admin.fundWallet === null
      ? `The hook pays its fee to ${code(INKCOME_HOOK.FUND)}. This bot's dip fund is off or its wallet can't be read right now, so check on the fund's screen that it is the same wallet.`
      : admin.fundWallet.toLowerCase() === INKCOME_HOOK.FUND.toLowerCase()
        ? `The hook pays its fee as WETH. The dip fund turns it into plain ETH by itself once 0.0001 ETH has come together${s && s.fundWethWei > 0n ? `; ${small(s.fundWethWei)} WETH is waiting for that now` : ''}.`
        : `⚠️ The hook pays its fee to ${code(INKCOME_HOOK.FUND)}, and that is not the wallet of this bot's dip fund (${code(admin.fundWallet)}). The fees don't reach this bot's fund.`;
    sections.push(`<b>Only you see this (admin)</b>\nHook: ${who}\n${pays}`);
  }
  return sections.join('\n\n');
}

export function registerHookScreens(bot: Bot, d: {
  cfg: Config;
  farm: FarmService;
  isAdmin: (ctx: Context) => boolean;
  send: (ctx: Context, html: string, extra?: { reply_markup?: InlineKeyboard }) => Promise<unknown>;
}): void {
  const { cfg, farm, isAdmin, send } = d;

  const show = async (ctx: Context) => {
    try {
      const [state, prices] = await Promise.all([farm.hookStatus(), farm.prices()]);
      // The fund's wallet is only made when the dip fund is switched on: with it off there is none to compare with.
      const fundWallet = () => (cfg.DIP_ENABLED === 'off' ? null : farm.dipFundWallet().then((w) => w.address, () => null));
      const admin = isAdmin(ctx) ? { mode: cfg.HOOK_ENABLED, fundWallet: await fundWallet() } : undefined;
      await send(ctx, hookText(state, prices, admin), { reply_markup: new InlineKeyboard().text('🔄 Refresh', 'm:hook') });
    } catch (err) {
      console.error('[hook]', err);
      await send(ctx, `The hook can't be read right now: ${esc(errorText(err))}`);
    }
  };

  // Hidden until the hook is switched on for this user, like an unknown command.
  const allowed = (ctx: Context) => ctx.from !== undefined && farm.hookAllowed(ctx.from.id);
  bot.command('hook', (ctx, next) => (allowed(ctx) ? show(ctx) : next()));
  bot.callbackQuery('m:hook', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (allowed(ctx)) await show(ctx);
  });
}
