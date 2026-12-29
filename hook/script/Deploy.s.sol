// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {InkcomeHook} from "../src/InkcomeHook.sol";
import {Ink} from "./Ink.sol";

/// @notice Puts INKCOME's hook on Ink and opens its pool, empty. Costs only gas.
/// @dev Run it with ../deploy.sh, from a wallet that holds gas money and nothing else. Without `--broadcast` it only simulates.
contract Deploy is Script {
    function run() external returns (InkcomeHook hook) {
        require(block.chainid == 57073, "Not Ink");
        vm.startBroadcast();
        hook = Ink.deploy();
        vm.stopBroadcast();
        console.log("Hook:", address(hook));
        console.log("Fund:", hook.fund());
        console.log("Pool id:");
        console.logBytes32(PoolId.unwrap(hook.poolId()));
    }
}
