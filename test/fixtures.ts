import { buildLadder, type Ladder, type LadderSpec } from '../src/index.js';

export const LATENCY_STANDS_FOR = 'no latency was recorded before the version 2 migration ran';
export const JUDGE_STANDS_FOR = 'the judge that scored this row was never recorded';
export const REFUSED_STANDS_FOR =
  'no refusal flag existed before the version 3 migration, so this is not a recorded non-refusal';

/** The ladder from the README: v1 results, v2 adds latency, v3 adds judge metadata. */
export function evalLadder(overrides: Partial<LadderSpec> = {}): Ladder {
  return buildLadder({
    baseFields: ['runId', 'model', 'passed'],
    migrations: [
      {
        to: 2,
        label: 'add latency',
        ops: [
          {
            op: 'add',
            field: 'latencyMs',
            fillWith: { value: 0, standsFor: LATENCY_STANDS_FOR },
          },
        ],
      },
      {
        to: 3,
        label: 'add judge metadata',
        ops: [
          {
            op: 'add',
            field: 'judgeVersion',
            fillWith: { value: 'unknown', standsFor: JUDGE_STANDS_FOR },
          },
          {
            op: 'add',
            field: 'refused',
            fillWith: { value: false, standsFor: REFUSED_STANDS_FOR },
          },
        ],
      },
    ],
    ...overrides,
  });
}

export function v1Row(runId: string, passed = true): Record<string, unknown> {
  return { schemaVersion: 1, runId, model: 'm-1', passed };
}

export function v3Row(
  runId: string,
  latencyMs: number,
  judgeVersion = 'judge-4',
  refused = false,
): Record<string, unknown> {
  return {
    schemaVersion: 3,
    runId,
    model: 'm-1',
    passed: true,
    latencyMs,
    judgeVersion,
    refused,
  };
}
