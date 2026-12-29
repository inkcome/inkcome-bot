// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

// Ink mainnet (chain 57073). Fixed in the code: nobody can change them later.

// Uniswap v4's PoolManager (github.com/Uniswap/contracts/blob/main/deployments/57073.md).
IPoolManager constant POOL_MANAGER = IPoolManager(0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32);
address constant WETH = 0x4200000000000000000000000000000000000006;
address constant USDT0 = 0x0200C29006150606B650577BBE7B6248F58470c1;
address constant AEGIS_HOOK = 0xe449E013004DB4a5681E9622ca10c5Ba0eA610cc;

// INKCOME's dip fund: the wallet that buys $INKCOME when its price dips and sells each purchase after a big rise.
// The hook's fees are paid to it.
address constant DIP_FUND = 0x296629Ef20ea73B925B088F72dc16CbCc48E93fC;

// The deep WETH/USDT0 pool that swaps are passed on to.
function aegisPool() pure returns (PoolKey memory) {
    return PoolKey(Currency.wrap(USDT0), Currency.wrap(WETH), 0x800000, 1, IHooks(AEGIS_HOOK));
}

// Our own pool: the same pair as the Aegis pool, with our hook. It never holds liquidity.
function hookPool(address hook) pure returns (PoolKey memory) {
    return PoolKey(Currency.wrap(USDT0), Currency.wrap(WETH), 0, 1, IHooks(hook));
}
