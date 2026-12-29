import { createPublicClient, http, type Chain, type PublicClient } from 'viem';
import { ink } from 'viem/chains';

export function makePublicClient(rpcUrl?: string, chain: Chain = ink): PublicClient {
  return createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 3 }) }) as PublicClient;
}
