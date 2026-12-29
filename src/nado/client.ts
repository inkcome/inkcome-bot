import { concatHex, pad, stringToHex, type Address, type Hex } from 'viem';
import type { FarmWalletClient } from '../farm/types.js';

// Nado: the perpetuals exchange on Ink that "price protection" bets on (docs.nado.xyz, read on 2026-12-27).
//
// Orders are matched by Nado's own server (the "sequencer") and settled on Ink later. So unlike everything else the
// bot does, placing an order is an HTTPS request signed by the user's wallet, not a transaction. Deposits are
// ordinary transactions to Nado's Endpoint contract; withdrawals are a signed request, and the tokens arrive on Ink
// some minutes later.

export const NADO = {
  GATEWAY: 'https://api.prod.nado.xyz/gateway/v1',
  /** Takes deposits and checks signatures. Compared with the gateway's own answer by `verify:contracts`. */
  ENDPOINT: '0x05ec92D78ED421f3D3Ada77FFdE167106565974E',
  /** Computes the hash of an order on-chain: how `verify:contracts` proves the bot signs orders correctly. */
  OFFCHAIN_EXCHANGE: '0x8373C3Aa04153aBc0cfD28901c3c971a946994ab',
  CHAIN_ID: 57073,
  /** USDT0 as collateral. */
  QUOTE_PRODUCT: 0,
  ETH_PERP: 4,
  /** The bot's own compartment in the user's Nado account, apart from anything they do there themselves. */
  SUBACCOUNT: 'inkcome',
} as const satisfies Record<string, string | number | Address>;

/** Where one of Nado's two networks lives: its server, the chain, and the contract that takes deposits and checks signatures. */
export interface NadoNetwork {
  gateway: string;
  chainId: number;
  endpoint: Address;
}
export const NADO_MAINNET: NadoNetwork = { gateway: NADO.GATEWAY, chainId: NADO.CHAIN_ID, endpoint: NADO.ENDPOINT };
/** Nado's test network on Ink Sepolia, with play money. The bot never uses it; `scripts/nado-testnet.ts` does. */
export const NADO_TESTNET: NadoNetwork = { gateway: 'https://api.test.nado.xyz/gateway/v1', chainId: 763373, endpoint: '0x698D87105274292B5673367DEC81874Ce3633Ac2' };

export const endpointAbi = [
  { type: 'function', name: 'depositCollateral', stateMutability: 'nonpayable', inputs: [{ name: 'subaccountName', type: 'bytes12' }, { name: 'productId', type: 'uint32' }, { name: 'amount', type: 'uint128' }], outputs: [] },
] as const;

export const offchainExchangeAbi = [
  {
    type: 'function', name: 'getDigest', stateMutability: 'view',
    inputs: [{ name: 'productId', type: 'uint32' }, {
      name: 'order', type: 'tuple', components: [
        { name: 'sender', type: 'bytes32' }, { name: 'priceX18', type: 'int128' }, { name: 'amount', type: 'int128' },
        { name: 'expiration', type: 'uint64' }, { name: 'nonce', type: 'uint64' }, { name: 'appendix', type: 'uint128' },
      ],
    }],
    outputs: [{ type: 'bytes32' }],
  },
] as const;

/** Nado counts every balance with 18 decimals; USDT0 itself has 6. */
const USDT0_TO_X18 = 10n ** 12n;
/** To a plain number, exact to 8 decimals (a number can't hold all 18). */
const fromX18 = (v: string | bigint) => Number(BigInt(v) / 10n ** 10n) / 1e8;

export const subaccountName = (): Hex => pad(stringToHex(NADO.SUBACCOUNT), { dir: 'right', size: 12 });
/** The 32 bytes Nado knows an account by: the wallet's address, then the compartment's name. */
export const subaccountOf = (address: Address): Hex => concatHex([address, subaccountName()]);

// ---------------- What gets signed ----------------

