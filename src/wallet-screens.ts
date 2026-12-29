import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { formatUnits, getAddress, isAddress, parseEther, parseUnits, type Address } from 'viem';
import { formatUsd, type UsdPrices } from './chain/price.js';
import type { Config } from './config.js';
import type { Db, Face, UserRow } from './db.js';
import { TOKENS, type TokenKey } from './farm/actions.js';
import { errorText, type FarmService } from './farm/service.js';
import { DEFAULT_STRATEGY, type Portfolio, type TxResult } from './farm/types.js';
import { code, esc, eth, usdHtml, weiToUsd } from './format.js';
import { exportPrivateKey, getOrCreateWallet } from './privy/wallets.js';

// What every INKCOME bot offers around the wallet itself, whichever bot the user is in: making the wallet, withdrawing,
// showing the private key and inviting friends. The wallet, the records and the locks are the same in both bots.

export const stableToUsd = (v: bigint, prices: UsdPrices) => Number(formatUnits(v, 6)) * prices.stable;
export const portfolioUsd = (p: Portfolio, prices: UsdPrices) =>
  weiToUsd(p.eth + p.weth + p.tydroWeth, prices) + stableToUsd(p.usdc + p.usdcE + p.usdt0 + p.tydroUsdc, prices);

export const usdc = (v: bigint) => {
  const [i, d = ''] = formatUnits(v, 6).split('.');
  const t = d.slice(0, 2).replace(/0+$/, '');
  return t ? `${i}.${t}` : i;
};

const KEY_MESSAGE_TTL_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;

type Asset = 'eth' | TokenKey;
/** `rest`: everything except a yield farming position that can't be closed right now. */
type What = { asset: Asset; amount: bigint | 'max' } | 'everything' | 'rest';
/** `wallet`: the wallet the money leaves, fixed when the withdrawal starts, whatever the user looks at meanwhile. */
type Pending = { wallet: number; at: number } & (
  | { kind: 'amount'; asset: Asset }
  | { kind: 'address'; what: What }
  | { kind: 'confirm'; what: What; to: Address }
);

const assetSymbol = (a: Asset) => (a === 'eth' ? 'ETH' : TOKENS[a].symbol);
const fmtAsset = (a: Asset, v: bigint) => (a === 'eth' ? eth(v) : usdc(v));

const creating = new Set<number>();
/**
 * Makes the wallet of someone who is new, with a referral from an invite link (t.me/<bot>?start=r_<code>), which only
 * counts for brand-new users. Null while it is being made already, also when the other bot is doing that.
 */
export async function createUser(d: { cfg: Config; db: Db; bot: Bot }, tgId: number, payload: string, face: Face): Promise<UserRow | null> {
  const { cfg, db, bot } = d;
  if (creating.has(tgId)) return null;
  creating.add(tgId);
  try {
    const refMatch = /^r_([a-z0-9]{8})$/i.exec(payload.trim());
    const referrer = refMatch ? db.getUserByRefCode(refMatch[1]) : null;
    const { walletId, address } = await getOrCreateWallet(cfg, tgId);
    db.insertUser({
      tgId, walletId, address, strategy: DEFAULT_STRATEGY, state: { lastSwapAt: null, lastTydroAt: null }, active: false,
      referredBy: referrer && referrer.tgId !== tgId ? referrer.tgId : null,
    }, face);
    if (referrer && referrer.tgId !== tgId) {
      await bot.api
        .sendMessage(referrer.tgId, `🎉 Someone joined with your invite link. You'll earn ${cfg.REFERRAL_SHARE_PERCENT}% of the fees they pay, straight to your bot wallet.`)
        .catch(() => {});
    }
    return db.getUser(tgId);
  } finally {
    creating.delete(tgId);
  }
}
export const isCreating = (tgId: number) => creating.has(tgId);

/**
 * Makes one more wallet for someone, only for dip funds. `walletNo` is the number they were shown: when it is not the
 * next one any more (a second press on the same button), nothing is made. Null then.
 */
