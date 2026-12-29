// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// The real INKCOME hook against the real contracts, on a local copy of Ink.
// It has no keys and can't send anything to the real network.
//   ./setup.sh
//   INK_BLOCK=$(($(cast block-number -r https://rpc-gel.inkonchain.com) - 20)) forge test --isolate
// --isolate runs every call as its own transaction, as on the real chain.

import {Test, console} from "forge-std/Test.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {InkcomeHook} from "../src/InkcomeHook.sol";
import {POOL_MANAGER, WETH, USDT0, AEGIS_HOOK, DIP_FUND, aegisPool, hookPool} from "../src/InkAddresses.sol";
import {Ink} from "../script/Ink.sol";

interface IToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @dev Swaps in our pool several times inside one opening of the PoolManager, as a contract could, and pays at the
///      end. Stands in for anyone who is not a plain wallet behind a router.
contract SwapsInARow is IUnlockCallback {
    function run(PoolKey calldata key, uint256 times, uint256 each) external {
        POOL_MANAGER.unlock(abi.encode(key, times, each));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, uint256 times, uint256 each) = abi.decode(data, (PoolKey, uint256, uint256));
        uint256 usdt;
        for (uint256 i; i < times; i++) {
            BalanceDelta d = POOL_MANAGER.swap(key, IPoolManager.SwapParams(false, -int256(each), TickMath.MAX_SQRT_PRICE - 1), "");
            usdt += uint256(int256(d.amount0()));
        }
        POOL_MANAGER.sync(Currency.wrap(WETH));
        IToken(WETH).transfer(address(POOL_MANAGER), times * each);
        POOL_MANAGER.settle();
        POOL_MANAGER.take(Currency.wrap(USDT0), address(this), usdt);
        return "";
    }
}

/// @dev Pays WETH into the PoolManager before the swap and settles after it: sync, transfer, swap, settle.
contract PaysFirst is IUnlockCallback {
    function run(PoolKey calldata key, uint256 amount) external {
        POOL_MANAGER.unlock(abi.encode(key, amount));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, uint256 amount) = abi.decode(data, (PoolKey, uint256));
        POOL_MANAGER.sync(Currency.wrap(WETH));
        IToken(WETH).transfer(address(POOL_MANAGER), amount);
        BalanceDelta d = POOL_MANAGER.swap(key, IPoolManager.SwapParams(false, -int256(amount), TickMath.MAX_SQRT_PRICE - 1), "");
        POOL_MANAGER.settle();
        POOL_MANAGER.take(Currency.wrap(USDT0), address(this), uint256(int256(d.amount0())));
        return "";
    }
}

