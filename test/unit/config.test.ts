import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/ops/config.ts';

const env = {
  ORACLE_BEACON_URL: 'http://localhost:5052/',
  ORACLE_EXECUTION_URL: 'http://localhost:8545',
  ORACLE_CHAIN_ID: '31337',
  ORACLE_GENESIS_TIME: '1800000000',
  ORACLE_COMMITTEE: '0x00000000219ab540356cBB839Cbe05303d7705Fa',
  ORACLE_POOL_IMPLEMENTATION: '0x00000000219ab540356cBB839Cbe05303d7705Fa',
};

describe('loadConfig', () => {
  it('normalizes URLs and addresses', () => {
    expect(loadConfig(env)).toEqual({
      beaconUrl: 'http://localhost:5052',
      executionUrl: 'http://localhost:8545',
      chainId: 31337,
      genesisTime: 1_800_000_000,
      committee: '0x00000000219ab540356cbb839cbe05303d7705fa',
      poolImplementation: '0x00000000219ab540356cbb839cbe05303d7705fa',
      discordWebhookFile: null,
      keyFiles: null,
      maxFeePerGasCap: null,
    });
  });

  it.each([
    ['ORACLE_COMMITTEE', undefined],
    // One character changed, so the checksum is wrong.
    ['ORACLE_COMMITTEE', '0x00000000219ab540356cBB839Cbe05303d7705Fb'],
    ['ORACLE_CHAIN_ID', '0x7a69'],
    ['ORACLE_GENESIS_TIME', '99999999999999999999'],
    ['ORACLE_MAX_FEE_PER_GAS_CAP_GWEI', '0'],
    ['ORACLE_KEYSTORE_FILE', ''],
    ['ORACLE_BEACON_URL', 'file:///secret'],
    ['ORACLE_BEACON_URL', 'http://user:secret@localhost'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => loadConfig({ ...env, [name]: value })).toThrow(name);
  });

  it('reads the key files and the fee cap in gwei', () => {
    const files = { ORACLE_KEYSTORE_FILE: '/keys/member', ORACLE_PASSWORD_FILE: '/keys/password' };
    expect(loadConfig({ ...env, ...files, ORACLE_MAX_FEE_PER_GAS_CAP_GWEI: '50' })).toMatchObject({
      keyFiles: { keystoreFile: '/keys/member', passwordFile: '/keys/password' },
      maxFeePerGasCap: 50_000_000_000n,
    });
    expect(() => loadConfig({ ...env, ORACLE_KEYSTORE_FILE: '/keys/member' })).toThrow(
      'set both ORACLE_KEYSTORE_FILE and ORACLE_PASSWORD_FILE',
    );
  });

  it('does not repeat a wrong value in the error', () => {
    expect(() => loadConfig({ ...env, ORACLE_BEACON_URL: 'http://user:secret@localhost' })).toThrow(
      /^((?!secret).)*$/s,
    );
  });
});
