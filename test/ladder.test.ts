import { describe, expect, it } from 'vitest';
import { SchemaLiftError, buildLadder } from '../src/index.js';
import { evalLadder } from './fixtures.js';

describe('buildLadder', () => {
  it('reports the head version reached by the migrations', () => {
    expect(evalLadder().headVersion).toBe(3);
    expect(evalLadder().baseVersion).toBe(1);
  });

  it('exposes the base field set at the base version', () => {
    expect(evalLadder().fieldsAt(1)).toEqual(['runId', 'model', 'passed']);
  });

  it('accumulates added fields version by version', () => {
    const ladder = evalLadder();
    expect(ladder.fieldsAt(2)).toEqual(['runId', 'model', 'passed', 'latencyMs']);
    expect(ladder.fieldsAt(3)).toEqual([
      'runId',
      'model',
      'passed',
      'latencyMs',
      'judgeVersion',
      'refused',
    ]);
  });

  it('refuses a version outside the ladder', () => {
    expect(() => evalLadder().fieldsAt(9)).toThrow(/versions 1 through 3/);
  });

  it('refuses non consecutive migration versions', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [
          { to: 2, ops: [{ op: 'add', field: 'b', fillWith: { value: 1, standsFor: 'x' } }] },
          { to: 4, ops: [{ op: 'add', field: 'c', fillWith: { value: 1, standsFor: 'x' } }] },
        ],
      }),
    ).toThrow(/Expected the next migration to produce version 3/);
  });

  it('refuses two migrations claiming the same version', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [
          { to: 2, ops: [{ op: 'add', field: 'b', fillWith: { value: 1, standsFor: 'x' } }] },
          { to: 2, ops: [{ op: 'add', field: 'c', fillWith: { value: 1, standsFor: 'x' } }] },
        ],
      }),
    ).toThrow(/Expected the next migration to produce version 3/);
  });

  it('refuses a fractional migration version', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 1.5, ops: [{ op: 'add', field: 'b', fillWith: { value: 1, standsFor: 'x' } }] }],
      }),
    ).toThrow(/not a positive integer/);
  });

  it('refuses adding a field that already exists', () => {
    expect(() =>
      buildLadder({
        baseFields: ['latencyMs'],
        migrations: [
          { to: 2, ops: [{ op: 'add', field: 'latencyMs', fillWith: { value: 0, standsFor: 'x' } }] },
        ],
      }),
    ).toThrow(/would overwrite real measurements/);
  });

  it('refuses an empty standsFor', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'add', field: 'b', fillWith: { value: 0, standsFor: '' } }] }],
      }),
    ).toThrow(/without a fillWith.standsFor sentence/);
  });

  it('refuses a whitespace only standsFor', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'add', field: 'b', fillWith: { value: 0, standsFor: '   ' } }] }],
      }),
    ).toThrow(/without a fillWith.standsFor sentence/);
  });

  it('refuses a migration with no operations', () => {
    expect(() => buildLadder({ baseFields: ['a'], migrations: [{ to: 2, ops: [] }] })).toThrow(
      /has no operations/,
    );
  });

  it('refuses deriving from a field that does not exist yet', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'derive', field: 'c', from: ['b'], compute: () => 1 }] }],
      }),
    ).toThrow(/reads "b", which does not exist/);
  });

  it('refuses a derivation with no declared sources', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'derive', field: 'c', from: [], compute: () => 1 }] }],
      }),
    ).toThrow(/lists no source fields/);
  });

  it('refuses deriving over an existing field', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'derive', field: 'a', from: ['a'], compute: () => 1 }] }],
      }),
    ).toThrow(/already exists at version 1/);
  });

  it('refuses renaming a field that does not exist', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [{ to: 2, ops: [{ op: 'rename', from: 'zz', to: 'b' }] }],
      }),
    ).toThrow(/renames "zz", which does not exist/);
  });

  it('refuses renaming onto an existing field', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a', 'b'],
        migrations: [{ to: 2, ops: [{ op: 'rename', from: 'a', to: 'b' }] }],
      }),
    ).toThrow(/already exists/);
  });

  it('allows renaming a field and adding the old name back in a later migration', () => {
    const ladder = buildLadder({
      baseFields: ['latencyMs'],
      migrations: [
        { to: 2, ops: [{ op: 'rename', from: 'latencyMs', to: 'legacyLatencyMs' }] },
        {
          to: 3,
          ops: [{ op: 'add', field: 'latencyMs', fillWith: { value: 0, standsFor: 'remeasured' } }],
        },
      ],
    });
    expect(ladder.fieldsAt(3)).toEqual(['legacyLatencyMs', 'latencyMs']);
  });

  it('refuses a base field colliding with the version key', () => {
    expect(() => buildLadder({ baseFields: ['schemaVersion'], migrations: [] })).toThrow(
      /collides with the ladder's versionField/,
    );
  });

  it('refuses a base field colliding with the provenance key', () => {
    expect(() => buildLadder({ baseFields: ['__provenance'], migrations: [] })).toThrow(
      /collides with the ladder's provenanceField/,
    );
  });

  it('refuses a migration adding a field named like the version key', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [
          { to: 2, ops: [{ op: 'add', field: 'schemaVersion', fillWith: { value: 1, standsFor: 'x' } }] },
        ],
      }),
    ).toThrow(/version\s+or provenance key/);
  });

  it('refuses duplicate base fields', () => {
    expect(() => buildLadder({ baseFields: ['a', 'a'], migrations: [] })).toThrow(/listed twice/);
  });

  it('refuses an empty base field set', () => {
    expect(() => buildLadder({ baseFields: [], migrations: [] })).toThrow(/declares no baseFields/);
  });

  it('refuses the same key for version and provenance', () => {
    expect(() =>
      buildLadder({ baseFields: ['a'], migrations: [], versionField: 'v', provenanceField: 'v' }),
    ).toThrow(/cannot hold both/);
  });

  it('refuses an unrecognised earlyValues policy', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [
          {
            to: 2,
            ops: [
              {
                op: 'add',
                field: 'b',
                fillWith: { value: 0, standsFor: 'x' },
                earlyValues: 'trust-me' as never,
              },
            ],
          },
        ],
      }),
    ).toThrow(/not one of refuse, measured or filled/);
  });

  it('refuses an unrecognised nullMeans policy', () => {
    expect(() =>
      buildLadder({
        baseFields: ['a'],
        migrations: [
          {
            to: 2,
            ops: [
              {
                op: 'add',
                field: 'b',
                fillWith: { value: 0, standsFor: 'x' },
                nullMeans: 'zero' as never,
              },
            ],
          },
        ],
      }),
    ).toThrow(/not one of measured or missing/);
  });

  it('throws SchemaLiftError with a LADDER_INVALID code', () => {
    try {
      buildLadder({ baseFields: [], migrations: [] });
      expect.unreachable('buildLadder should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaLiftError);
      expect((error as SchemaLiftError).code).toBe('LADDER_INVALID');
    }
  });

  it('labels a migration by its label and version', () => {
    expect(evalLadder().labelFor(2)).toBe('add latency (version 2)');
  });
});
