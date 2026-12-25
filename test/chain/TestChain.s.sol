// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Script} from "../../contracts/lib/forge-std/src/Script.sol";
import {DeployConfig, Deployment, DeployStaking} from "../../contracts/script/DeployStaking.sol";
import {IStakingPool} from "../../contracts/src/interfaces/IStakingPool.sol";
import {IStakingPoolRegistry} from "../../contracts/src/interfaces/IStakingPoolRegistry.sol";
import {PoolDefaults} from "../../contracts/src/pool/StakingPoolStorage.sol";

/// @notice Fills a throwaway local chain for the tests: the real contracts, a committee with one
///         member, `poolCount` pools that report to it and one that does not. The first pool has
///         more keys than fit in one page.
contract TestChain is Script {
    uint256 internal constant KEYS = 101;
    uint256 internal constant KEYS_PER_CALL = 26;
    /// Second account of anvil. The timelock's proposer must not be the deployer.
    address internal constant MULTISIG = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;

    function run(uint64 genesisTime, uint256 poolCount)
        external
        returns (address committee, address pool, address impl)
    {
        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        Deployment memory d = DeployStaking.deploy(_config(me, genesisTime));
        vm.stopBroadcast();

        vm.startBroadcast(MULTISIG);
        pool = _createPool(d, me, d.committee, "reports");
        _createPool(d, me, me, "another oracle");
        for (uint256 i = 1; i < poolCount; ++i) {
            _createPool(d, me, d.committee, string.concat("reports ", vm.toString(i)));
        }
        vm.stopBroadcast();

        vm.startBroadcast(me);
        _addKeys(IStakingPool(pool));
        vm.stopBroadcast();
        return (d.committee, pool, d.implementation);
    }

    function _createPool(Deployment memory d, address me, address oracle, string memory name)
        private
        returns (address)
    {
        bytes memory data = abi.encodeCall(
            IStakingPoolRegistry.createPool,
            (IStakingPoolRegistry.PoolParams(name, me, oracle, me, d.splitter, 1000, 1 ether))
        );
        d.timelock.schedule(address(d.registry), 1 ether, data, 0, 0, 0);
        d.timelock.execute{value: 1 ether}(address(d.registry), 1 ether, data, 0, 0);
        return d.registry.poolAt(d.registry.poolCount() - 1);
    }

    function _addKeys(IStakingPool pool) private {
        for (uint256 first; first < KEYS; first += KEYS_PER_CALL) {
            uint256 count = KEYS - first < KEYS_PER_CALL ? KEYS - first : KEYS_PER_CALL;
            bytes[] memory pubkeys = new bytes[](count);
            bytes[] memory signatures = new bytes[](count);
            for (uint256 i; i < count; ++i) {
                pubkeys[i] = abi.encodePacked(bytes16(0), first + i + 1);
                signatures[i] = new bytes(96);
            }
            pool.addValidators(pubkeys, signatures);
        }
    }

    function _config(address me, uint64 genesisTime) private pure returns (DeployConfig memory cfg) {
        cfg.deployer = me;
        cfg.genesisTime = genesisTime;
        cfg.secondsPerSlot = 6;
        cfg.proposer = MULTISIG;
        cfg.guardian = MULTISIG;
        cfg.treasury = me;
        cfg.committeeMembers = new address[](1);
        cfg.committeeMembers[0] = me;
        cfg.committeeQuorum = 1;
        cfg.seedAssets = 1 ether;
        cfg.defaults = PoolDefaults({
            commissionTimelock: 1 hours,
            forcedExitDelay: 1 hours,
            bufferTargetBps: 500,
            vettedKeyLimit: uint32(KEYS),
            maxRewardAprBps: 1500,
            maxLossBps: 500,
            maxReportGap: 7 days,
            lossConfirmSlots: 14_400,
            minExitAge: 1 days,
            exitRequestTimeout: 44_160
        });
    }
}
