import { describe, expect, it } from 'vitest';
import {
  SchemaLiftError,
  buildLadder,
  explainRow,
  filledFields,
  isFilled,
  lift,
  liftAll,
  toStorageRow,
} from '../src/index.js';
import { LATENCY_STANDS_FOR, REFUSED_STANDS_FOR, evalLadder, v1Row, v3Row } from './fixtures.js';

describe('lift', () => {
  it('treats a freshly written head-version row as fully measured', () => {
    const ladder = evalLadder();
    const row = lift(ladder, v3Row('r1', 840));
    expect(row.version).toBe(3);
    expect(filledFields(row)).toEqual([]);
    expect(row.provenance['latencyMs']?.reason).toBe('written');
  });

  it('marks fields introduced after a row was written as filled', () => {
    const ladder = evalLadder();
    const row = lift(ladder, v1Row('r1'));
    expect(row.fields['latencyMs']).toBe(0);
    expect(isFilled(row, 'latencyMs')).toBe(true);
    expect(isFilled(row, 'passed')).toBe(false);
    expect(filledFields(row).sort()).toEqual(['judgeVersion', 'latencyMs', 'refused']);
  });

  it('carries the standsFor sentence and the migration version onto every filled value', () => {
    const row = lift(evalLadder(), v1Row('r1'));
    expect(row.provenance['latencyMs']).toMatchObject({
      class: 'filled',
      reason: 'migration-default',
      version: 2,
      standsFor: LATENCY_STANDS_FOR,
    });
    expect(row.provenance['refused']?.standsFor).toBe(REFUSED_STANDS_FOR);
  });

  it('keeps a genuine zero measured when the row was written at the version that introduced it', () => {
    // The naive check "value equals the default, so it must be the default" gets
    // this wrong. A cache hit really can take zero milliseconds.
    const ladder = evalLadder();
    const row = lift(ladder, { schemaVersion: 2, runId: 'r1', model: 'm-1', passed: true, latencyMs: 0 });
    expect(row.fields['latencyMs']).toBe(0);
    expect(isFilled(row, 'latencyMs')).toBe(false);
  });

  it('is a no-op when the row is already at the target version', () => {
    const ladder = evalLadder();
    const row = lift(ladder, v3Row('r1', 500), { to: 3 });
    expect(row.fields).toEqual({
      runId: 'r1',
      model: 'm-1',
      passed: true,
      latencyMs: 500,
      judgeVersion: 'judge-4',
      refused: false,
    });
  });

  it('can stop at an intermediate version', () => {
    const row = lift(evalLadder(), v1Row('r1'), { to: 2 });
    expect(Object.keys(row.fields).sort()).toEqual(['latencyMs', 'model', 'passed', 'runId']);
  });

  it('refuses a row that is not an object', () => {
    expect(() => lift(evalLadder(), 42 as never)).toThrow(/must be a plain object/);
  });

  it('refuses a row with no version stamp', () => {
    expect(() => lift(evalLadder(), { runId: 'r1', model: 'm', passed: true })).toThrow(
      /has no "schemaVersion" key/,
    );
  });

  it('refuses a non integer version stamp', () => {
    expect(() => lift(evalLadder(), { schemaVersion: '1', runId: 'r', model: 'm', passed: true })).toThrow(
      /is not an integer/,
    );
  });

  it('refuses a version stamp that is not on the ladder', () => {
    expect(() => lift(evalLadder(), { schemaVersion: 7, runId: 'r', model: 'm', passed: true })).toThrow(
      /not on this ladder/,
    );
  });

  it('refuses lifting down to an earlier version', () => {
    expect(() => lift(evalLadder(), v3Row('r1', 100), { to: 1 })).toThrow(/Migrations only run forward/);
  });

  it('refuses a target version off the ladder', () => {
    expect(() => lift(evalLadder(), v1Row('r1'), { to: 9 })).toThrow(/covers versions 1 through 3/);
  });

  it('refuses a row missing a field its own version already had', () => {
    // Filling here would mark the value measured, because a row is trusted to
    // contain what its own version declares.
    expect(() => lift(evalLadder(), { schemaVersion: 2, runId: 'r', model: 'm', passed: true })).toThrow(
      /missing latencyMs, which version 2 already had/,
    );
  });

  it('refuses an early value by default', () => {
    expect(() =>
      lift(evalLadder(), { schemaVersion: 1, runId: 'r', model: 'm', passed: true, latencyMs: 840 }),
    ).toThrow(/not introduced until add latency \(version 2\)/);
  });

  it('accepts an early value as measured when the ladder says writers ran ahead', () => {
    const ladder = evalLadder({
      migrations: [
        {
          to: 2,
          label: 'add latency',
          ops: [
            {
              op: 'add',
              field: 'latencyMs',
              fillWith: { value: 0, standsFor: LATENCY_STANDS_FOR },
              earlyValues: 'measured',
            },
          ],
        },
      ],
    });
    const row = lift(ladder, { schemaVersion: 1, runId: 'r', model: 'm', passed: true, latencyMs: 840 });
    expect(row.fields['latencyMs']).toBe(840);
    expect(row.provenance['latencyMs']).toMatchObject({ class: 'measured', reason: 'early-value' });
  });

  it('keeps an early value but classes it filled when the ladder says backfill', () => {
    const ladder = evalLadder({
      migrations: [
        {
          to: 2,
          label: 'add latency',
          ops: [
            {
              op: 'add',
              field: 'latencyMs',
              fillWith: { value: 0, standsFor: LATENCY_STANDS_FOR },
              earlyValues: 'filled',
            },
          ],
        },
      ],
    });
    const row = lift(ladder, { schemaVersion: 1, runId: 'r', model: 'm', passed: true, latencyMs: 840 });
    expect(row.fields['latencyMs']).toBe(840);
    expect(row.provenance['latencyMs']?.class).toBe('filled');
    expect(row.provenance['latencyMs']?.standsFor).toMatch(/does not treat early values as measurements/);
  });

  it('refuses a field that is not on the ladder at all', () => {
    expect(() =>
      lift(evalLadder(), { schemaVersion: 1, runId: 'r', model: 'm', passed: true, tenant: 'acme' }),
    ).toThrow(/not a field at any version/);
  });

  it('refuses a null with no null policy anywhere', () => {
    expect(() => lift(evalLadder(), { schemaVersion: 1, runId: 'r', model: 'm', passed: null })).toThrow(
      /nothing on the ladder says what that means/,
    );
  });

  it('treats a null as measured when the ladder says so', () => {
    const ladder = evalLadder({ nullMeans: 'measured' });
    const row = lift(ladder, { schemaVersion: 1, runId: 'r', model: 'm', passed: null });
    expect(row.fields['passed']).toBe(null);
    expect(isFilled(row, 'passed')).toBe(false);
  });

  it('fills a null immediately when the field has a migration behind it', () => {
    const ladder = evalLadder({ nullMeans: 'missing' });
    const row = lift(ladder, {
      schemaVersion: 2,
      runId: 'r',
      model: 'm',
      passed: true,
      latencyMs: null,
    });
    expect(row.fields['latencyMs']).toBe(0);
    expect(row.provenance['latencyMs']).toMatchObject({ reason: 'migration-default', version: 2 });
  });

  it('refuses a missing null on a base field, because nothing can stand in for it', () => {
    const ladder = evalLadder({ nullMeans: 'missing' });
    expect(() => lift(ladder, { schemaVersion: 1, runId: 'r', model: 'm', passed: null })).toThrow(
      /base field with no migration behind it/,
    );
  });

  it('lets a per-field null policy override the ladder default', () => {
    const ladder = evalLadder({
      nullMeans: 'measured',
      migrations: [
        {
          to: 2,
          ops: [
            {
              op: 'add',
              field: 'latencyMs',
              fillWith: { value: 0, standsFor: LATENCY_STANDS_FOR },
              nullMeans: 'missing',
            },
          ],
        },
      ],
    });
    const row = lift(ladder, { schemaVersion: 2, runId: 'r', model: 'm', passed: null, latencyMs: null });
    expect(isFilled(row, 'passed')).toBe(false);
    expect(isFilled(row, 'latencyMs')).toBe(true);
  });
});

