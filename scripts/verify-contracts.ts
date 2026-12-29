// Checks every contract address the bot uses against the live Ink chain, and shows swap liquidity.
// Run: npm run verify:contracts
import 'dotenv/config';
import { parseEther, formatUnits, type Address } from 'viem';
import { ADDR, AEGIS_POOL, AERO_TICK_SPACING, HOOK_MAX_SWAP_WEI, HOOK_POOL, INKCOME_HOOK, INKCOME_POOL, SWAP_FEE_TIERS } from '../src/chain/addresses.js';
import { aeroFactoryAbi, aeroPoolAbi, aeroPositionsAbi, aeroRouterAbi, inkcomeHookAbi, dailyGmAbi, dataProviderAbi, erc20Abi, merklDistributorAbi, permit2Abi, poolAbi, quoterV2Abi, swapRouter02Abi, universalRouterAbi, v4QuoterAbi, veloRouterAbi, wethGatewayAbi } from '../src/chain/abis.js';
import { makePublicClient } from '../src/chain/client.js';
import { appendix, HttpNado, NADO, offchainExchangeAbi, orderTypedData, subaccountOf } from '../src/nado/client.js';
import { encodeAbiParameters, formatEther, hashTypedData, keccak256, parseAbi, parseAbiParameters } from 'viem';

