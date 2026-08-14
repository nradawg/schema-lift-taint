import { describe, expect, it } from 'vitest';
import {
  assertAllMeasured,
  attributeStepChange,
  booleanRate,
  breakdown,
  liftAll,
  summarize,
} from '../src/index.js';
import { evalLadder, v1Row } from './fixtures.js';

/**
 * The naive migration: a total function that supplies a default for the field
 * it introduces. Every row it produces validates against the version 3 schema
 * and round trips through storage without complaint. This is what the rest of
 * this file is measured against.
 */
function naiveLift(row: Record<string, unknown>): Record<string, unknown> {
  return {
    latencyMs: 0,
    judgeVersion: 'unknown',
    refused: false,
    ...row,
    schemaVersion: 3,
  };
}

function naiveP50(rows: readonly Record<string, unknown>[], field: string): number {
  const values = rows.map((row) => Number(row[field])).sort((a, b) => a - b);
  const middle = (values.length - 1) / 2;
  const low = values[Math.floor(middle)] ?? Number.NaN;
  const high = values[Math.ceil(middle)] ?? Number.NaN;
  return (low + high) / 2;
}

function naiveShare(rows: readonly Record<string, unknown>[], field: string, key: string): number {
  return rows.filter((row) => row[field] === key).length / rows.length;
}

function naiveRate(rows: readonly Record<string, unknown>[], field: string): number {
  return rows.filter((row) => row[field] === true).length / rows.length;
}

const ladder = evalLadder();

/** 3800 rows written after version 3 shipped, with a median latency of 840 ms. */
const MEASURED = Array.from({ length: 3800 }, (_, index) => ({
  schemaVersion: 3,
  runId: `new-${index}`,
  model: 'm-1',
  passed: true,
  latencyMs: 840 + Math.round((index - 1900) / 10),
  judgeVersion: index % 2 === 0 ? 'judge-4' : 'judge-5',
  refused: index % 25 === 0,
}));

/** 6200 rows archived long before either migration ran. */
const ARCHIVED = Array.from({ length: 6200 }, (_, index) => v1Row(`old-${index}`));

const RAW = [...MEASURED, ...ARCHIVED];
const NAIVE = RAW.map(naiveLift);
const LIFTED = liftAll(ladder, RAW);

describe('the v2 latency default', () => {
  it('naively collapses the corpus p50 from 840 ms to 0', () => {
    expect(naiveP50(MEASURED, 'latencyMs')).toBe(840);
    expect(naiveP50(NAIVE, 'latencyMs')).toBe(0);
  });

  it('every naively lifted row still satisfies the version 3 shape, which is why nothing throws', () => {
    const expected = ladder.fieldsAt(3);
    for (const row of NAIVE.slice(0, 50)) {
      for (const field of expected) expect(row[field]).toBeDefined();
    }
  });

  it('keeps the measured p50 at 840 and puts the 6200 invented zeros in their own population', () => {
    const summary = summarize(LIFTED, 'latencyMs');
    expect(summary.measured?.n).toBe(3800);
    expect(summary.measured?.p50).toBe(840);
    expect(summary.filled?.n).toBe(6200);
    expect(summary.filled?.max).toBe(0);
    expect(summary.coverage).toBe(0.38);
  });

  it('names the migration that produced every one of those zeros', () => {
    const summary = summarize(LIFTED, 'latencyMs');
    expect(summary.fillSources).toHaveLength(1);
    expect(summary.fillSources[0]).toMatchObject({ version: 2, n: 6200 });
    expect(summary.fillSources[0]?.standsFor).toMatch(/no latency was recorded/);
  });

  it('blocks the mixed figure from reaching a report that claims to be measured', () => {
    expect(() => assertAllMeasured(LIFTED, ['latencyMs'], 'weekly p50 latency')).toThrow(
      /6200 of 10000 values are filled/,
    );
  });
});

