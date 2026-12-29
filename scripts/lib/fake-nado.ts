// A stand-in for Nado in tests. Nado matches orders on its own server, which a local copy of Ink doesn't have, so
// this keeps the accounts itself: it counts real deposits it finds on the local chain, fills orders at its own
// price, and pays withdrawals out when the test says so. It checks every order's signature, as Nado does.
import { parseAbiItem, verifyTypedData, type Address, type PublicClient } from 'viem';
import { ADDR } from '../../src/chain/addresses.js';
import type { FarmWalletClient } from '../../src/farm/types.js';
import { appendix, NADO, NadoError, orderNonce, orderTypedData, signTyped, subaccountOf, toStepsX18, withdrawTypedData, type NadoAccount, type NadoApi, type NadoSteps } from '../../src/nado/client.js';

const TAKER_FEE = 0.00035;
const SPREAD = 0.005;
/** Where a deposit's USDT0 ends up: Nado's Clearinghouse, or its Endpoint on the way there. */
const NADO_HOLDERS = ['0xD218103918C19D0A10cf35300E4CfAfbD444c5fE', NADO.ENDPOINT].map((a) => a.toLowerCase());

interface Account {
  usdt0: number;
  shortEth: number;
  /** Dollars taken in for the ETH sold short, minus what buying it back cost. */
  quote: number;
  counted: bigint;
  /** USDT0 (6 decimals) Nado has agreed to send and the test hasn't delivered yet. */
  owed: bigint;
  /** Requests (withdrawals) Nado has accepted from this wallet. */
  txNonce: number;
}

export class FakeNado implements NadoApi {
  minOrderUsd = 100;
  sizeStep = 0.001;
  priceStep = 0.01;
  /** A bet's result stays apart from the USDT0 balance when the bet ends, until the test calls `settle`: it counts, but can't be taken out. */
  settleLater = false;
  /** Nado says no to every withdrawal (with an error of its own, not a lost connection). */
  refuseWithdrawals = false;
  /** Orders are accepted and then not filled, as when the price runs away. */
  fillNothing = false;
  /**
   * Nado's 1 USDT0 fee comes on top of a withdrawal, so asking for everything is refused. That is what the real Nado
   * does (its public records, 2026-12-27). Set to false for a Nado that takes the fee out of the amount instead.
   */
  feeOnTop = true;
  /** Orders and withdrawals are refused because of where the bot connects from; looking still works, and so do deposits (error 1002). */
  blockedLocation = false;
  /** Every request fails, as when Nado can't be reached. */
  down = false;
  /** This many withdrawal requests get lost: they fail and nothing happens. */
  loseWithdrawals = 0;
  /** A deposit is only counted after this many more looks at the account. */
  slowDeposits = 0;
  /** Bets Nado closed by force because the cushion was used up (under 1% of the bet). The bot must never let it come to that. */
  liquidations = 0;
  /** Every order that was accepted, filled or not. */
  orders: { address: Address; eth: number; limit: number; reduceOnly: boolean; filled: boolean }[] = [];
  private accounts = new Map<string, Account>();

  constructor(private readonly pub: PublicClient, private readonly fromBlock: bigint, public price: number) {}

  private of(address: Address): Account {
    const key = address.toLowerCase();
    if (!this.accounts.has(key)) this.accounts.set(key, { usdt0: 0, shortEth: 0, quote: 0, counted: 0n, owed: 0n, txNonce: 0 });
    return this.accounts.get(key)!;
  }
  private check(): void {
    if (this.down) throw new NadoError('Nado answered 503: test stop', null);
  }
  private checkLocation(): void {
    this.check();
    if (this.blockedLocation) throw new NadoError('Access from your current location (US) is blocked. Please check your location and try again.', 1002);
  }

  /** Real USDT0 that left this wallet for Nado's contracts on the local chain. */
  private async deposited(address: Address): Promise<bigint> {
    const logs = await this.pub.getLogs({
      address: ADDR.USDT0, event: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
      args: { from: address }, fromBlock: this.fromBlock,
    });
    return logs.filter((l) => NADO_HOLDERS.includes(l.args.to!.toLowerCase())).reduce((sum, l) => sum + l.args.value!, 0n);
  }

  equity(address: Address): number {
    const a = this.of(address);
    return a.usdt0 + a.quote - a.shortEth * this.price;
  }
  /** Takes dollars out of an account, as losses that have been settled would. */
  lose(address: Address, usd: number): void {
    this.of(address).usdt0 -= usd;
  }
  /** A closed bet's result becomes USDT0 that can be taken out. */
  settle(address: Address): void {
    const a = this.of(address);
    if (a.shortEth !== 0) return;
    a.usdt0 += a.quote;
    a.quote = 0;
  }
  /** USDT0 (6 decimals) of real deposits this stand-in has counted for the address. */
  counted(address: Address): bigint {
    return this.of(address).counted;
  }
  owed(address: Address): bigint {
    return this.of(address).owed;
  }
  /** Marks what Nado owes as sent. The test moves the real USDT0 itself. */
  delivered(address: Address): bigint {
    const a = this.of(address);
    const sent = a.owed;
    a.owed = 0n;
    return sent;
  }

