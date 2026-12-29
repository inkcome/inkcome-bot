// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {SafeCast} from "v4-core/src/libraries/SafeCast.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";
import {POOL_MANAGER, WETH, aegisPool, hookPool} from "./InkAddresses.sol";

/// @title INKCOME Hook
/// @notice A Uniswap v4 hook on Ink for one WETH/USDT0 pool. The pool is empty: every swap is passed on to the deep
///         Aegis WETH/USDT0 pool inside the same transaction, and 0.2% of it, always in WETH, is paid to INKCOME's
///         dip fund: a wallet that buys $INKCOME when its price dips and sells each purchase after a big rise.
/// @dev No owner, no settings, no upgrades: where the fee goes can never be changed. The hook never holds money:
///      the fee goes from the PoolManager straight to the fund as WETH, inside the swap.
///      Its only stored number is `totalFees`, which counts what was paid.
///      Not audited. One swap can move at most 0.1 WETH, to keep it for small trades. That is a limit per swap,
///      not per transaction: a contract can swap several times in a row. Each swap settles on its own.
///      The trader is protected by their own minimum output (routers enforce it) and their price limit, which is
///      passed on to the Aegis pool. A swap that can't be filled completely is refused.
contract InkcomeHook {
    using SafeCast for uint256;

    /// @notice The fee is 1/500 = 0.2% of the WETH side of each swap.
    uint256 public constant FEE_DIVISOR = 500;
    /// @notice The most WETH one swap can sell or buy.
    uint256 public constant MAX_WETH_PER_SWAP = 0.1 ether;

    /// @notice INKCOME's dip fund: the wallet every fee is paid to.
    address public immutable fund;
    /// @notice The only pool this hook serves. Anyone can create other pools with this hook; they can't swap.
    PoolId public immutable poolId;

    /// @notice WETH paid to the fund so far.
    uint256 public totalFees;

    event FeePaid(uint256 weth);

    error NotPoolManager();
    error WrongPool();
    error ExactInputOnly();
    error SwapTooLarge();
    error NotFilled();
    error DepositsNotAccepted();

    constructor(address _fund) {
        fund = _fund;
        poolId = hookPool(address(this)).toId();

        // A hook's address carries its permissions: refuse to exist at an address with any others.
        Hooks.Permissions memory only;
        only.beforeSwap = true;
        only.beforeSwapReturnDelta = true;
        only.beforeAddLiquidity = true;
        Hooks.validateHookPermissions(IHooks(address(this)), only);
    }

    /// @notice Called by the PoolManager before each swap in a pool with this hook. Does the whole swap itself.
    function beforeSwap(address, PoolKey calldata key, IPoolManager.SwapParams calldata params, bytes calldata)
        external
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        if (PoolId.unwrap(key.toId()) != PoolId.unwrap(poolId)) revert WrongPool();
        if (params.amountSpecified >= 0) revert ExactInputOnly();
        uint256 amountIn = uint256(-params.amountSpecified);

        uint256 fee;
        uint256 amountOut;
        if (params.zeroForOne) {
            // USDT0 in, WETH out: the fee comes out of the WETH bought.
            uint256 weth = _swapOnAegis(true, amountIn, params.sqrtPriceLimitX96);
            if (weth > MAX_WETH_PER_SWAP) revert SwapTooLarge();
            fee = weth / FEE_DIVISOR;
            amountOut = weth - fee;
        } else {
            // WETH in, USDT0 out: the fee comes out of the WETH sold.
            if (amountIn > MAX_WETH_PER_SWAP) revert SwapTooLarge();
            fee = amountIn / FEE_DIVISOR;
            amountOut = _swapOnAegis(false, amountIn - fee, params.sqrtPriceLimitX96);
        }
        if (fee != 0) {
            totalFees += fee;
            // The PoolManager sends the WETH itself. WETH never calls the receiver, so the fund can't stop a swap.
            POOL_MANAGER.take(Currency.wrap(WETH), fund, fee);
            emit FeePaid(fee);
        }

        // "This hook took all of the input and owes the output": the PoolManager then charges the trader the input
        // and pays them the output, and the empty pool itself swaps nothing.
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(amountIn.toInt128(), -amountOut.toInt128()), 0);
    }

    /// @notice Deposits are refused: this pool never swaps against its own liquidity, so they would earn nothing.
    function beforeAddLiquidity(address, PoolKey calldata, IPoolManager.ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert DepositsNotAccepted();
    }

    /// @dev Swaps exactly `amountIn` on the Aegis pool, or reverts.
    function _swapOnAegis(bool zeroForOne, uint256 amountIn, uint160 priceLimit) private returns (uint256 amountOut) {
        BalanceDelta delta = POOL_MANAGER.swap(
            aegisPool(), IPoolManager.SwapParams(zeroForOne, -amountIn.toInt256(), priceLimit), ""
        );
        (int128 paid, int128 received) =
            zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        if (paid > 0 || received < 0 || uint256(-int256(paid)) != amountIn) revert NotFilled();
        amountOut = uint256(int256(received));
    }
}
