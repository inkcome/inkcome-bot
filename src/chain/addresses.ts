import type { Address } from 'viem';

// Ink mainnet (chain id 57073). Every address here is checked on-chain by `npm run verify:contracts`.
// Sources:
//  - WETH: OP Stack predeploy.
//  - USDC: Circle's native USDC list (developers.circle.com/stablecoins/usdc-contract-addresses).
//  - USDC.e: bridged USDC; the token in Uniswap's deepest WETH/stable pool on Ink (checked Dec 2026).
//  - Tydro (core pool): docs.tydro.com > Developers > Smart contracts > Contract addresses.
//  - Uniswap V3: github.com/Uniswap/contracts/blob/main/deployments/57073.md
//  - Velodrome: github.com/velodrome-finance/superchain-contracts/blob/main/deployment-addresses/ink.json
//    (shallow liquidity on Ink: only used for small swaps, see VELO_MAX_SWAP_WEI).
//  - DailyGM: github.com/quostr/inkonchain-mcp src/config.ts (Ink Foundation-maintained toolkit for gm.ink).
//  - USDT0: token in Velodrome's deepest WETH/stable pool on Ink.
//  - Tydro aTokens: read from Tydro's data provider (verify:contracts compares them).
//  - Merkl Distributor: pays Tydro's USDC rewards and Ink Points; same address on every chain (docs.merkl.xyz).
//  - Aero (Slipstream V3): github.com/dromos-labs/metadex-slipstream-public deployment-addresses/cl-ink.json;
//    the pool is its factory's WETH/USDT0 pool (verify:contracts compares it).
//  - Tydro Ink Points: the points token in Merkl's Tydro campaigns on Ink (checked Dec 2026).
//  - Uniswap v4 and the Universal Router: github.com/Uniswap/contracts/blob/main/deployments/57073.md.
//    Permit2 has the same address on every chain.
//  - Aegis hook: the hook of Uniswap v4's deep WETH/USDT0 pool on Ink, which INKCOME's hook passes swaps on to.
//  - INKCOME: the project's own coin, launched on hookit; hookit's hook runs its only pool.
export const ADDR = {
  WETH: '0x4200000000000000000000000000000000000006',
  USDC: '0x2D270e6886d130D724215A266106e6832161EAEd',
  USDC_E: '0xF1815bd50389c46847f0Bda824eC8da914045D14',
  USDT0: '0x0200C29006150606B650577BBE7B6248F58470c1',

  TYDRO_POOL: '0x2816cf15F6d2A220E789aA011D5EE4eB6c47FEbA',
  TYDRO_POOL_ADDRESSES_PROVIDER: '0x4172E6aAEC070ACB31aaCE343A58c93E4C70f44D',
  TYDRO_WETH_GATEWAY: '0xDe090EfCD6ef4b86792e2D84E55a5fa8d49D25D2',
  TYDRO_DATA_PROVIDER: '0x96086C25d13943C80Ff9a19791a40Df6aFC08328',

  TYDRO_AWETH: '0x2B35eF056728BaFFaC103e3b81cB029788006EF9',
  TYDRO_AUSDC: '0x70A38B0c90441e991346B7A0Cd98C8528dD1c234',
  TYDRO_POINTS: '0x40aBd730Cc9dA34a8EE9823fEaBDBa35E50c4ac7',
  MERKL_DISTRIBUTOR: '0x3Ef3D8bA38EBe18DB133cEc108f4D14CE00Dd9Ae',

  UNI_V3_FACTORY: '0x640887A9ba3A9C53Ed27D0F7e8246A4F933f3424',
  UNI_V3_SWAP_ROUTER02: '0x177778F19E89dD1012BdBe603F144088A95C4B53',
  UNI_V3_QUOTER_V2: '0x96b572D2d880cf2Fa2563651BD23ADE6f5516652',

  VELO_ROUTER: '0x3a63171DD9BebF4D07BC782FECC7eb0b890C2A45',
  VELO_POOL_FACTORY: '0x31832f2a97Fd20664D76Cc421207669b55CE4BC0',

  AERO_FACTORY: '0x7660BF2aDefC687C22906112ca323d60A00358cF',
  AERO_POSITIONS: '0x4857DB576eE0e45F10525eC59527BfD10beeC60b',
  AERO_ROUTER: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418',
  /** token0 USDT0, token1 WETH. */
  AERO_ETH_USDT0: '0x63469B9532E95C3a269D3070A31cf9f5c23204e7',

  DAILY_GM: '0x9F500d075118272B3564ac6Ef2c70a9067Fd2d3F',

  UNI_V4_POOL_MANAGER: '0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32',
  UNI_V4_QUOTER: '0x8928074CA1b241D8Ec02815881c1Af11E8bC5219',
  UNIVERSAL_ROUTER: '0x315e413A11AB0df498eF83873012430ca36638Ae',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  AEGIS_HOOK: '0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc',
  INKCOME: '0x1cAE066C0da5CB20f6EFE62fD6B36991d5985858',
  HOOKIT_HOOK: '0xE6486Ee5C2004D070443b29B5Cf4672133523FFf',
} as const satisfies Record<string, Address>;

/**
 * INKCOME's own hook (hook/src). It is kept apart from ADDR, because the bot also works without it. The address follows from the contract's code alone:
 * change one character in hook/src and it changes. scripts/hook-fork-test.ts fails if it doesn't match.
 * FUND is where the hook pays its fee: the wallet of INKCOME's dip fund, written into the contract for good.
 */
export const INKCOME_HOOK = {
  HOOK: '0x851637119b9511f36a3499506b2bfC21CaAe8888',
  FUND: '0x296629Ef20ea73B925B088F72dc16CbCc48E93fC',
} as const satisfies Record<string, Address>;

/** The hook's own pool: the same pair as the Aegis pool, no pool fee, and empty. */
export const HOOK_POOL = { currency0: ADDR.USDT0, currency1: ADDR.WETH, fee: 0, tickSpacing: 1, hooks: INKCOME_HOOK.HOOK } as const;
/** The deep pool behind it. Its fee is set by its hook (0x800000 marks that). */
export const AEGIS_POOL = { currency0: ADDR.USDT0, currency1: ADDR.WETH, fee: 0x800000, tickSpacing: 1, hooks: ADDR.AEGIS_HOOK } as const;
/** $INKCOME's only pool, on hookit: ETH (the zero address) against $INKCOME. */
export const INKCOME_POOL = { currency0: '0x0000000000000000000000000000000000000000', currency1: ADDR.INKCOME, fee: 0, tickSpacing: 60, hooks: ADDR.HOOKIT_HOOK } as const;

/** The most WETH INKCOME's hook lets one swap sell or buy (fixed in the contract, because it isn't audited). */
export const HOOK_MAX_SWAP_WEI = 100_000_000_000_000_000n; // 0.1 ETH

// Uniswap V3 fee tiers the bot quotes, best output wins. 3000 (0.3%) is the deepest WETH/USDC.e pool.
export const SWAP_FEE_TIERS = [500, 3000, 10000] as const;

// Velodrome's WETH/USDT0 pool on Ink is shallow: 0.001 ETH swaps at Uniswap's price, 0.01 ETH loses ~4% (Dec 2026).
export const VELO_MAX_SWAP_WEI = 2_000_000_000_000_000n; // 0.002 ETH

/** Price steps of Aero's ETH/USDT0 pool: range ends must be multiples of this. */
export const AERO_TICK_SPACING = 100;

export const EXPLORER = 'https://explorer.inkonchain.com';
export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (addr: string) => `${EXPLORER}/address/${addr}`;
