// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IOracleCommittee} from "../../contracts/src/interfaces/IOracleCommittee.sol";
import {IStakingPool} from "../../contracts/src/interfaces/IStakingPool.sol";
import {IStakingPoolRegistry} from "../../contracts/src/interfaces/IStakingPoolRegistry.sol";
import {StakingPoolStorage} from "../../contracts/src/pool/StakingPoolStorage.sol";

/// @dev Never deployed. The pool keeps its state in an ERC-7201 struct, which the compiler leaves
///      out of the pool's storage layout. Declaring the struct as a variable makes it list the
///      position of every field.
contract LayoutProbe {
    StakingPoolStorage.Layout internal pool;
}
