// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {InkcomeHook} from "../src/InkcomeHook.sol";
import {POOL_MANAGER, DIP_FUND, aegisPool, hookPool} from "../src/InkAddresses.sol";

/// @dev Where the hook goes and how it gets there. Used by the deployment and by the tests, so the tests run exactly
///      what a deployment would do.
library Ink {
    /// Foundry's standard deployer: the same address on every chain. The address below follows from it and from the
    /// contract's code, whoever sends the transactions.
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// The permissions a hook's address must end in: before swap, before swap returns delta, before add liquidity.
    uint160 constant PERMISSIONS = 0x888;

    function hookCreationCode() internal pure returns (bytes memory) {
        return abi.encodePacked(type(InkcomeHook).creationCode, abi.encode(DIP_FUND));
    }

    /// @dev Tries salts until the address ends in exactly our permissions (about 1 in 16,000 does).
    function hookAddress() internal pure returns (address hook, bytes32 salt) {
        bytes32 codeHash = keccak256(hookCreationCode());
        for (uint256 i; i < 1_000_000; i++) {
            salt = bytes32(i);
            hook = _address(salt, codeHash);
            if (uint160(hook) & 0x3FFF == PERMISSIONS) return (hook, salt);
        }
        revert("No address found");
    }

    /// @dev Puts the hook on the chain and opens its empty pool. Skips what already exists.
    function deploy() internal returns (InkcomeHook hook) {
        (address at, bytes32 salt) = hookAddress();
        hook = InkcomeHook(at);
        if (at.code.length == 0) _create(salt, hookCreationCode(), at);

        PoolKey memory key = hookPool(at);
        (uint160 price,,,) = StateLibrary.getSlot0(POOL_MANAGER, key.toId());
        if (price == 0) {
            // The empty pool's own price is never used. It starts at the Aegis pool's price to look sensible.
            (uint160 market,,,) = StateLibrary.getSlot0(POOL_MANAGER, aegisPool().toId());
            POOL_MANAGER.initialize(key, market);
        }
    }

    function _create(bytes32 salt, bytes memory code, address expected) private {
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, code));
        require(ok && expected.code.length != 0, "Deploy failed");
    }

    function _address(bytes32 salt, bytes32 codeHash) private pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, codeHash)))));
    }
}
