import { formatEther } from 'viem';
import { formatUsd, type UsdPrices } from './chain/price.js';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const code = (s: string) => `<code>${esc(s)}</code>`;
/** A USD amount for HTML messages: "<$0.01" must be escaped or Telegram rejects the message. */
export const usdHtml = (v: number) => esc(formatUsd(v));
export const eth = (wei: bigint) => {
  const [i, d = ''] = formatEther(wei).split('.');
  const t = d.slice(0, 6).replace(/0+$/, '');
  return t ? `${i}.${t}` : i;
};
export const weiToUsd = (wei: bigint, prices: Pick<UsdPrices, 'eth'>) => Number(formatEther(wei)) * prices.eth;
