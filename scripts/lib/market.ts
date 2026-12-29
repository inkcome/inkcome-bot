// A stand-in for the market on a local fork of Ink: a whale that trades on Aero's ETH/USDT0 pool and moves its price.
// It uses anvil-only methods, so it can't do anything on the real network.
import { concat, encodeFunctionData, maxUint256, numberToHex, parseAbi, parseEther, toHex, type Address, type PublicClient } from 'viem';
import { aeroPositionsAbi, aeroRouterAbi, dataProviderAbi, erc20Abi, poolAddressesProviderAbi, wethAbi } from '../../src/chain/abis.js';
import { ADDR, AERO_TICK_SPACING } from '../../src/chain/addresses.js';
import { rangeAround, readPool, usdPerEth } from '../../src/farm/lp.js';
import { forkTools } from './fork.js';

export const WHALE: Address = '0x00000000000000000000000000000000fa0ce701';

export function marketTools(pub: PublicClient) {
  const { anvil, sendAs, warp } = forkTools(pub);
  const price = async () => usdPerEth(await readPool({ pub }));
  const balance = (t: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [WHALE] });

  async function setUpWhale() {
    await anvil('anvil_setBalance', [WHALE, toHex(parseEther('200000'))]);
    await sendAs(WHALE, { to: ADDR.WETH, value: toHex(parseEther('100000')), data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) });
    // Tydro's USDT0 reserve, so it can also push the price up.
    const [reserve] = await pub.readContract({ address: ADDR.TYDRO_DATA_PROVIDER, abi: dataProviderAbi, functionName: 'getReserveTokensAddresses', args: [ADDR.USDT0] });
    await anvil('anvil_setBalance', [reserve, toHex(parseEther('1'))]);
    await sendAs(reserve, { to: ADDR.USDT0, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [WHALE, 2_000_000_000_000n] }) });
    for (const t of [ADDR.WETH, ADDR.USDT0]) {
      for (const spender of [ADDR.AERO_ROUTER, ADDR.AERO_POSITIONS]) await sendAs(WHALE, { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, maxUint256] }) });
    }
    // A deep market around today's price, so test users don't move it themselves.
    const range = rangeAround((await readPool({ pub })).tick, 50);
    await sendAs(WHALE, { to: ADDR.AERO_POSITIONS, data: encodeFunctionData({ abi: aeroPositionsAbi, functionName: 'mint', args: [{ token0: ADDR.USDT0, token1: ADDR.WETH, tickSpacing: AERO_TICK_SPACING, tickLower: range.lower, tickUpper: range.upper, amount0Desired: 300_000_000_000n, amount1Desired: parseEther('200'), amount0Min: 0n, amount1Min: 0n, recipient: WHALE, deadline: maxUint256, sqrtPriceX96: 0n }] }) });
  }

  /** Trades until ETH costs `target` dollars on Aero, then lets the high fee that follows a big move fade. */
  async function movePrice(target: number) {
    const up = target > (await price());
    const [tokenIn, tokenOut] = up ? [ADDR.USDT0, ADDR.WETH] : [ADDR.WETH, ADDR.USDT0];
    const amountIn = (await balance(tokenIn)) / 2n;
    const limit = BigInt(Math.floor(Math.sqrt(1e12 / target) * 2 ** 48)) << 48n;
    await sendAs(WHALE, { to: ADDR.AERO_ROUTER, gas: toHex(25_000_000), data: encodeFunctionData({ abi: aeroRouterAbi, functionName: 'exactInputSingle', args: [{ tokenIn, tokenOut, tickSpacing: AERO_TICK_SPACING, recipient: WHALE, deadline: maxUint256, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: limit }] }) });
    const now = await price();
    if (Math.abs(now / target - 1) > 0.001) throw new Error(`the price moved to ${now}, not to ${target}`);
    await warp(3600);
  }

  /** Makes Tydro's oracle report this ETH price, as it would after a real move. */
  async function setOraclePrice(usd: number) {
    const oracle = await pub.readContract({ address: ADDR.TYDRO_POOL_ADDRESSES_PROVIDER, abi: poolAddressesProviderAbi, functionName: 'getPriceOracle' });
    const source = await pub.readContract({ address: oracle, abi: parseAbi(['function getSourceOfAsset(address asset) view returns (address)']), functionName: 'getSourceOfAsset', args: [ADDR.WETH] });
    // The smallest contract that answers every call with this number (USD with 8 decimals).
    await anvil('anvil_setCode', [source, concat(['0x7f', numberToHex(Math.round(usd * 1e8), { size: 32 }), '0x5f5260205ff3'])]);
  }

  return { setUpWhale, movePrice, setOraclePrice, price };
}