export interface NadoOrder {
  sender: Hex;
  priceX18: bigint;
  /** Positive buys, negative sells. 18 decimals. */
  amount: bigint;
  expiration: bigint;
  nonce: bigint;
  appendix: bigint;
}

const orderTypes = {
  Order: [
    { name: 'sender', type: 'bytes32' }, { name: 'priceX18', type: 'int128' }, { name: 'amount', type: 'int128' },
    { name: 'expiration', type: 'uint64' }, { name: 'nonce', type: 'uint64' }, { name: 'appendix', type: 'uint128' },
  ],
} as const;
const withdrawTypes = {
  WithdrawCollateral: [
    { name: 'sender', type: 'bytes32' }, { name: 'productId', type: 'uint32' }, { name: 'amount', type: 'uint128' }, { name: 'nonce', type: 'uint64' },
  ],
} as const;

const domain = (verifyingContract: Address, chainId: number) => ({ name: 'Nado', version: '0.0.1', chainId, verifyingContract }) as const;
/** An order is signed for "the contract" whose address is simply the product's number. */
const productAddress = (productId: number): Address => pad(`0x${productId.toString(16)}`, { size: 20 });

export function orderTypedData(productId: number, message: NadoOrder, chainId: number = NADO.CHAIN_ID) {
  return { domain: domain(productAddress(productId), chainId), types: orderTypes, primaryType: 'Order', message } as const;
}

export function withdrawTypedData(message: { sender: Hex; productId: number; amount: bigint; nonce: bigint }, net: NadoNetwork = NADO_MAINNET) {
  return { domain: domain(net.endpoint, net.chainId), types: withdrawTypes, primaryType: 'WithdrawCollateral', message } as const;
}

/**
 * Signs an order or a withdrawal with the user's wallet. The numbers go in as text: the library that signs through
 * Privy turns numbers into hex and refuses negative ones, and a sell order's amount is negative. Text gives the same
 * signature (checked with the real Privy app by `scripts/privy-smoke.ts`).
 */
