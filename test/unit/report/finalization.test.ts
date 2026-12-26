import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canPayNextTicket,
  finalizationLimit,
  projectedPenaltyGwei,
} from '../../../src/report/finalization.ts';
import { BEACON, type BeaconValidator, type Snapshot } from '../../../src/report/types.ts';
import {
  beaconValidator,
  CMU_GWEI,
  CMU_WEI,
  EPOCH,
  keyOf,
  poolValidator,
  snapshot,
} from '../../support/snapshots.ts';

interface Vectors {
  cases: {
    name: string;
    slot: number;
    slashings: string[];
    /** Runs of equal validators, see `columns` in the file. `null` = FAR_FUTURE_EPOCH. */
    validators: [number, number, 0 | 1, number, number | null, number | null, number, number][];
  }[];
}
const { cases } = JSON.parse(
  readFileSync(new URL('../../fixtures/slashings.json', import.meta.url), 'utf8'),
) as Vectors;
const epochOf = (value: number | null): bigint =>
  value === null ? BEACON.FAR_FUTURE_EPOCH : BigInt(value);

it.each(cases)('projects the penalties of the consensus spec vector $name', (vector) => {
  const rows = vector.validators.flatMap(
    ([count, effectiveBalance, slashed, activation, exit, withdrawable, balance, penalty]) => {
      const validator = beaconValidator({
        effectiveBalanceGwei: BigInt(effectiveBalance),
        balanceGwei: BigInt(balance),
        slashed: slashed === 1,
        activationEpoch: epochOf(activation),
        exitEpoch: epochOf(exit),
        withdrawableEpoch: epochOf(withdrawable),
      });
      return Array.from({ length: count }, () => ({ validator, penalty: BigInt(penalty) }));
    },
  );
  const { beacon } = snapshot({
    refSlot: BigInt(vector.slot),
    beacon: {
      validators: new Map(rows.map(({ validator }, id) => [keyOf(id), validator])),
      slashingsGwei: vector.slashings.map(BigInt),
    },
  });
  // `process_slashings` takes the penalty in one epoch only. Others are still waiting or done.
  const penaltyEpoch = beacon.blockSlot / 32n + 4096n;
  const due = rows.filter(
    ({ validator }) => validator.slashed && validator.withdrawableEpoch === penaltyEpoch,
  );
  expect(due.length).toBeGreaterThan(0);
  for (const { validator, penalty } of due) {
    const projected = projectedPenaltyGwei(beacon, [validator]);
    const { balanceGwei } = validator;
    expect(projected < balanceGwei ? projected : balanceGwei).toBe(penalty);
  }
});

/** One validator of 32 CMU slashed, on a network with this active stake. */
function slashedPool(
  totalAssetsWei: bigint,
  activeCmu = 2048n,
  changes: Partial<BeaconValidator> = {},
): Snapshot {
  const slashed = beaconValidator({ slashed: true, withdrawableEpoch: EPOCH + 8192n, ...changes });
  const others = beaconValidator({ effectiveBalanceGwei: (activeCmu - 32n) * CMU_GWEI });
  return snapshot({
    beacon: {
      validators: new Map([
        [keyOf(0), slashed],
        [keyOf(1), others],
      ]),
      slashingsGwei: [0n, 32n * CMU_GWEI],
    },
    pool: { validators: [poolValidator(0)], totalAssetsWei, nextRequestId: 8n },
  });
}

describe('finalizeUpToRequestId', () => {
  it('is the last request at the slot of the report', () => {
    expect(finalizationLimit(snapshot({ pool: { nextRequestId: 8n } }), null)).toBe(7n);
    expect(finalizationLimit(snapshot(), null)).toBe(0n);
  });

  it('is the last request at the opening slot in a continuation', () => {
    const opening = snapshot({ pool: { nextRequestId: 5n } });
    expect(finalizationLimit(snapshot({ pool: { nextRequestId: 8n } }), opening)).toBe(4n);
  });

  it.each([
    [2048n, 1500n * CMU_WEI],
    [1_000_000n, 3_072n * 10n ** 15n],
  ])('waits below the pool size of the spec example (%s CMU active)', (active, threshold) => {
    expect(finalizationLimit(slashedPool(threshold - 1n, active), null)).toBe(0n);
    expect(finalizationLimit(slashedPool(threshold, active), null)).toBe(7n);
  });

  it('counts only active validators as stake', () => {
    const data = slashedPool(1500n * CMU_WEI - 1n);
    const validators = new Map([
      ...data.beacon.validators,
      [keyOf(2), beaconValidator({ exitEpoch: EPOCH })],
      [keyOf(3), beaconValidator({ activationEpoch: EPOCH + 1n })],
    ]);
    const more = { ...data, beacon: { ...data.beacon, validators } };
    expect(finalizationLimit(more, null)).toBe(0n);
  });

  it('waits until the penalty epoch is over', () => {
    const at = (withdrawableEpoch: bigint) =>
      finalizationLimit(slashedPool(CMU_WEI, 2048n, { withdrawableEpoch }), null);
    expect(at(EPOCH + 4096n)).toBe(0n);
    expect(at(EPOCH + 4095n)).toBe(7n);
  });

  it('does not wait for a slashed validator that is not in the pool', () => {
    const data = slashedPool(CMU_WEI);
    expect(finalizationLimit({ ...data, pool: { ...data.pool, validators: [] } }, null)).toBe(7n);
  });

  it('needs both slots clear in a continuation', () => {
    const clear = snapshot({ pool: { nextRequestId: 8n } });
    expect(finalizationLimit(clear, slashedPool(CMU_WEI))).toBe(0n);
    expect(finalizationLimit(slashedPool(CMU_WEI), clear)).toBe(0n);
  });
});

describe('the next ticket', () => {
  const ticket = { id: 3n, shares: 100n * CMU_WEI, maxAssetsWei: 100n * CMU_WEI };
  const canPay = (pool: Parameters<typeof snapshot>[0] = {}, limit = 3n) =>
    canPayNextTicket(snapshot(pool), limit);

  it('is payable when the buffer covers the lower of its two values', () => {
    expect(canPay({ pool: { nextTicket: ticket } })).toBe(true);
    const poorer = { nextTicket: ticket, bufferedAssetsWei: 50n * CMU_WEI };
    expect(canPay({ pool: poorer })).toBe(false);
    expect(canPay({ pool: { ...poorer, totalAssetsWei: 50n * CMU_WEI } })).toBe(true);
    const capped = { ...ticket, maxAssetsWei: 50n * CMU_WEI };
    expect(canPay({ pool: { ...poorer, nextTicket: capped } })).toBe(true);
  });

  it('is not payable without a ticket, above the limit or while a loss is unresolved', () => {
    expect(canPay()).toBe(false);
    expect(canPay({ pool: { nextTicket: ticket } }, 2n)).toBe(false);
    expect(canPay({ pool: { nextTicket: ticket, isLossUnresolved: true } })).toBe(false);
  });
});
