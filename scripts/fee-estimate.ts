// Shows what the swap fee earns per swap compared with the cost of an ETH transfer on Ink right now.
// Run: npm run fee:estimate   (uses SWAP_FEE_PERCENT from .env, default 0.1)
import 'dotenv/config';
import { formatEther, formatUnits, parseEther } from 'viem';
import { estimateTotalFee } from 'viem/op-stack';
import { makePublicClient } from '../src/chain/client.js';
import { ADDR } from '../src/chain/addresses.js';
import { quoterV2Abi } from '../src/chain/abis.js';

async function main() {
  const pct = Number(process.env.SWAP_FEE_PERCENT ?? '0.1');
  const pub = makePublicClient(process.env.INK_RPC_URL || undefined);
  const transferFee = await estimateTotalFee(pub, {
    account: '0x1234567890123456789012345678901234567890',
    to: '0x000000000000000000000000000000000000dEaD',
    value: 1n,
    chain: pub.chain,
  });
  const { result } = await pub.simulateContract({
    address: ADDR.UNI_V3_QUOTER_V2,
    abi: quoterV2Abi,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn: ADDR.WETH, tokenOut: ADDR.USDC_E, amountIn: parseEther('1'), fee: 3000, sqrtPriceLimitX96: 0n }],
  });
  const usd = Number(formatUnits(result[0], 6));
  const transferEth = Number(formatEther(transferFee));
  console.log(`ETH price: ~$${usd.toFixed(0)}`);
  console.log(`One ETH transfer on Ink: ${transferEth.toFixed(9)} ETH ($${(transferEth * usd).toFixed(5)})\n`);
  console.log(`Swap fee ${pct}%:`);
  for (const swap of [0.002, 0.005, 0.01, 0.05]) {
    const fee = (swap * pct) / 100;
    console.log(`  ${swap} ETH swap ($${(swap * usd).toFixed(2)}) -> fee ${fee.toFixed(8)} ETH ($${(fee * usd).toFixed(5)}), ${(fee / transferEth).toFixed(1)}x the cost of sending it`);
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