describe('derivations and taint', () => {
  const ladder = buildLadder({
    baseFields: ['inputTokens'],
    migrations: [
      {
        to: 2,
        label: 'add output tokens',
        ops: [
          {
            op: 'add',
            field: 'outputTokens',
            fillWith: { value: 0, standsFor: 'output tokens were not logged before this migration' },
          },
        ],
      },
      {
        to: 3,
        label: 'compute total',
        ops: [
          {
            op: 'derive',
            field: 'totalTokens',
            from: ['inputTokens', 'outputTokens'],
            compute: (sources) => Number(sources['inputTokens']) + Number(sources['outputTokens']),
          },
        ],
      },
      {
        to: 4,
        label: 'compute cost',
        ops: [
          {
            op: 'derive',
            field: 'costUsd',
            from: ['totalTokens'],
            compute: (sources) => Number(sources['totalTokens']) * 0.000002,
          },
        ],
      },
    ],
  });

  it('classes a derivation from measured sources as measured', () => {
    const row = lift(ladder, { schemaVersion: 2, inputTokens: 100, outputTokens: 50 });
    expect(row.fields['totalTokens']).toBe(150);
    expect(row.provenance['totalTokens']).toMatchObject({ class: 'measured', reason: 'derived-clean' });
  });

  it('taints a derivation that reads even one filled source', () => {
    // 100 + 0 = 100 is arithmetic over a placeholder. The result looks computed,
    // which is exactly why the naive version lets it into the mean.
    const row = lift(ladder, { schemaVersion: 1, inputTokens: 100 });
    expect(row.fields['totalTokens']).toBe(100);
    expect(row.provenance['totalTokens']).toMatchObject({
      class: 'filled',
      reason: 'derived-tainted',
      derivedFrom: ['inputTokens', 'outputTokens'],
    });
    expect(row.provenance['totalTokens']?.standsFor).toMatch(/outputTokens/);
  });

  it('propagates taint through a second derivation', () => {
    const row = lift(ladder, { schemaVersion: 1, inputTokens: 100 });
    expect(row.provenance['costUsd']?.class).toBe('filled');
    expect(row.provenance['costUsd']?.reason).toBe('derived-tainted');
  });

  it('keeps a chain clean when every source is measured', () => {
    const row = lift(ladder, { schemaVersion: 2, inputTokens: 100, outputTokens: 50 });
    expect(row.provenance['costUsd']?.class).toBe('measured');
  });

  it('wraps a throwing derivation in a refusal that names the field', () => {
    const bad = buildLadder({
      baseFields: ['a'],
      migrations: [
        {
          to: 2,
          ops: [
            {
              op: 'derive',
              field: 'b',
              from: ['a'],
              compute: () => {
                throw new Error('unexpected shape');
              },
            },
          ],
        },
      ],
    });
    expect(() => lift(bad, { schemaVersion: 1, a: 1 })).toThrow(/threw while computing from a: unexpected shape/);
  });

  it('refuses a derivation that returns undefined', () => {
    const bad = buildLadder({
      baseFields: ['a'],
      migrations: [
        { to: 2, ops: [{ op: 'derive', field: 'b', from: ['a'], compute: () => undefined }] },
      ],
    });
    expect(() => lift(bad, { schemaVersion: 1, a: 1 })).toThrow(/returned undefined/);
  });
});

