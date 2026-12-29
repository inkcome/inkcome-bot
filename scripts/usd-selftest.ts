// Checks USD prices from Tydro's oracle on live Ink, and how the wallet card shows them.
// Run: npx tsx scripts/usd-selftest.ts
import assert from 'node:assert/strict';
import { parseEther } from 'viem';
import { makePublicClient } from '../src/chain/client.js';
import { formatUsd, getUsdPrices } from '../src/chain/price.js';
import { cycleText, failedRoundText, renderWalletCard } from '../src/bot.js';
import { RoundFailedError } from '../src/farm/service.js';
import type { Portfolio } from '../src/farm/types.js';
import { assertValidTelegramHtml } from './lib/telegram-html.js';

async function main() {
  assert.equal(formatUsd(0), '$0');
  assert.equal(formatUsd(0.004), '<$0.01');
  assert.equal(formatUsd(7.5), '$7.50');
  assert.equal(formatUsd(1234.567), '$1,234.57');

  const prices = await getUsdPrices(makePublicClient(process.env.INK_RPC_URL || undefined));
  assert.ok(prices, 'oracle readable');
  assert.ok(prices.eth > 100 && prices.eth < 100_000, `ETH price looks sane: ${prices.eth}`);
  assert.ok(prices.stable > 0.95 && prices.stable < 1.05, `USDC price looks sane: ${prices.stable}`);
  console.log(`OK  Tydro oracle: ETH ${formatUsd(prices.eth)}, USDC ${formatUsd(prices.stable)}`);

  const p: Portfolio = {
    eth: parseEther('0.0015'), weth: 0n, usdc: 0n, usdcE: 1_500_000n, usdt0: 0n,
    tydroWeth: parseEther('0.003'), tydroUsdc: 20_000_000n,
  };
  const fixed = { eth: 1500, stable: 1 };
  const card = renderWalletCard({ address: '0x0000000000000000000000000000000000000001', active: true, dryRun: false, portfolio: p, prices: fixed, totals: { txCount: 3, gasWei: parseEther('0.000001') } });
  // 0.0045 ETH * 1500 = 6.75, + 1.5 USDC.e + 20 USDC on Tydro = 28.25
  assert.ok(card.includes('💰 Total: <b>$28.25</b>'), 'total');
  assert.ok(card.includes('ETH: <b>0.0015</b> ($2.25)'), 'ETH line');
  assert.ok(card.includes('🏦 On Tydro: <b>0.003</b> ETH ($4.50) + <b>20</b> USDC ($20.00)'), 'Tydro line');
  assert.ok(card.includes('ETH price: $1,500.00'), 'price line');
  assert.ok(card.includes('(&lt;$0.01)'), 'sub-cent amounts are HTML-escaped');
  assertValidTelegramHtml(card);
  const noPrice = renderWalletCard({ address: '0x0000000000000000000000000000000000000001', active: false, dryRun: true, portfolio: p, prices: null, totals: { txCount: 0, gasWei: 0n } });
  assert.ok(!noPrice.includes('$') && noPrice.includes('ETH: <b>0.0015</b>'), 'without prices: balances only, no USD');
  const round = cycleText(
    {
      results: [{ action: 'Uniswap: swap ETH -> USDC.e', hash: `0x${'ab'.repeat(32)}`, costWei: parseEther('0.0000003'), dryRun: false }],
      notes: ['GM already said in the last 24 hours.'],
      state: { lastSwapAt: null, lastTydroAt: null },
    },
    fixed,
  );
  assertValidTelegramHtml(round);
  const failed = failedRoundText(
    new RoundFailedError('Execution reverted with reason: STF.', {
      results: [{ action: 'Ink: daily GM', hash: `0x${'cd'.repeat(32)}`, costWei: parseEther('0.0000001'), dryRun: false }],
      notes: [],
      state: { lastSwapAt: null, lastTydroAt: null },
    }),
    fixed,
  );
  assertValidTelegramHtml(failed);
  assert.ok(failed.includes('Ink: daily GM') && failed.includes('STF'), 'failure message lists what went through and the error');
  console.log('OK  wallet card shows USD values and total; falls back to plain balances without prices');
  console.log('OK  wallet card and round messages are valid Telegram HTML (incl. "<$0.01")\n');
  console.log(card.replace(/<\/?[^>]+>/g, ''));
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