  async account(address: Address): Promise<NadoAccount> {
    this.check();
    const a = this.of(address);
    const onChain = await this.deposited(address);
    if (onChain > a.counted) {
      if (this.slowDeposits > 0) this.slowDeposits--;
      else {
        a.usdt0 += Number(onChain - a.counted) / 1e6;
        a.counted = onChain;
      }
    }
    // Nado closes a bet by force when what is left of the cushion is under 1% of it. What is left is lost with it.
    if (a.shortEth > 0 && this.equity(address) < 0.01 * a.shortEth * this.price) {
      this.liquidations++;
      a.usdt0 = Math.max(0, this.equity(address)) * 0.5;
      a.quote = 0;
      a.shortEth = 0;
    }
    return {
      exists: a.counted > 0n,
      usdt0: a.usdt0,
      shortEth: a.shortEth,
      equityUsd: this.equity(address),
      untilLiquidationUsd: this.equity(address) - 0.01 * Math.abs(a.shortEth) * this.price,
      price: this.price,
      minOrderUsd: this.minOrderUsd,
      sizeStep: this.sizeStep,
      priceStep: this.priceStep,
    };
  }

  async book(): Promise<{ bid: number; ask: number }> {
    this.check();
    return { bid: this.price - SPREAD, ask: this.price + SPREAD };
  }

  async order(wallet: FarmWalletClient, address: Address, eth: number, limit: number, reduceOnly: boolean, steps: NadoSteps): Promise<void> {
    this.checkLocation();
    if (steps.sizeStep !== this.sizeStep || steps.priceStep !== this.priceStep) throw new NadoError('Invalid order amount: must be divisible by the size_increment', 2001);
    const amount = toStepsX18(eth, this.sizeStep);
    if (amount === 0n) return;
    const order = { sender: subaccountOf(address), priceX18: BigInt(Math.round(limit * 100)) * 10n ** 16n, amount, expiration: BigInt(Math.floor(Date.now() / 1000) + 60), nonce: orderNonce(Date.now()), appendix: appendix(reduceOnly) };
    const typed = orderTypedData(NADO.ETH_PERP, order);
    const signature = await signTyped(wallet, typed);
    if (!(await verifyTypedData({ address, ...typed, signature }))) throw new NadoError("The provided signature does not match with the sender's or the linked signer's.", 2028);

    const a = this.of(address);
    const size = Number(amount) / 1e18; // > 0 buys
    if (Math.abs(size) * limit < this.minOrderUsd) throw new NadoError(`Invalid order size: abs(amount) * price must be >= min_size; min_size for product 4: ${this.minOrderUsd}`, 2094);
    if (reduceOnly && (size < 0 ? -size > -a.shortEth + 1e-9 : size > a.shortEth + 1e-9)) throw new NadoError('Reduce only order increases position.', 2064);
    const { bid, ask } = await this.book();
    const fillAt = this.fillNothing ? null : size < 0 ? (limit <= bid ? bid : null) : limit >= ask ? ask : null;
    this.orders.push({ address, eth: size, limit, reduceOnly, filled: fillAt !== null });
    if (fillAt === null) return;
    const before = { ...a };
    a.shortEth -= size;
    a.quote -= size * fillAt + Math.abs(size) * fillAt * TAKER_FEE;
    if (Math.abs(a.shortEth) < 1e-9) {
      a.shortEth = 0;
      // Nothing is open any more: the result becomes plain USDT0, at once or when the test says so.
      if (!this.settleLater) this.settle(address);
    }
    if (size < 0 && this.equity(address) < 0.02 * a.shortEth * this.price) {
      Object.assign(a, before);
      throw new NadoError('Insufficient account health. The execution of this order would lower your account health below the required threshold.', 2006);
    }
  }

  async withdrawable(address: Address): Promise<bigint> {
    this.check();
    const a = this.of(address);
    const free = this.equity(address) - 0.02 * Math.abs(a.shortEth) * this.price;
    return BigInt(Math.max(0, Math.floor(Math.min(free, a.usdt0) * 1e6)));
  }

  async txNonce(address: Address): Promise<number> {
    this.check();
    return this.of(address).txNonce;
  }

  async withdraw(wallet: FarmWalletClient, address: Address, usdt0: bigint, nonce: number): Promise<void> {
    this.checkLocation();
    if (this.loseWithdrawals > 0) {
      this.loseWithdrawals--;
      throw new NadoError('Nado answered 502: test stop', null);
    }
    // Signed like the real request, so a wallet that can't sign typed data fails here too.
    if (nonce !== this.of(address).txNonce) throw new NadoError('Invalid nonce.', 2005);
    if (this.refuseWithdrawals) throw new NadoError('Withdrawals are paused.', 2068);
    const typed = withdrawTypedData({ sender: subaccountOf(address), productId: NADO.QUOTE_PRODUCT, amount: usdt0, nonce: BigInt(nonce) });
    if (!(await verifyTypedData({ address, ...typed, signature: await signTyped(wallet, typed) }))) throw new NadoError("The provided signature does not match with the sender's or the linked signer's.", 2028);
    if (usdt0 + (this.feeOnTop ? 1_000_000n : 0n) > (await this.withdrawable(address))) throw new NadoError('Insufficient account health.', 2006);
    const a = this.of(address);
    a.txNonce++;
    a.usdt0 -= Number(usdt0) / 1e6;
    // Nado keeps 1 USDT0 of every withdrawal: out of the amount, or on top of it.
    if (this.feeOnTop) a.usdt0 -= 1;
    a.owed += this.feeOnTop ? usdt0 : usdt0 > 1_000_000n ? usdt0 - 1_000_000n : 0n;
  }
}