describe('renames', () => {
  const ladder = buildLadder({
    baseFields: ['runId'],
    migrations: [
      {
        to: 2,
        ops: [{ op: 'add', field: 'latencyMs', fillWith: { value: 0, standsFor: 'never recorded' } }],
      },
      { to: 3, ops: [{ op: 'rename', from: 'latencyMs', to: 'durationMs' }] },
    ],
  });

  it('carries provenance across a rename instead of resetting it', () => {
    const row = lift(ladder, { schemaVersion: 1, runId: 'r' });
    expect(row.fields['durationMs']).toBe(0);
    expect(row.provenance['durationMs']).toMatchObject({
      class: 'filled',
      reason: 'migration-default',
      version: 2,
      standsFor: 'never recorded',
    });
    expect(row.provenance['latencyMs']).toBeUndefined();
  });

  it('keeps a measured value measured across a rename', () => {
    const row = lift(ladder, { schemaVersion: 2, runId: 'r', latencyMs: 840 });
    expect(row.fields['durationMs']).toBe(840);
    expect(isFilled(row, 'durationMs')).toBe(false);
  });
});

describe('storage round trip', () => {
  it('preserves provenance through toStorageRow and back', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    const reloaded = lift(ladder, JSON.parse(JSON.stringify(stored)) as Record<string, unknown>);
    expect(reloaded.provenance['latencyMs']).toMatchObject({
      class: 'filled',
      reason: 'migration-default',
      version: 2,
    });
    expect(filledFields(reloaded).sort()).toEqual(['judgeVersion', 'latencyMs', 'refused']);
  });

  it('writes a sidecar even when every value is measured', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v3Row('r1', 840)));
    expect(stored['__provenance']).toBeDefined();
  });

  it('refuses a sidecar whose version disagrees with the stamp', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    stored['schemaVersion'] = 2;
    expect(() => lift(ladder, stored)).toThrow(/its provenance sidecar says version 3/);
  });

  it('refuses a sidecar missing an entry for a present field', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    const sidecar = stored['__provenance'] as { provenance: Record<string, unknown> };
    delete sidecar.provenance['latencyMs'];
    expect(() => lift(ladder, stored)).toThrow(/No entry for latencyMs/);
  });

  it('refuses a sidecar carrying an entry for a field the row does not have', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    const sidecar = stored['__provenance'] as { provenance: Record<string, unknown> };
    sidecar.provenance['ghost'] = { class: 'measured', reason: 'written', version: 3, standsFor: null };
    expect(() => lift(ladder, stored)).toThrow(/Entries for ghost/);
  });

  it('refuses a sidecar that relabels a migration default as measured', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    const sidecar = stored['__provenance'] as { provenance: Record<string, { class: string }> };
    const entry = sidecar.provenance['latencyMs'];
    if (entry !== undefined) entry.class = 'measured';
    expect(() => lift(ladder, stored)).toThrow(/that reason always produces class "filled"/);
  });

  it('refuses a sidecar that is not an object', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    stored['__provenance'] = 'yes';
    expect(() => lift(ladder, stored)).toThrow(/not a provenance sidecar/);
  });

  it('refuses a sidecar with no provenance map', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    stored['__provenance'] = { version: 3 };
    expect(() => lift(ladder, stored)).toThrow(/no usable "provenance" map/);
  });

  it('refuses a sidecar entry with an unrecognised reason', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    const sidecar = stored['__provenance'] as { provenance: Record<string, { reason: string }> };
    const entry = sidecar.provenance['latencyMs'];
    if (entry !== undefined) entry.reason = 'vibes';
    expect(() => lift(ladder, stored)).toThrow(/which is not one of/);
  });

  it('refuses a sidecar row whose fields no longer match its version', () => {
    const ladder = evalLadder();
    const stored = toStorageRow(ladder, lift(ladder, v1Row('r1')));
    delete stored['refused'];
    expect(() => lift(ladder, stored)).toThrow(/do not match version 3's field set/);
  });
});