export async function createExtraWallet(d: { cfg: Config; db: Db; farm: FarmService }, personTg: number, walletNo: number): Promise<UserRow | null> {
  if (creating.has(personTg) || d.farm.nextWalletNo(personTg) !== walletNo) return null;
  creating.add(personTg);
  try {
    const made = d.db.addWallet(personTg, { walletNo, ...(await getOrCreateWallet(d.cfg, personTg, walletNo)) });
    console.log(`[wallets] user ${personTg} added wallet ${walletNo}: ${made.address}`);
    return made;
  } finally {
    creating.delete(personTg);
  }
}

export const walletName = (u: Pick<UserRow, 'walletNo'>) => `Wallet ${u.walletNo}`;
/** Says which wallet a message is about, on a line of its own. Nothing for people who have only one. */
export const walletLine = (db: Db, tgId: number): string => {
  const u = db.getUser(tgId);
  return u && db.walletsOf(u.personTg).length > 1 ? `👛 <b>${walletName(u)}</b>\n` : '';
};

/** What the user's "Yield farming" position is worth, 0 without one, or null if it can't be read right now. */
export const lpWorth = (farm: FarmService, u: UserRow): Promise<bigint | null> =>
  farm.lpStatus(u).then((s) => (s ? s.valueWei + s.waitingFeesWei : 0n), (err) => {
    console.error('[lp]', err);
    return null;
  });