const client = makePublicClient(process.env.INK_RPC_URL || undefined);
let failed = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!ok) failed++;
};
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function main() {
  const chainId = await client.getChainId();
  check(chainId === 57073, `chain id ${chainId}`);

  for (const [name, addr] of Object.entries(ADDR)) {
    const code = await client.getCode({ address: addr });
    check(!!code && code !== '0x', `${name} ${addr} has code`);
  }

  const sym = (a: Address) => client.readContract({ address: a, abi: erc20Abi, functionName: 'symbol' });
  const dec = (a: Address) => client.readContract({ address: a, abi: erc20Abi, functionName: 'decimals' });
  check((await sym(ADDR.WETH)) === 'WETH', 'WETH symbol');
  for (const [asset, expected, name] of [[ADDR.WETH, ADDR.TYDRO_AWETH, 'WETH'], [ADDR.USDC, ADDR.TYDRO_AUSDC, 'USDC']] as const) {
    const [aToken] = await client.readContract({ address: ADDR.TYDRO_DATA_PROVIDER, abi: dataProviderAbi, functionName: 'getReserveTokensAddresses', args: [asset] });
    check(eq(aToken, expected), `Tydro a${name} address matches the data provider`);
  }
  check((await sym(ADDR.TYDRO_POINTS)) === 'TydroInkPoints' && (await dec(ADDR.TYDRO_POINTS)) === 18, 'Tydro Ink Points symbol/decimals');
  const root = await client.readContract({ address: ADDR.MERKL_DISTRIBUTOR, abi: merklDistributorAbi, functionName: 'getMerkleRoot' });
  check(/^0x[0-9a-f]{64}$/i.test(root) && BigInt(root) > 0n, 'Merkl Distributor has a live rewards root');
  check((await sym(ADDR.USDC)) === 'USDC' && (await dec(ADDR.USDC)) === 6, 'USDC symbol/decimals');
  check((await sym(ADDR.USDC_E)) === 'USDC.e' && (await dec(ADDR.USDC_E)) === 6, 'USDC.e symbol/decimals');
  check((await dec(ADDR.USDT0)) === 6, `USDT0 decimals (symbol ${await sym(ADDR.USDT0)})`);

  const pool = await client.readContract({ address: ADDR.TYDRO_POOL_ADDRESSES_PROVIDER, abi: parseAbi(['function getPool() view returns (address)']), functionName: 'getPool' });
  check(eq(pool, ADDR.TYDRO_POOL), `Tydro provider.getPool() = ${pool}`);
  const reserves = await client.readContract({ address: ADDR.TYDRO_POOL, abi: poolAbi, functionName: 'getReservesList' });
  check(reserves.some((r) => eq(r, ADDR.WETH)), `Tydro lists WETH as a reserve (${reserves.length} reserves)`);
  check(reserves.some((r) => eq(r, ADDR.USDC)), 'Tydro lists native USDC as a reserve');
  const gwWeth = await client.readContract({ address: ADDR.TYDRO_WETH_GATEWAY, abi: wethGatewayAbi, functionName: 'getWETHAddress' });
  check(eq(gwWeth, ADDR.WETH), 'Tydro WETHGateway wraps WETH');
  const [aWeth] = await client.readContract({ address: ADDR.TYDRO_DATA_PROVIDER, abi: dataProviderAbi, functionName: 'getReserveTokensAddresses', args: [ADDR.WETH] });
  check((await sym(aWeth)).length > 0, `Tydro aWETH token = ${aWeth} (${await sym(aWeth)})`);

  const [factory, weth9] = await Promise.all([
    client.readContract({ address: ADDR.UNI_V3_SWAP_ROUTER02, abi: swapRouter02Abi, functionName: 'factory' }),
    client.readContract({ address: ADDR.UNI_V3_SWAP_ROUTER02, abi: swapRouter02Abi, functionName: 'WETH9' }),
  ]);
  check(eq(factory, ADDR.UNI_V3_FACTORY), 'Uniswap SwapRouter02.factory()');
  check(eq(weth9, ADDR.WETH), 'Uniswap SwapRouter02.WETH9()');

  const [vFactory, vWeth] = await Promise.all([
    client.readContract({ address: ADDR.VELO_ROUTER, abi: veloRouterAbi, functionName: 'factory' }),
    client.readContract({ address: ADDR.VELO_ROUTER, abi: veloRouterAbi, functionName: 'weth' }),
  ]);
  check(eq(vFactory, ADDR.VELO_POOL_FACTORY), 'Velodrome router.factory()');
  check(eq(vWeth, ADDR.WETH), 'Velodrome router.weth()');

  const [aeroPool, token0, token1, spacing, routerFactory, routerWeth, nftFactory, nftWeth] = await Promise.all([
    client.readContract({ address: ADDR.AERO_FACTORY, abi: aeroFactoryAbi, functionName: 'getPool', args: [ADDR.WETH, ADDR.USDT0, AERO_TICK_SPACING] }),
    client.readContract({ address: ADDR.AERO_ETH_USDT0, abi: aeroPoolAbi, functionName: 'token0' }),
    client.readContract({ address: ADDR.AERO_ETH_USDT0, abi: aeroPoolAbi, functionName: 'token1' }),
    client.readContract({ address: ADDR.AERO_ETH_USDT0, abi: aeroPoolAbi, functionName: 'tickSpacing' }),
    client.readContract({ address: ADDR.AERO_ROUTER, abi: aeroRouterAbi, functionName: 'factory' }),
    client.readContract({ address: ADDR.AERO_ROUTER, abi: aeroRouterAbi, functionName: 'WETH9' }),
    client.readContract({ address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi, functionName: 'factory' }),
    client.readContract({ address: ADDR.AERO_POSITIONS, abi: aeroPositionsAbi, functionName: 'WETH9' }),
  ]);
  check(eq(aeroPool, ADDR.AERO_ETH_USDT0), "Aero factory's ETH/USDT0 pool");
  check(eq(token0, ADDR.USDT0) && eq(token1, ADDR.WETH) && spacing === AERO_TICK_SPACING, 'Aero pool tokens, order and tick spacing');
  check(eq(routerFactory, ADDR.AERO_FACTORY) && eq(routerWeth, ADDR.WETH), 'Aero router uses the same factory and WETH');
  check(eq(nftFactory, ADDR.AERO_FACTORY) && eq(nftWeth, ADDR.WETH), 'Aero position manager uses the same factory and WETH');

  const lastGm = await client.readContract({ address: ADDR.DAILY_GM, abi: dailyGmAbi, functionName: 'lastGM', args: ['0x1234567890123456789012345678901234567890'] });
  check(lastGm === 0n, 'DailyGM.lastGM() readable');

  // Uniswap v4, for INKCOME's hook and the dip tool.
  const [routerManager, quoterManager] = await Promise.all([
    client.readContract({ address: ADDR.UNIVERSAL_ROUTER, abi: universalRouterAbi, functionName: 'poolManager' }),
    client.readContract({ address: ADDR.UNI_V4_QUOTER, abi: v4QuoterAbi, functionName: 'poolManager' }),
  ]);
  check(eq(routerManager, ADDR.UNI_V4_POOL_MANAGER) && eq(quoterManager, ADDR.UNI_V4_POOL_MANAGER), "Uniswap's Universal Router and v4 quoter use the v4 PoolManager");
  const [permitted] = await client.readContract({ address: ADDR.PERMIT2, abi: permit2Abi, functionName: 'allowance', args: ['0x1234567890123456789012345678901234567890', ADDR.USDT0, ADDR.UNIVERSAL_ROUTER] });
  check(permitted === 0n, 'Permit2.allowance() readable');
  check((await sym(ADDR.INKCOME)) === 'INKCOME' && (await dec(ADDR.INKCOME)) === 18, 'INKCOME symbol/decimals');
  const v4Quote = async (poolKey: typeof AEGIS_POOL | typeof INKCOME_POOL | typeof HOOK_POOL, zeroForOne: boolean, amount: bigint) =>
    client.simulateContract({ address: ADDR.UNI_V4_QUOTER, abi: v4QuoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey, zeroForOne, exactAmount: amount, hookData: '0x' }] }).then((r) => r.result[0], () => 0n);
  // Other teams' pools can pause. The bot then swaps the usual way and the dip fund waits, so these two are notes, not failures.
  const note = (ok: boolean, msg: string) => console.log(`${ok ? 'OK  ' : 'NOTE'} ${msg}${ok ? '' : ': no price right now'}`);
  const aegisOut = await v4Quote(AEGIS_POOL, false, parseEther('0.01'));
  note(aegisOut > 0n, `the Aegis WETH/USDT0 pool swaps (0.01 WETH -> ${formatUnits(aegisOut, 6)} USDT0)`);
  const inkcomeOut = await v4Quote(INKCOME_POOL, true, parseEther('0.001'));
  note(inkcomeOut > 0n, `$INKCOME's hookit pool sells it (0.001 ETH -> ${Math.round(Number(formatEther(inkcomeOut))).toLocaleString('en-US')} INKCOME)`);

  // A network without INKCOME's hook is not a failure: the bot then swaps the usual way.
  const hookCode = await client.getCode({ address: INKCOME_HOOK.HOOK });
  if (!hookCode || hookCode === '0x') {
    console.log(`NOTE INKCOME's hook (${INKCOME_HOOK.HOOK}) is not on this network.`);
  } else {
    const hook = { address: INKCOME_HOOK.HOOK, abi: inkcomeHookAbi } as const;
    const [fund, poolId, limit, divisor] = await Promise.all([
      client.readContract({ ...hook, functionName: 'fund' }),
      client.readContract({ ...hook, functionName: 'poolId' }),
      client.readContract({ ...hook, functionName: 'MAX_WETH_PER_SWAP' }),
      client.readContract({ ...hook, functionName: 'FEE_DIVISOR' }),
    ]);
    const p = HOOK_POOL;
    const expectedId = keccak256(encodeAbiParameters(parseAbiParameters('address, address, uint24, int24, address'), [p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks]));
    check(eq(fund, INKCOME_HOOK.FUND), "INKCOME's hook pays its fee to the dip fund's wallet");
    check(poolId === expectedId, "INKCOME's hook serves the pool the bot swaps in");
    check(limit === HOOK_MAX_SWAP_WEI, "INKCOME's hook allows 0.1 WETH per swap");
    check(divisor === 500n, "INKCOME's hook takes 0.2%");
    const ours = await v4Quote(HOOK_POOL, false, parseEther('0.01'));
    note(ours > 0n, `the hook's pool swaps (0.01 WETH -> ${formatUnits(ours, 6)} USDT0)`);
  }

  // Nado, for "price protection". These are notes, not failures: the bot's other parts don't depend on Nado, and a
  // push must not be blocked because Nado's server is down for a moment. Read them: the admin can switch protection on.
  const nado = (ok: boolean, msg: string) => console.log(`${ok ? 'OK  ' : 'NOTE'} ${msg}${ok ? '' : ': NOT SO. Keep HEDGE_ENABLED off until this is understood'}`);
  try {
    const endpointCode = await client.getCode({ address: NADO.ENDPOINT });
    nado(!!endpointCode && endpointCode !== '0x', "Nado's Endpoint contract is on Ink");
    const order = { sender: subaccountOf(ADDR.WETH), priceX18: 1500n * 10n ** 18n, amount: -(10n ** 17n), expiration: 4294967295n, nonce: 1885675285571960832n, appendix: appendix(true) };
    const theirs = await client.readContract({ address: NADO.OFFCHAIN_EXCHANGE, abi: offchainExchangeAbi, functionName: 'getDigest', args: [NADO.ETH_PERP, order] });
    nado(theirs === hashTypedData(orderTypedData(NADO.ETH_PERP, order)), "the bot signs orders the way Nado's contract hashes them");
    const said = (await (await fetch(`${NADO.GATEWAY}/query?type=contracts`, { headers: { 'Accept-Encoding': 'gzip, br, deflate' }, signal: AbortSignal.timeout(15_000) })).json()) as { data: { chain_id: string; endpoint_addr: string } };
    nado(said.data.chain_id === String(NADO.CHAIN_ID) && eq(said.data.endpoint_addr, NADO.ENDPOINT), "Nado's server names the same Endpoint contract on Ink");
    const account = await new HttpNado().account(ADDR.WETH);
    nado(account.price > 0 && account.minOrderUsd > 0 && account.sizeStep > 0, `Nado's ETH market answers (ETH $${account.price.toFixed(2)}, smallest order $${account.minOrderUsd}, step ${account.sizeStep} ETH)`);
  } catch (err) {
    console.log(`NOTE Nado could not be checked: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }

  console.log('\nVelodrome quotes, WETH -> USDT0:');
  for (const amt of ['0.001', '0.002', '0.01']) {
    const out = await client.readContract({ address: ADDR.VELO_ROUTER, abi: veloRouterAbi, functionName: 'getAmountsOut', args: [parseEther(amt), [{ from: ADDR.WETH, to: ADDR.USDT0, stable: false }]] });
    console.log(`  ${amt} WETH -> ${formatUnits(out[1], 6)} USDT0`);
  }

  console.log('\nUniswap V3 quotes, WETH -> USDC.e:');
  for (const amt of ['0.001', '0.05']) {
    for (const fee of SWAP_FEE_TIERS) {
      try {
        const { result } = await client.simulateContract({
          address: ADDR.UNI_V3_QUOTER_V2, abi: quoterV2Abi, functionName: 'quoteExactInputSingle',
          args: [{ tokenIn: ADDR.WETH, tokenOut: ADDR.USDC_E, amountIn: parseEther(amt), fee, sqrtPriceLimitX96: 0n }],
        });
        console.log(`  ${amt} WETH @ ${fee / 10_000}% -> ${formatUnits(result[0], 6)} USDC.e`);
      } catch {
        console.log(`  ${amt} WETH @ ${fee / 10_000}% -> no route`);
      }
    }
  }

  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}
main();
