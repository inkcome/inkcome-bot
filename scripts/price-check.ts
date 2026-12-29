// Compares the bot's ETH price (Tydro's on-chain oracle) with its underlying feed and an independent market price.
// Run: npx tsx scripts/price-check.ts
import 'dotenv/config';
import { parseAbi, formatUnits } from 'viem';
import { makePublicClient } from '../src/chain/client.js';
import { ADDR } from '../src/chain/addresses.js';
import { getUsdPrices } from '../src/chain/price.js';

const feedAbi = parseAbi([
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);
const oracleAbi = parseAbi(['function getSourceOfAsset(address asset) view returns (address)']);

async function main() {
  const pub = makePublicClient(process.env.INK_RPC_URL || undefined);
  const prices = await getUsdPrices(pub);
  console.log(`Bot price (Tydro oracle): ETH $${prices?.eth.toFixed(2)}`);

  const oracle = '0x4758213271BFdC72224A7a8742dC865fC97756e1';
  const source = await pub.readContract({ address: oracle, abi: oracleAbi, functionName: 'getSourceOfAsset', args: [ADDR.WETH] });
  try {
    const [desc, dec, round] = await Promise.all([
      pub.readContract({ address: source, abi: feedAbi, functionName: 'description' }),
      pub.readContract({ address: source, abi: feedAbi, functionName: 'decimals' }),
      pub.readContract({ address: source, abi: feedAbi, functionName: 'latestRoundData' }),
    ]);
    const ageMin = (Date.now() / 1000 - Number(round[3])) / 60;
    console.log(`Underlying feed ${source}: "${desc}" = $${Number(formatUnits(round[1], dec)).toFixed(2)}, updated ${ageMin.toFixed(1)} minutes ago`);
  } catch (e) {
    console.log(`Underlying feed ${source}: not a standard price feed (${(e as Error).message.split('\n')[0]})`);
  }

  try {
    const res = await fetch('https://api.coinbase.com/v2/prices/ETH-USD/spot');
    const body = (await res.json()) as { data?: { amount?: string } };
    const cb = Number(body.data?.amount);
    console.log(`Coinbase spot ETH-USD: $${cb.toFixed(2)}`);
    if (prices) console.log(`Difference: ${(((prices.eth - cb) / cb) * 100).toFixed(2)}%`);
  } catch (e) {
    console.log('Coinbase price unavailable:', (e as Error).message);
  }
}
main();