export function signTyped(wallet: FarmWalletClient, typed: ReturnType<typeof orderTypedData> | ReturnType<typeof withdrawTypedData>): Promise<Hex> {
  const message = Object.fromEntries(Object.entries(typed.message).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
  return wallet.signTypedData({ account: wallet.account, domain: typed.domain, types: typed.types, primaryType: typed.primaryType, message } as never);
}

/**
 * "Fill what you can right now and cancel the rest" (version 1, immediate-or-cancel), optionally only ever making
 * the position smaller. Bit layout: Nado's docs, "Order Appendix".
 */
export const appendix = (reduceOnly: boolean): bigint => 1n | (1n << 9n) | (reduceOnly ? 1n << 11n : 0n);

/** The first 44 bits say until when Nado may still take the order (milliseconds), the last 20 make it unique. */
export function orderNonce(nowMs: number, random = Math.floor(Math.random() * 2 ** 20)): bigint {
  return (BigInt(nowMs + 60_000) << 20n) + BigInt(random);
}

// ---------------- The account ----------------

export interface NadoAccount {
  exists: boolean;
  /** USDT0 held as collateral, in dollars. Negative when it has been borrowed against. */
  usdt0: number;
  /** ETH sold short (positive), or bought long (negative: the bot never does that). */
  shortEth: number;
  /** What the account would be worth if everything were closed now, in dollars. */
  equityUsd: number;
  /** Dollars left before Nado starts closing the position by force. */
  untilLiquidationUsd: number;
  /** Nado's reference ETH price. */
  price: number;
  /** The smallest order, in dollars, and the steps an order's size (in ETH) and price (in dollars) must be multiples of. */
  minOrderUsd: number;
  sizeStep: number;
  priceStep: number;
}

/** The steps of Nado's ETH market, as its account answer gives them. */
export type NadoSteps = Pick<NadoAccount, 'sizeStep' | 'priceStep'>;

export interface NadoApi {
  account(address: Address): Promise<NadoAccount>;
  /** The best prices to sell at (bid) and to buy at (ask) right now. */
  book(): Promise<{ bid: number; ask: number }>;
  /** Sells (`eth` < 0) or buys (`eth` > 0) ETH-PERP right now, no worse than `limit`. What isn't filled at once is dropped. */
  order(wallet: FarmWalletClient, address: Address, eth: number, limit: number, reduceOnly: boolean, steps: NadoSteps): Promise<void>;
  /** USDT0 (6 decimals) that can be taken out now. */
  withdrawable(address: Address): Promise<bigint>;
  /**
   * How many requests of this wallet (withdrawals and the like, not orders) Nado has accepted so far. The next one
   * must carry this number, and the number going up is the proof that Nado took it.
   */
  txNonce(address: Address): Promise<number>;
  /** Asks Nado to send USDT0 (6 decimals) back to the wallet, as request number `nonce`. It arrives on Ink some minutes later. */
  withdraw(wallet: FarmWalletClient, address: Address, usdt0: bigint, nonce: number): Promise<void>;
}

/** Nado said no. `code` is its error number (docs, "Errors"). */
export class NadoError extends Error {
  constructor(message: string, readonly code: number | null) {
    super(message);
    this.name = 'NadoError';
  }
}
/** The order is smaller than Nado's minimum. */
export const isTooSmall = (err: unknown) => err instanceof NadoError && (err.code === 2003 || err.code === 2094);

/** Refusals that have nothing to do with the order itself: a risky address, signatures Nado can't accept, maintenance. */
const REFUSES_ANYTHING = [2021, 2027, 2028, 2034, 2035, 2068];
/**
 * Whether Nado would refuse whatever this wallet asks right now, or can't be reached. Errors from 1000 on are about
 * access: too many requests, a blocked address, a blocked country (where the bot's server is), maintenance.
 */
export const refusesAnything = (err: unknown) => !(err instanceof NadoError) || err.code === null || err.code < 2000 || REFUSES_ANYTHING.includes(err.code);

const TIMEOUT_MS = 20_000;

/** Whole steps of `step`, as an 18-decimal integer. Rounds toward zero. */
export function toStepsX18(value: number, step: number): bigint {
  const stepX18 = BigInt(Math.round(step * 1e18));
  return (BigInt(Math.trunc(Math.abs(value) / step + 1e-9)) * stepX18) * (value < 0 ? -1n : 1n);
}

export class HttpNado implements NadoApi {
  constructor(private readonly net: NadoNetwork = NADO_MAINNET, private readonly fetcher: typeof fetch = fetch) {}

  private async call<T>(path: 'query' | 'execute', body: unknown): Promise<T> {
    const res = await this.fetcher(`${this.net.gateway}/${path}`, {
      method: 'POST',
      // Nado's gateway refuses requests that don't accept compressed answers.
      headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip, br, deflate' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let json: { status?: string; data?: T; error?: string; error_code?: number };
    try {
      json = JSON.parse(text);
    } catch {
      throw new NadoError(`Nado answered ${res.status}: ${text.slice(0, 120)}`, null);
    }
    if (json.status !== 'success') throw new NadoError(json.error ?? `Nado answered ${res.status}`, json.error_code ?? null);
    return json.data as T;
  }

  async account(address: Address): Promise<NadoAccount> {
    const d = await this.call<{
      exists: boolean;
      healths: { health: string }[];
      spot_balances: { product_id: number; balance: { amount: string } }[];
      perp_balances: { product_id: number; balance: { amount: string } }[];
      perp_products: { product_id: number; oracle_price_x18: string; book_info: { size_increment: string; price_increment_x18: string; min_size: string } }[];
    }>('query', { type: 'subaccount_info', subaccount: subaccountOf(address) });
    const perp = d.perp_products.find((p) => p.product_id === NADO.ETH_PERP);
    if (!perp) throw new NadoError("Nado's ETH market can't be found.", null);
    return {
      exists: d.exists,
      usdt0: fromX18(d.spot_balances.find((b) => b.product_id === NADO.QUOTE_PRODUCT)?.balance.amount ?? '0'),
      shortEth: 0 - fromX18(d.perp_balances.find((b) => b.product_id === NADO.ETH_PERP)?.balance.amount ?? '0'),
      // healths: [0] for opening new positions, [1] until liquidation, [2] plain value.
      equityUsd: fromX18(d.healths[2]?.health ?? '0'),
      untilLiquidationUsd: fromX18(d.healths[1]?.health ?? '0'),
      price: fromX18(perp.oracle_price_x18),
      minOrderUsd: fromX18(perp.book_info.min_size),
      sizeStep: fromX18(perp.book_info.size_increment),
      priceStep: fromX18(perp.book_info.price_increment_x18),
    };
  }

  async book(): Promise<{ bid: number; ask: number }> {
    const d = await this.call<{ bid_x18: string; ask_x18: string }>('query', { type: 'market_price', product_id: NADO.ETH_PERP });
    const [bid, ask] = [fromX18(d.bid_x18), fromX18(d.ask_x18)];
    if (!(bid > 0) || !(ask >= bid)) throw new NadoError("Nado's ETH market has no usable prices right now.", null);
    return { bid, ask };
  }

  async order(wallet: FarmWalletClient, address: Address, eth: number, limit: number, reduceOnly: boolean, steps: NadoSteps): Promise<void> {
    if (!(steps.sizeStep > 0) || !(steps.priceStep > 0)) throw new NadoError("Nado's ETH market gave no order steps.", null);
    const now = Date.now();
    const order: NadoOrder = {
      sender: subaccountOf(address),
      priceX18: BigInt(Math.round(limit / steps.priceStep)) * BigInt(Math.round(steps.priceStep * 1e18)),
      amount: toStepsX18(eth, steps.sizeStep),
      expiration: BigInt(Math.floor(now / 1000) + 60),
      nonce: orderNonce(now),
      appendix: appendix(reduceOnly),
    };
    if (order.amount === 0n) return;
    const signature = await signTyped(wallet, orderTypedData(NADO.ETH_PERP, order, this.net.chainId));
    await this.call('execute', {
      place_order: {
        product_id: NADO.ETH_PERP,
        order: {
          sender: order.sender, priceX18: order.priceX18.toString(), amount: order.amount.toString(),
          expiration: order.expiration.toString(), nonce: order.nonce.toString(), appendix: order.appendix.toString(),
        },
        signature,
      },
    });
  }

  async withdrawable(address: Address): Promise<bigint> {
    const d = await this.call<{ max_withdrawable: string }>('query', {
      type: 'max_withdrawable', product_id: NADO.QUOTE_PRODUCT, sender: subaccountOf(address), spot_leverage: 'false',
    });
    return BigInt(d.max_withdrawable) / USDT0_TO_X18;
  }

  async txNonce(address: Address): Promise<number> {
    const nonces = await this.call<{ tx_nonce: string }>('query', { type: 'nonces', address });
    const n = Number(nonces.tx_nonce);
    if (!Number.isSafeInteger(n) || n < 0) throw new NadoError(`Nado gave an unusable request count: ${nonces.tx_nonce}`, null);
    return n;
  }

  async withdraw(wallet: FarmWalletClient, address: Address, usdt0: bigint, nonce: number): Promise<void> {
    const tx = { sender: subaccountOf(address), productId: NADO.QUOTE_PRODUCT, amount: usdt0, nonce: BigInt(nonce) };
    const signature = await signTyped(wallet, withdrawTypedData(tx, this.net));
    await this.call('execute', {
      withdraw_collateral: { tx: { sender: tx.sender, productId: tx.productId, amount: tx.amount.toString(), nonce: tx.nonce.toString() }, signature, spot_leverage: false },
    });
  }
}