contract HookTest is Test {
    using StateLibrary for IPoolManager;

    IUniversalRouter constant UR = IUniversalRouter(0x315e413A11AB0df498eF83873012430ca36638Ae);
    IPermit2 constant PERMIT2 = IPermit2(0x000000000022D473030F116dDEE9F6B43aC78BA3);
    uint256 constant MAX_SWAP = 0.1 ether;
    PoolSwapTest.TestSettings PLAIN = PoolSwapTest.TestSettings(false, false);

    InkcomeHook hook;
    /// What the fund's wallet held before the test: on a copy of Ink it holds whatever the real one does.
    uint256 fundWethBefore;
    uint256 fundEthBefore;
    uint256 feesBefore;
    PoolKey ours;
    PoolSwapTest router;
    PoolModifyLiquidityTest lp;
    address trader = makeAddr("inkcome trader");
    address attacker = makeAddr("inkcome attacker");

    function setUp() public {
        string memory rpc = vm.envOr("INK_RPC", string("https://rpc-gel.inkonchain.com"));
        uint256 pinned = vm.envOr("INK_BLOCK", uint256(0));
        if (pinned == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, pinned);

        hook = Ink.deploy();
        ours = hookPool(address(hook));
        fundWethBefore = IToken(WETH).balanceOf(DIP_FUND);
        fundEthBefore = DIP_FUND.balance;
        feesBefore = hook.totalFees();
        router = new PoolSwapTest(POOL_MANAGER);
        lp = new PoolModifyLiquidityTest(POOL_MANAGER);

        vm.deal(trader, 10 ether);
        deal(USDT0, trader, 10_000e6);
        vm.startPrank(trader);
        IToken(WETH).deposit{value: 5 ether}();
        IToken(WETH).approve(address(router), type(uint256).max);
        IToken(USDT0).approve(address(router), type(uint256).max);
        IToken(WETH).approve(address(lp), type(uint256).max);
        IToken(USDT0).approve(address(lp), type(uint256).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ deployment

    function test_deployment() public {
        assertEq(uint160(address(hook)) & 0x3FFF, 0x888, "the address carries exactly our three permissions");
        assertEq(hook.fund(), DIP_FUND, "the fees go to the dip fund");
        assertEq(hook.fund(), 0x296629Ef20ea73B925B088F72dc16CbCc48E93fC, "which is the wallet on the fund's screen in the bot");
        assertEq(PoolId.unwrap(hook.poolId()), PoolId.unwrap(ours.toId()));
        (uint160 price,,,) = POOL_MANAGER.getSlot0(ours.toId());
        assertGt(price, 0, "our pool is open");
        assertEq(POOL_MANAGER.getLiquidity(ours.toId()), 0, "and empty");
        InkcomeHook again = Ink.deploy();
        assertEq(address(again), address(hook), "deploying twice changes nothing");
    }

    // ------------------------------------------------------------ swaps

    function testFuzz_sellWeth(uint256 amount) public {
        amount = bound(amount, 1e12, MAX_SWAP);
        uint256 fee = amount / 500;
        uint256 clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), false, amount - fee);
        vm.revertToState(clean);

        uint256 wethBefore = IToken(WETH).balanceOf(trader);
        uint256 out = _swap(ours, false, amount);
        assertEq(out, direct, "USDT0 received: what the Aegis pool gives for 99.8% of the WETH");
        assertEq(wethBefore - IToken(WETH).balanceOf(trader), amount, "WETH paid: exactly the amount");
        assertEq(_fees(), fee, "the fund received exactly 0.2%, as WETH");
        _hookHoldsNothing();
    }

    function testFuzz_buyWeth(uint256 usdt) public {
        usdt = bound(usdt, 1_000, 400e6);
        uint256 clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), true, usdt);
        vm.revertToState(clean);

        if (direct > MAX_SWAP) {
            _expectHookRevert(InkcomeHook.SwapTooLarge.selector);
            _send(ours, true, usdt);
            return;
        }
        uint256 usdtBefore = IToken(USDT0).balanceOf(trader);
        uint256 out = _swap(ours, true, usdt);
        assertEq(out, direct - direct / 500, "WETH received: what the Aegis pool gives, minus 0.2%");
        assertEq(usdtBefore - IToken(USDT0).balanceOf(trader), usdt, "USDT0 paid: exactly the amount");
        assertEq(_fees(), direct / 500, "the fund received exactly 0.2%, as WETH");
        _hookHoldsNothing();
    }

    function test_thereAndBackLosesMoney() public {
        uint256 before = IToken(WETH).balanceOf(trader);
        uint256 usdt = _swap(ours, false, MAX_SWAP);
        uint256 back = _swap(ours, true, usdt);
        assertLt(back, MAX_SWAP, "no free money from swapping back and forth");
        assertEq(IToken(WETH).balanceOf(trader), before - MAX_SWAP + back);
        console.log("0.1 WETH there and back: lost, millionths", (MAX_SWAP - back) * 1e6 / MAX_SWAP);
    }

    function test_limitPerSwap() public {
        _swap(ours, false, MAX_SWAP); // exactly the limit is fine
        _expectHookRevert(InkcomeHook.SwapTooLarge.selector);
        _send(ours, false, MAX_SWAP + 1);
    }

    function test_limitPerSwap_buying() public {
        // Many times more USDT0 than 0.1 WETH costs at any price.
        _expectHookRevert(InkcomeHook.SwapTooLarge.selector);
        _send(ours, true, 5_000e6);
    }

    function test_exactOutputRefused() public {
        for (uint256 i; i < 2; i++) {
            bool zeroForOne = i == 0;
            _expectHookRevert(InkcomeHook.ExactInputOnly.selector);
            vm.prank(trader);
            router.swap(ours, IPoolManager.SwapParams(zeroForOne, 1e6, _noLimit(zeroForOne)), PLAIN, "");
        }
    }

    function test_onlyThePoolManagerCanCallTheHook() public {
        IPoolManager.SwapParams memory p = IPoolManager.SwapParams(false, -1e15, _noLimit(false));
        vm.expectRevert(InkcomeHook.NotPoolManager.selector);
        hook.beforeSwap(trader, ours, p, "");
        vm.prank(DIP_FUND);
        vm.expectRevert(InkcomeHook.NotPoolManager.selector);
        hook.beforeSwap(trader, ours, p, "");
    }

    function test_otherPoolsWithOurHookCantSwap() public {
        (uint160 price,,,) = POOL_MANAGER.getSlot0(aegisPool().toId());
        // The same pair with another fee, and another pair altogether.
        PoolKey[2] memory fakes = [
            PoolKey(Currency.wrap(USDT0), Currency.wrap(WETH), 3000, 60, IHooks(address(hook))),
            PoolKey(Currency.wrap(address(0)), Currency.wrap(WETH), 0, 1, IHooks(address(hook)))
        ];
        for (uint256 i; i < 2; i++) {
            POOL_MANAGER.initialize(fakes[i], price);
            _expectHookRevert(InkcomeHook.WrongPool.selector);
            vm.prank(trader);
            router.swap{value: i == 1 ? 1e15 : 0}(fakes[i], IPoolManager.SwapParams(i == 1, -1e15, _noLimit(i == 1)), PLAIN, "");
        }
        assertEq(_fees(), 0);
    }

    function test_depositsRefused() public {
        (, int24 tick,,) = POOL_MANAGER.getSlot0(ours.toId());
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                IHooks.beforeAddLiquidity.selector,
                abi.encodeWithSelector(InkcomeHook.DepositsNotAccepted.selector),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
        vm.prank(trader);
        lp.modifyLiquidity(ours, IPoolManager.ModifyLiquidityParams(tick - 100, tick + 100, 1e12, 0), "");
    }

    function test_priceLimitIsPassedOn() public {
        (uint160 price,,,) = POOL_MANAGER.getSlot0(aegisPool().toId());
        // Selling WETH pushes this pool's price number up. A limit a millionth away can't fill 0.1 WETH.
        _expectHookRevert(InkcomeHook.NotFilled.selector);
        vm.prank(trader);
        router.swap(ours, IPoolManager.SwapParams(false, -int256(MAX_SWAP), price + price / 1e6), PLAIN, "");
        // The other way round.
        _expectHookRevert(InkcomeHook.NotFilled.selector);
        vm.prank(trader);
        router.swap(ours, IPoolManager.SwapParams(true, -150e6, price - price / 1e6), PLAIN, "");
        // A limit 1% away is no obstacle.
        vm.prank(trader);
        router.swap(ours, IPoolManager.SwapParams(false, -int256(MAX_SWAP), price + price / 100), PLAIN, "");
        assertEq(_fees(), MAX_SWAP / 500);
    }

    function test_aegisBroken_swapRevertsAndTraderKeepsEverything() public {
        uint256 weth = IToken(WETH).balanceOf(trader);
        uint256 usdt = IToken(USDT0).balanceOf(trader);
        vm.mockCallRevert(AEGIS_HOOK, abi.encodeWithSelector(IHooks.beforeSwap.selector), "broken");
        for (uint256 i; i < 2; i++) {
            vm.expectRevert();
            vm.prank(trader);
            router.swap(ours, IPoolManager.SwapParams(i == 0, -1e6, _noLimit(i == 0)), PLAIN, "");
        }
        vm.clearMockedCalls();
        vm.mockCallRevert(AEGIS_HOOK, abi.encodeWithSelector(IHooks.afterSwap.selector), "broken");
        vm.expectRevert();
        vm.prank(trader);
        router.swap(ours, IPoolManager.SwapParams(false, -1e15, _noLimit(false)), PLAIN, "");
        assertEq(IToken(WETH).balanceOf(trader), weth);
        assertEq(IToken(USDT0).balanceOf(trader), usdt);
        assertEq(_fees(), 0);
    }

    /// The fund's wallet can't stop a swap, whatever sits at its address: WETH never calls the receiver.
    function test_swapsWorkWhateverTheFundsWalletIs() public {
        // What the Aegis pool itself gives for the same two swaps. Its fee is its own and changes from block to
        // block (0.6% there and back at one block on 2026-12-26, 1.2% two hours later), so nothing here assumes it.
        uint256 amount = 0.01 ether;
        uint256 clean = vm.snapshotState();
        uint256 usdtDirect = _swap(aegisPool(), false, amount - amount / 500);
        uint256 wethDirect = _swap(aegisPool(), true, usdtDirect);
        vm.revertToState(clean);

        bytes memory alwaysReverts = hex"fd";
        vm.etch(DIP_FUND, alwaysReverts);
        uint256 usdt = _swap(ours, false, amount);
        uint256 weth = _swap(ours, true, usdt);
        assertEq(usdt, usdtDirect, "there: what the Aegis pool gives for 99.8% of the WETH");
        assertEq(weth, wethDirect - wethDirect / 500, "and back: what it gives, minus 0.2%");
        assertEq(_fees(), amount / 500 + wethDirect / 500, "and both fees still arrive");
        _hookHoldsNothing();
    }

    // ------------------------------------------------------------ the fee

    function test_feeIsCountedAndAnnounced() public {
        vm.expectEmit(address(hook));
        emit InkcomeHook.FeePaid(MAX_SWAP / 500);
        uint256 usdt = _swap(ours, false, MAX_SWAP);
        assertEq(hook.totalFees() - feesBefore, MAX_SWAP / 500);

        uint256 clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), true, usdt);
        vm.revertToState(clean);
        vm.expectEmit(address(hook));
        emit InkcomeHook.FeePaid(direct / 500);
        _swap(ours, true, usdt);
        assertEq(hook.totalFees() - feesBefore, MAX_SWAP / 500 + direct / 500, "the counter adds up both directions");
        assertEq(_fees(), hook.totalFees() - feesBefore, "and is exactly what the fund received");
        assertEq(DIP_FUND.balance, fundEthBefore, "as WETH: the fund's plain ETH is untouched");
    }

    /// The fund's wallet turns the WETH into plain ETH by itself, as the bot does for it.
    function test_theFundCanUnwrapItsFees() public {
        _swap(ours, false, MAX_SWAP);
        uint256 fees = _fees();
        vm.deal(DIP_FUND, fundEthBefore + 1 ether); // gas
        uint256 eth = DIP_FUND.balance;
        vm.prank(DIP_FUND);
        IToken(WETH).withdraw(fees);
        assertEq(DIP_FUND.balance - eth, fees);
        assertEq(_fees(), 0);
    }

    /// A swap too small for a fee (under 500 wei of WETH) still goes through, and pays none.
    function test_dustSwapPaysNoFee() public {
        uint256 clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), false, 499);
        vm.revertToState(clean);
        uint256 out = _swap(ours, false, 499);
        assertEq(out, direct);
        assertEq(_fees(), 0);
        assertEq(hook.totalFees(), feesBefore);
        _hookHoldsNothing();
    }

    function testFuzz_manySwapsAddUp(uint256 seed) public {
        uint256 expected;
        for (uint256 i; i < 6; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            if (seed % 2 == 0) {
                uint256 amount = bound(seed >> 8, 1e12, MAX_SWAP);
                _swap(ours, false, amount);
                expected += amount / 500;
            } else {
                uint256 usdt = bound(seed >> 8, 1_000, 100e6);
                uint256 clean = vm.snapshotState();
                uint256 direct = _swap(aegisPool(), true, usdt);
                vm.revertToState(clean);
                _swap(ours, true, usdt);
                expected += direct / 500;
            }
        }
        assertEq(_fees(), expected, "every fee arrived at the fund");
        assertEq(hook.totalFees() - feesBefore, expected, "and the counter agrees");
        _hookHoldsNothing();
    }

    /// A contract can swap several times inside one opening of the PoolManager. Each swap pays its own fee, and the
    /// limit is per swap.
    function test_severalSwapsInOneTransaction() public {
        SwapsInARow many = new SwapsInARow();
        vm.prank(trader);
        IToken(WETH).transfer(address(many), 3 * MAX_SWAP);
        many.run(ours, 3, MAX_SWAP);
        assertEq(_fees(), 3 * (MAX_SWAP / 500));
        assertEq(IToken(WETH).balanceOf(address(many)), 0);
        assertGt(IToken(USDT0).balanceOf(address(many)), 0);
        _hookHoldsNothing();

        vm.prank(trader);
        IToken(WETH).transfer(address(many), MAX_SWAP + 1);
        vm.expectRevert();
        many.run(ours, 1, MAX_SWAP + 1);
    }

    function test_universalRouter_bothWays_andMinimumOutput() public {
        uint256 amount = 0.05 ether;
        uint256 clean = vm.snapshotState();
        uint256 expected = _swap(aegisPool(), false, amount - amount / 500);
        vm.revertToState(clean);

        vm.startPrank(trader);
        vm.expectRevert();
        _urSellEth(amount, expected + 1);
        uint256 usdt = IToken(USDT0).balanceOf(trader);
        _urSellEth(amount, expected);
        uint256 gasSell = vm.lastCallGas().gasTotalUsed;
        assertEq(IToken(USDT0).balanceOf(trader) - usdt, expected);

        IToken(USDT0).approve(address(PERMIT2), expected);
        PERMIT2.approve(USDT0, address(UR), uint160(expected), uint48(block.timestamp + 600));
        vm.stopPrank();
        // What the Aegis pool itself gives for the way back, from this very state. Its fee is its own and changes
        // from block to block, so nothing here assumes how much a swap there and back loses.
        clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), true, expected);
        vm.revertToState(clean);

        vm.startPrank(trader);
        uint256 eth = trader.balance;
        _urBuyEth(expected, 0);
        uint256 gasBuy = vm.lastCallGas().gasTotalUsed;
        vm.stopPrank();
        assertEq(trader.balance - eth, direct - direct / 500, "plain ETH received: what the Aegis pool gives, minus 0.2%");
        _hookHoldsNothing();
        console.log("gas: sell ETH, buy ETH", gasSell, gasBuy);
    }

    // ------------------------------------------------------------ known limits, and others getting there first

    /// A known limit of paying the fee as real WETH: a contract that pays WETH in before the swap and settles after
    /// it is refused, because the fee leaves the PoolManager in between. It loses nothing. Routers that pay in one
    /// step (Uniswap's Universal Router, the bot) are not affected: test_universalRouter_bothWays_andMinimumOutput.
    function test_payingBeforeTheSwapAndSettlingAfterIsRefused() public {
        PaysFirst first = new PaysFirst();
        vm.prank(trader);
        IToken(WETH).transfer(address(first), 0.1 ether);
        first.run(aegisPool(), 0.05 ether); // fine on a plain pool
        vm.expectRevert(IPoolManager.CurrencyNotSettled.selector);
        first.run(ours, 0.05 ether);
        assertEq(IToken(WETH).balanceOf(address(first)), 0.05 ether, "nothing was taken");
        assertEq(_fees(), 0);
    }

    /// If the PoolManager ever held no WETH at all, a swap that sells WETH would be refused, and the trader keeps
    /// everything. It holds hundreds of WETH for all of Ink's v4 pools.
    function test_poolManagerWithoutWeth_swapRevertsAndTraderKeepsEverything() public {
        uint256 held = IToken(WETH).balanceOf(address(POOL_MANAGER));
        console.log("the PoolManager holds, whole WETH:", held / 1e18);
        assertGt(held, 10 ether);
        vm.prank(address(POOL_MANAGER));
        IToken(WETH).transfer(address(0xdead), held - 1);
        uint256 weth = IToken(WETH).balanceOf(trader);
        vm.expectRevert();
        _send(ours, false, 0.05 ether);
        assertEq(IToken(WETH).balanceOf(trader), weth);
        assertEq(_fees(), 0);
    }

    /// Someone opens a pool of our hook's before the hook even exists, at the highest or the lowest price there is.
    /// It changes nothing: the pool's own price is never used. Whatever is sent along with a swap is ignored too.
    /// (Our own hook is deployed already in this test, so a second copy of its code at another address stands in.)
    function test_openingThePoolFirstAtASillyPriceChangesNothing() public {
        _openedFirst(TickMath.MAX_SQRT_PRICE - 1);
        _openedFirst(TickMath.MIN_SQRT_PRICE);
    }

    function _openedFirst(uint160 silly) internal {
        uint256 amount = 0.05 ether;
        uint256 clean = vm.snapshotState();
        uint256 direct = _swap(aegisPool(), false, amount - amount / 500);
        vm.revertToState(clean);

        (address copy, bytes32 salt) = _secondAddress();
        assertEq(copy.code.length, 0, "the hook is not there yet");
        PoolKey memory fresh = PoolKey(Currency.wrap(USDT0), Currency.wrap(WETH), 0, 1, IHooks(copy));
        vm.prank(attacker);
        POOL_MANAGER.initialize(fresh, silly);
        (bool ok,) = Ink.CREATE2_DEPLOYER.call(abi.encodePacked(salt, Ink.hookCreationCode()));
        assertTrue(ok && copy.code.length != 0, "the hook arrives afterwards");
        (uint160 price,,,) = POOL_MANAGER.getSlot0(fresh.toId());
        assertEq(price, silly, "the attacker's price stays");

        uint256 before = IToken(USDT0).balanceOf(trader);
        vm.prank(trader);
        router.swap(fresh, IPoolManager.SwapParams(false, -int256(amount), _noLimit(false)), PLAIN, hex"deadbeef");
        assertEq(IToken(USDT0).balanceOf(trader) - before, direct, "the same USDT0 as through a pool opened at the market price");
        assertEq(_fees(), amount / 500, "and the fund got its 0.2%");
        vm.revertToState(clean);
    }

    /// A second address our hook's code could live at, with the same permissions.
    function _secondAddress() internal view returns (address copy, bytes32 salt) {
        bytes32 codeHash = keccak256(Ink.hookCreationCode());
        for (uint256 i = 1_000_000; i < 2_000_000; i++) {
            salt = bytes32(i);
            copy = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), Ink.CREATE2_DEPLOYER, salt, codeHash)))));
            if (uint160(copy) & 0x3FFF == Ink.PERMISSIONS && copy != address(hook)) return (copy, salt);
        }
        revert("no second address");
    }

    // ------------------------------------------------------------ helpers

    /// Swaps as the trader through a plain test router. Returns how much of the other token arrived.
    function _swap(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal returns (uint256) {
        address tokenOut = zeroForOne ? WETH : USDT0;
        uint256 before = IToken(tokenOut).balanceOf(trader);
        _send(key, zeroForOne, amountIn);
        return IToken(tokenOut).balanceOf(trader) - before;
    }

    /// Only the swap itself, so that an expected refusal is checked on the swap and not on a balance lookup.
    function _send(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal {
        vm.prank(trader);
        router.swap(key, IPoolManager.SwapParams(zeroForOne, -int256(amountIn), _noLimit(zeroForOne)), PLAIN, "");
    }

    function _noLimit(bool zeroForOne) internal pure returns (uint160) {
        return zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
    }

    /// WETH the fund's wallet received during this test.
    function _fees() internal view returns (uint256) {
        return IToken(WETH).balanceOf(DIP_FUND) - fundWethBefore;
    }

    function _hookHoldsNothing() internal view {
        assertEq(address(hook).balance, 0);
        assertEq(IToken(WETH).balanceOf(address(hook)), 0);
        assertEq(IToken(USDT0).balanceOf(address(hook)), 0);
        assertEq(POOL_MANAGER.balanceOf(address(hook), uint160(WETH)), 0);
        assertEq(POOL_MANAGER.balanceOf(address(hook), uint160(USDT0)), 0);
    }

    /// The PoolManager wraps a hook's error with where it came from.
    function _expectHookRevert(bytes4 reason) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(hook),
                IHooks.beforeSwap.selector,
                abi.encodeWithSelector(reason),
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
    }

    struct SwapIn {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        uint256 minHopPriceX36;
        bytes hookData;
    }

    /// ETH to USDT0 through Uniswap's Universal Router, as a wallet or the bot would.
    function _urSellEth(uint256 amount, uint256 minOut) internal {
        bytes[] memory p = new bytes[](3);
        p[0] = abi.encode(WETH, amount, false); // SETTLE from the router
        p[1] = abi.encode(SwapIn(ours, false, uint128(amount), uint128(minOut), 0, ""));
        p[2] = abi.encode(USDT0, uint256(0)); // TAKE_ALL
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(address(2), amount); // wrap into the router
        inputs[1] = abi.encode(hex"0b060f", p);
        UR.execute{value: amount}(hex"0b10", inputs, block.timestamp);
    }

    function _urBuyEth(uint256 amount, uint256 minOut) internal {
        bytes[] memory p = new bytes[](3);
        p[0] = abi.encode(SwapIn(ours, true, uint128(amount), uint128(minOut), 0, ""));
        p[1] = abi.encode(USDT0, amount); // SETTLE_ALL
        p[2] = abi.encode(WETH, address(2), uint256(0)); // TAKE everything into the router
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(hex"060c0e", p);
        inputs[1] = abi.encode(address(1), uint256(0)); // unwrap to the trader
        UR.execute(hex"100c", inputs, block.timestamp);
    }
}