describe('liftAll and explainRow', () => {
  it('names the offending index when one row in a batch fails', () => {
    const ladder = evalLadder();
    expect(() => liftAll(ladder, [v1Row('a'), v1Row('b'), { schemaVersion: 1, runId: 'c' }])).toThrow(
      /Row at index 2 could not be lifted/,
    );
  });

  it('preserves the underlying error code through the batch wrapper', () => {
    const ladder = evalLadder();
    try {
      liftAll(ladder, [{ schemaVersion: 1, runId: 'c' }]);
      expect.unreachable('liftAll should have refused');
    } catch (error) {
      expect((error as SchemaLiftError).code).toBe('ROW_SHAPE_MISMATCH');
    }
  });

  it('lifts a whole batch when every row is sound', () => {
    const rows = liftAll(evalLadder(), [v1Row('a'), v3Row('b', 500)]);
    expect(rows.map((row) => row.version)).toEqual([3, 3]);
  });

  it('explains each field in a sentence naming what the fill stands for', () => {
    const lines = explainRow(lift(evalLadder(), v1Row('r1')));
    expect(lines.some((line) => line.includes(LATENCY_STANDS_FOR))).toBe(true);
    expect(lines.some((line) => line.startsWith('passed = true: measured'))).toBe(true);
  });

  it('refuses to classify a field the row does not have', () => {
    expect(() => isFilled(lift(evalLadder(), v1Row('r1')), 'nope')).toThrow(/has no field "nope"/);
  });
});