export function registerWalletScreens(bot: Bot, d: {
  cfg: Config;
  db: Db;
  farm: FarmService;
  /** Which bot this is: the words differ a little, what happens doesn't. */
  face: Face;
  /** What an invite says next to the link. */
  shareText: string;
  userOrPrompt: (ctx: Context) => Promise<UserRow | null>;
  send: (ctx: Context, html: string, extra?: Parameters<Context['reply']>[1]) => ReturnType<Context['reply']>;
  txLines: (r: TxResult[]) => string;
  background: (fn: () => Promise<unknown>) => void;
  /** Ends whatever else was waiting for a typed answer from this user. */
  cancelOther: (tgId: number) => void;
  /** The bot in which people switch between their wallets: shows the menu of the one that was picked. */
  showMenu?: (ctx: Context, u: UserRow) => Promise<unknown>;
}): { cancel: (tgId: number) => void } {
  const { cfg, db, farm, userOrPrompt, send, txLines, background, cancelOther } = d;
  const main = d.face === 'main';
  /** By person, like every typed answer: one at a time, whichever wallet it is about. */
  const pending = new Map<number, Pending>();
  /** The wallet a button names by its number. A button without one means the wallet the user is in. */
  const walletFrom = async (ctx: Context, walletNo?: string) => (walletNo && ctx.from && db.walletOf(ctx.from.id, Number(walletNo))) || userOrPrompt(ctx);
  const lpWei = (u: UserRow) => lpWorth(farm, u);

  // ---------- Withdraw: asset -> amount -> address -> confirm ----------

  const showWithdraw = async (ctx: Context, walletNo?: string) => {
    const u = await walletFrom(ctx, walletNo);
    if (!u) return;
    pending.delete(u.personTg);
    cancelOther(u.personTg);
    const no = u.walletNo;
    /** Whether the words for airdrop farming fit: an extra wallet never farms. */
    const farms = main && no === 1;
    const dipFunds = farm.dipFunds(u.tgId);
    const [p, prices, lp] = await Promise.all([farm.portfolio(u), farm.prices(), lpWei(u)]);
    const onTydro = p.tydroWeth > 0n || p.tydroUsdc > 0n;
    const usdTag = (v: number) => (prices ? ` · ${formatUsd(v)}` : '');
    const kb = new InlineKeyboard().text(`ETH (${eth(p.eth)}${prices ? usdTag(weiToUsd(p.eth, prices)) : ''})`, `wd:eth:${no}`);
    const held: [TokenKey, bigint][] = [['usdc', p.usdc], ['usdcE', p.usdcE], ['usdt0', p.usdt0]];
    for (const [k, v] of held) if (v > 0n) kb.text(`${TOKENS[k].symbol} (${usdc(v)})`, `wd:${k}:${no}`);
    kb.row().text(`💯 Everything${prices && lp !== null ? ` (${formatUsd(portfolioUsd(p, prices) + weiToUsd(lp, prices))})` : ''}${farms || onTydro ? ', also exits Tydro' : ''}${lp === 0n ? '' : farms || onTydro ? ' and Yield farming' : ', also exits Yield farming'}`, `wd:all:${no}`).row().text('Cancel', 'wd:cancel');
    const dipNote = dipFunds.length
      ? `\n\nYou have ${dipFunds.length === 1 ? 'a dip fund' : `${dipFunds.length} dip funds`}. ${eth(farm.lpGasWei(u))} ETH stays in the wallet for ${dipFunds.length === 1 ? 'it' : 'them'} unless you choose <b>Everything</b>, which sells ${dipFunds.length === 1 ? "the fund's" : "the funds'"} coins and closes ${dipFunds.length === 1 ? 'it' : 'them'} first.`
      : '';
    await send(ctx, `${walletLine(db, u.tgId)}📤 <b>Withdraw</b>\nWhat do you want to send?${onTydro ? `\n\nSome funds are supplied on Tydro. Choose <b>Everything</b> to include them.` : ''}${lp === 0n ? '' : '\n\nYou also have a yield farming position. <b>Everything</b> closes it too.'}${dipNote}`, { reply_markup: kb });
  };
  bot.command('withdraw', (ctx) => showWithdraw(ctx));
  bot.callbackQuery(/^m:withdraw(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showWithdraw(ctx, ctx.match[1]);
  });

  bot.callbackQuery(/^wd:(eth|usdc|usdcE|usdt0|all|cancel|go)(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const person = ctx.from.id;
    if (!db.getUser(person)) return;
    const step = ctx.match[1];
    if (step === 'cancel') {
      pending.delete(person);
      return send(ctx, 'Withdrawal cancelled.');
    }
    if (step === 'go') return confirmed(ctx, person);
    // The wallet is the one the button was made for. Buttons from before there were extra wallets name none: the first.
    const u = db.walletOf(person, Number(ctx.match[2] ?? 1));
    if (!u) return;
    if (step === 'eth' || step === 'usdc' || step === 'usdcE' || step === 'usdt0') {
      pending.set(person, { kind: 'amount', asset: step, wallet: u.tgId, at: Date.now() });
      return send(ctx, `${walletLine(db, u.tgId)}How much ${assetSymbol(step)}? Reply with a number (e.g. ${step === 'eth' ? '0.01' : '25'}) or <b>max</b>.`);
    }
    pending.set(person, { kind: 'address', what: 'everything', wallet: u.tgId, at: Date.now() });
    return send(ctx, `${walletLine(db, u.tgId)}Reply with the address to send everything to (on the Ink network).`);
  });

  /** The last press: sends what the confirmation said, from the wallet it said. */
  const confirmed = async (ctx: Context, person: number) => {
    const p = pending.get(person);
    pending.delete(person);
    const u = p && db.getUser(p.wallet);
    if (!p || !u || u.personTg !== person || p.kind !== 'confirm' || Date.now() - p.at > PENDING_TTL_MS) {
      return send(ctx, 'This withdrawal expired. Start again with /withdraw.');
    }
    await send(ctx, 'Sending…');
    background(async () => {
      try {
        const res = await farm.send(u, p.to, p.what);
        await send(ctx, `✅ <b>Done</b>\n${txLines(res)}${typeof p.what === 'string' && u.walletNo === 1 && (main || u.active) ? '\nAirdrop farming is paused.' : ''}`);
      } catch (err) {
        const text = `Withdrawal failed: ${esc(errorText(err))}\nYour funds are still in your wallet.`;
        const [position, funds] = [db.currentLp(u.tgId) !== null, farm.dipFunds(u.tgId).length > 0];
        if (p.what !== 'everything' || (!position && !funds) || pending.has(person)) return send(ctx, text);
        // A position that can't be closed, or a coin that can't be sold right now, must not lock up everything else.
        pending.set(person, { kind: 'confirm', what: 'rest', to: p.to, wallet: u.tgId, at: Date.now() });
        const except = [...(position ? ['your yield farming position'] : []), ...(funds ? ["your dip funds' coins, which stay in this wallet unsold (the funds are closed)"] : [])].join(' and ');
        await send(ctx, `${text}\n\nYou can try again later, or send everything except ${except} to ${code(p.to)} now.`, {
          reply_markup: new InlineKeyboard().text('📤 Send the rest now', 'wd:go').text('Cancel', 'wd:cancel'),
        });
      }
    });
  };

  bot.on('message:text', async (ctx, next) => {
    const person = ctx.from.id;
    const p = pending.get(person);
    const text = ctx.message.text.trim();
    if (!p || text.startsWith('/')) return next();
    const u = db.getUser(p.wallet);
    if (!u) return next();
    if (Date.now() - p.at > PENDING_TTL_MS) {
      pending.delete(person);
      return send(ctx, 'That withdrawal expired. Start again with /withdraw.');
    }

    if (p.kind === 'amount') {
      let amount: bigint | 'max';
      if (text.toLowerCase() === 'max') amount = 'max';
      else {
        const clean = text.replace(',', '.');
        if (!/^\d+(\.\d+)?$/.test(clean)) return send(ctx, 'Please reply with a number like 0.01, or max.');
        try {
          amount = p.asset === 'eth' ? parseEther(clean) : parseUnits(clean, 6);
        } catch {
          return send(ctx, 'That amount has too many decimal places.');
        }
        if (amount === 0n) return send(ctx, 'The amount must be more than 0.');
      }
      pending.set(person, { kind: 'address', what: { asset: p.asset, amount }, wallet: u.tgId, at: Date.now() });
      return send(ctx, 'Reply with the address to send to (on the Ink network).');
    }

    if (p.kind === 'address') {
      if (!isAddress(text, { strict: false })) return send(ctx, 'That isn\'t a valid address. It should start with 0x and be 42 characters long.');
      const to = getAddress(text);
      if (to === u.address) return send(ctx, 'That\'s this wallet\'s own address. Send a different one.');
      let summary: string;
      const prices = await farm.prices();
      const approxUsd = (wei: bigint) => (prices ? `, about ${usdHtml(weiToUsd(wei, prices))}` : '');
      if (typeof p.what === 'string') {
        const lp = await lpWei(u);
        const total = prices && lp !== null ? `, about ${usdHtml(portfolioUsd(await farm.portfolio(u), prices) + weiToUsd(lp, prices))}` : '';
        const funds = farm.dipFunds(u.tgId).length;
        const dipPart = !funds ? '' : p.what === 'rest' ? `. Your dip ${funds === 1 ? 'fund is' : 'funds are'} closed and ${funds === 1 ? 'its' : 'their'} coins stay in this wallet` : `. Your dip ${funds === 1 ? "fund's" : "funds'"} coins are sold first, at the price of the moment`;
        summary = `everything: all ETH and stablecoins, ${main && u.walletNo === 1 ? "including what's on Tydro" : "including anything the INKCOME bot has on Tydro"}${lp === 0n ? '' : ' and in Yield farming'}${total}${dipPart}`;
      } else if (p.what.asset === 'eth') {
        if (p.what.amount === 'max') {
          const max = await farm.maxSendableEth(u, to);
          summary = `all ETH (${eth(max)} after the network fee${approxUsd(max)})${farm.lpGasWei(u) > 0n ? `, keeping ${esc(farm.keepReason(u))}` : ''}`;
        } else {
          summary = `${eth(p.what.amount)} ETH${prices ? ` (${usdHtml(weiToUsd(p.what.amount, prices))})` : ''}`;
        }
      } else {
        const sym = assetSymbol(p.what.asset);
        summary = p.what.amount === 'max' ? `all ${sym}` : `${fmtAsset(p.what.asset, p.what.amount)} ${sym}`;
      }
      pending.set(person, { kind: 'confirm', what: p.what, to, wallet: u.tgId, at: Date.now() });
      // An address of their own is said by name: it is the easiest one to mix up.
      const own = db.walletsOf(person).find((w) => w.address.toLowerCase() === to.toLowerCase());
      const kb = new InlineKeyboard().text('✅ Confirm', 'wd:go').text('Cancel', 'wd:cancel');
      return send(ctx, `${walletLine(db, u.tgId)}Send <b>${summary}</b> to\n${code(to)}${own ? ` (your own ${walletName(own)})` : ''}\non the Ink network?\n\nDouble-check the address. Sent funds can't be recovered.${cfg.DRY_RUN ? '\n🧪 <i>Test mode: this will only be simulated.</i>' : ''}`, { reply_markup: kb });
    }

    return next();
  });

  // ---------- Referrals ----------

  const showReferrals = async (ctx: Context) => {
    const here = await userOrPrompt(ctx);
    // Invites belong to the person, and what they earn goes to the first wallet.
    const u = here && db.getUser(here.personTg);
    if (!u) return;
    const link = `https://t.me/${ctx.me.username}?start=r_${u.refCode}`;
    const stats = db.referralStats(u.tgId);
    const prices = await farm.prices();
    const earnedUsd = prices ? ` (${usdHtml(weiToUsd(stats.earnedWei, prices))})` : '';
    const kb = new InlineKeyboard().url('📣 Share invite link', `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(d.shareText)}`);
    await send(
      ctx,
      `🎁 <b>Referrals</b>
Invite friends and earn <b>${cfg.REFERRAL_SHARE_PERCENT}%</b> of the platform fees they pay, for as long as they use the bot. Rewards go straight to your ${db.walletsOf(u.personTg).length > 1 ? walletName(u) : 'bot wallet'}, in ETH.

Your link:
${code(link)}

Friends invited: <b>${stats.invited}</b>
Earned so far: <b>${eth(stats.earnedWei)} ETH</b>${earnedUsd}${(main ? cfg.swapFeePpm : cfg.dipFeePpm) === 0n ? '\n\n<i>Fees are currently off, so there is nothing to earn yet.</i>' : ''}`,
      { reply_markup: kb },
    );
  };
  bot.command('referrals', showReferrals);
  bot.callbackQuery('m:ref', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showReferrals(ctx);
  });

  // ---------- Export private key ----------

  const showExport = async (ctx: Context, walletNo?: string) => {
    const u = await walletFrom(ctx, walletNo);
    if (!u) return;
    const kb = new InlineKeyboard().text('🔑 Show my private key', `ex:go:${u.walletNo}`).row().text('Cancel', 'ex:cancel');
    await send(ctx, `${walletLine(db, u.tgId)}🔑 <b>Export private key</b>
Your private key gives full control of this wallet. You can import it into MetaMask or Rabby.

• Never share it with anyone. We will never ask for it.
• Anyone who sees it can take your funds.
• The message deletes itself after ${KEY_MESSAGE_TTL_MS / 1000} seconds.`, { reply_markup: kb });
  };
  bot.command('export', (ctx) => showExport(ctx));
  bot.callbackQuery(/^m:export(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showExport(ctx, ctx.match[1]);
  });

  bot.callbackQuery(/^ex:(go|cancel)(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.match[1] === 'cancel') return ctx.deleteMessage().catch(() => {});
    const u = db.walletOf(ctx.from.id, Number(ctx.match[2] ?? 1));
    if (!u) return;
    await ctx.deleteMessage().catch(() => {});
    try {
      const key = await exportPrivateKey(cfg, u.walletId);
      console.log(`[export] user ${u.tgId} exported the key for ${u.address}`);
      const msg = await send(ctx, `${walletLine(db, u.tgId)}🔑 Private key for ${code(u.address)}\n\n<tg-spoiler>${code(key)}</tg-spoiler>\n\nTap to reveal. This message deletes itself in ${KEY_MESSAGE_TTL_MS / 1000} seconds.`, { protect_content: true });
      setTimeout(() => {
        bot.api.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
      }, KEY_MESSAGE_TTL_MS);
    } catch (err) {
      console.error('[export]', err);
      await send(ctx, `Couldn't export the key: ${esc(errorText(err))}`);
    }
  });

  // ---------- Several wallets: the list, picking one, adding one ----------

  /**
   * In the dip bot people switch between their wallets here. The main bot always works on the first one, so there the
   * list only appears for people who have more, with a way to every wallet's money: it must be reachable without the
   * dip bot too.
   */
  const showWallets = async (ctx: Context, person: number) => {
    const wallets = db.walletsOf(person);
    const next = d.showMenu ? farm.nextWalletNo(person) : null;
    const picked = d.showMenu ? db.pickedWallet(person)?.walletNo : undefined;
    const [balances, prices] = await Promise.all([farm.ethIn(wallets).catch(() => null), farm.prices()]);
    const lines = wallets.map((w, i) => {
      const funds = farm.dipFunds(w.tgId).length;
      const has = balances ? `${eth(balances[i])} ETH${prices ? ` (${usdHtml(weiToUsd(balances[i], prices))})` : ''}` : "balance can't be read right now";
      return `${w.walletNo === picked ? '✅' : '👛'} <b>${walletName(w)}</b>: ${has}, ${funds === 1 ? '1 dip fund' : `${funds} dip funds`}\n${code(w.address)}`;
    });
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      if (d.showMenu) kb.text(`${w.walletNo === picked ? '✅' : '👛'} ${walletName(w)}`, `w:use:${w.walletNo}`).row();
      else if (w.walletNo > 1) kb.text(`📉 ${walletName(w)}`, `m:dip:${w.walletNo}`).text('📤 Withdraw', `m:withdraw:${w.walletNo}`).text('🔑 Key', `m:export:${w.walletNo}`).row();
    }
    if (next) kb.text('➕ New wallet', 'w:new');
    await send(ctx, `👛 <b>Your wallets</b>\n\n${lines.join('\n\n')}\n\nEach wallet has its own address, private key, ETH and dip funds. ${wallets.length > 1 ? `Airdrop farming only ever uses ${walletName(wallets[0])}.` : ''}`.trim(), { reply_markup: kb });
  };
  const hasList = (person: number) => db.walletsOf(person).length > 1 || (d.showMenu !== undefined && farm.nextWalletNo(person) !== null);
  bot.command('wallets', async (ctx, next) => {
    if (!ctx.from || !hasList(ctx.from.id)) return next();
    await showWallets(ctx, ctx.from.id);
  });
  bot.callbackQuery('w:list', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (hasList(ctx.from.id)) await showWallets(ctx, ctx.from.id);
  });

  const showMenu = d.showMenu;
  if (showMenu) {
    /** Whatever was half typed belonged to the wallet the user was in before. */
    const pick = (u: UserRow) => {
      pending.delete(u.personTg);
      cancelOther(u.personTg);
      db.pickWallet(u.personTg, u.walletNo);
    };
    bot.callbackQuery(/^w:use:(\d+)$/, async (ctx) => {
      await ctx.answerCallbackQuery();
      const u = db.walletOf(ctx.from.id, Number(ctx.match[1]));
      if (!u) return;
      pick(u);
      await showMenu(ctx, u);
    });
    bot.callbackQuery('w:new', async (ctx) => {
      await ctx.answerCallbackQuery();
      const no = farm.nextWalletNo(ctx.from.id);
      if (no === null) return send(ctx, `You can't add another wallet right now. One person can have at most ${cfg.DIP_MAX_WALLETS}.`);
      await send(ctx, newWalletText(no), { reply_markup: new InlineKeyboard().text(`✅ Create ${walletName({ walletNo: no })}`, `w:make:${no}`).text('Cancel', 'w:list') });
    });
    bot.callbackQuery(/^w:make:(\d+)$/, async (ctx) => {
      await ctx.answerCallbackQuery();
      const [person, no] = [ctx.from.id, Number(ctx.match[1])];
      try {
        const made = await createExtraWallet({ cfg, db, farm }, person, no);
        if (!made) return db.walletOf(person, no) ? await showWallets(ctx, person) : undefined;
        pick(made);
        await send(ctx, `✅ <b>${walletName(made)} is ready</b>

<b>Deposit ETH on the Ink network</b> (chain 57073) to:
${code(made.address)}
Funds sent on another network can be lost. You are in ${walletName(made)} now; switch with 👛 Wallets.`);
        // Known starting balances, so the first deposit gets a message.
        await farm.rememberBalances(made.tgId);
        await showMenu(ctx, made);
      } catch (err) {
        console.error('[wallets]', err);
        await send(ctx, `Couldn't create the wallet: ${esc(errorText(err))}\nPlease try again in a moment.`);
      }
    });
  }

  return { cancel: (tgId) => void pending.delete(tgId) };
}

/** Said before an extra wallet is made: what it is for, and what it could mean for the airdrop. */
export const newWalletText = (walletNo: number) => `➕ <b>Create ${walletName({ walletNo })}?</b>

It has its own address, private key, ETH and dip funds, so you can keep money apart. It is only for dip funds: airdrop farming never uses it.

⚠️ <b>If you care about the INK airdrop:</b> Ink says it will filter out people who farm with several wallets. This wallet doesn't farm, but it does trade on Ink, and nobody knows how Ink will count that. One wallet is the safer choice.`;