describe('the v3 judgeVersion default', () => {
  it('naively grows a judge bucket holding 62 percent of history', () => {
    expect(naiveShare(NAIVE, 'judgeVersion', 'unknown')).toBe(0.62);
  });

  it('reports that bucket as synthetic and holds every share to the measured denominator', () => {
    const result = breakdown(LIFTED, 'judgeVersion');
    const unknown = result.buckets.find((bucket) => bucket.key === 'unknown');
    expect(unknown).toMatchObject({ measured: 0, filled: 6200, syntheticOnly: true });

    const judge4 = result.buckets.find((bucket) => bucket.key === 'judge-4');
    const judge5 = result.buckets.find((bucket) => bucket.key === 'judge-5');
    expect(judge4?.shareOfMeasured).toBe(0.5);
    expect(judge5?.shareOfMeasured).toBe(0.5);
    // The synthetic bucket cannot dilute the real ones, because it is not in
    // their denominator at all.
    expect((judge4?.shareOfMeasured ?? 0) + (judge5?.shareOfMeasured ?? 0)).toBe(1);
    expect(result.coverage).toBe(0.38);
  });
});

describe('the inverted refused default', () => {
  const ARCHIVED_ONLY_NAIVE = ARCHIVED.map(naiveLift);
  const ARCHIVED_ONLY_LIFTED = liftAll(ladder, ARCHIVED);

  it('naively reads as exactly 0.0 percent refusals before the migration date', () => {
    // This is the quietest failure of the three. It does not look like missing
    // data, it looks like a bug someone fixed.
    expect(naiveRate(ARCHIVED_ONLY_NAIVE, 'refused')).toBe(0);
  });

  it('returns no measured rate at all for that period, rather than zero', () => {
    const report = booleanRate(ARCHIVED_ONLY_LIFTED, 'refused');
    expect(report.measured).toBeNull();
    expect(report.filled?.n).toBe(6200);
    expect(report.fillSources[0]?.standsFor).toMatch(/not a recorded non-refusal/);
  });

  it('reports the real 4 percent rate over the period that actually recorded it', () => {
    const report = booleanRate(liftAll(ladder, MEASURED), 'refused');
    expect(report.measured?.rate).toBe(0.04);
    expect(report.coverage).toBe(1);
  });

  it('naively dilutes the real rate when the two periods are pooled', () => {
    expect(naiveRate(NAIVE, 'refused')).toBe(0.0152);
    expect(booleanRate(LIFTED, 'refused').measured?.rate).toBe(0.04);
  });
});

describe('the step change on the day the migration ran', () => {
  const BEFORE_RAW = [
    ...Array.from({ length: 201 }, (_, index) => ({
      schemaVersion: 2,
      runId: `pre-${index}`,
      model: 'm-1',
      passed: true,
      latencyMs: 840 + (index - 100),
    })),
    ...ARCHIVED,
  ];

  it('shows the whole jump when both periods are averaged naively', () => {
    expect(naiveP50(BEFORE_RAW.map(naiveLift), 'latencyMs')).toBe(0);
    expect(naiveP50(NAIVE, 'latencyMs')).toBe(0);
  });

  it('attributes the jump to composition rather than to the release that shipped that day', () => {
    const result = attributeStepChange({
      before: liftAll(ladder, BEFORE_RAW),
      after: liftAll(ladder, MEASURED),
      field: 'latencyMs',
      statistic: 'p50',
      tolerance: 5,
    });
    expect(result.verdict).toBe('fill-artifact');
    expect(result.measuredBefore).toBe(840);
    expect(result.measuredAfter).toBe(840);
    expect(result.measuredDelta).toBe(0);
    expect(result.naiveBefore).toBe(0);
    expect(result.naiveAfter).toBe(840);
    expect(result.attributedToFill).toBe(840);
    expect(result.note).toMatch(/change in composition/);
  });

  it('still finds a real regression underneath a coverage change', () => {
    const slower = MEASURED.map((row) => ({ ...row, latencyMs: row.latencyMs + 400 }));
    const result = attributeStepChange({
      before: liftAll(ladder, BEFORE_RAW),
      after: liftAll(ladder, slower),
      field: 'latencyMs',
      statistic: 'p50',
      tolerance: 5,
    });
    expect(result.measuredDelta).toBe(400);
    expect(result.verdict).toBe('mixed');
    expect(result.attributedToFill).toBe(840);
  });
});
