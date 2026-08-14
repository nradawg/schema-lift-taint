import { describe, expect, it } from 'vitest';
import {
  SchemaLiftError,
  assertAllMeasured,
  attributeStepChange,
  booleanRate,
  breakdown,
  buildLadder,
  describeSummary,
  lift,
  liftAll,
  summarize,
  unsafeCombine,
} from '../src/index.js';
import { LATENCY_STANDS_FOR, evalLadder, v1Row, v3Row } from './fixtures.js';

const ladder = evalLadder();

function corpus(measured: readonly number[], archived: number): ReturnType<typeof liftAll> {
  const rows = [
    ...measured.map((latency, index) => v3Row(`m${index}`, latency)),
    ...Array.from({ length: archived }, (_, index) => v1Row(`a${index}`)),
  ];
  return liftAll(ladder, rows);
}

describe('summarize', () => {
  it('keeps measured and filled values in separate populations', () => {
    const summary = summarize(corpus([100, 200, 300], 2), 'latencyMs');
    expect(summary.measured?.n).toBe(3);
    expect(summary.measured?.p50).toBe(200);
    expect(summary.filled?.n).toBe(2);
    expect(summary.filled?.p50).toBe(0);
  });

  it('reports coverage as the measured share of the corpus', () => {
    expect(summarize(corpus([100, 200], 6), 'latencyMs').coverage).toBe(0.25);
  });

  it('interpolates quantiles over the measured values only', () => {
    const summary = summarize(corpus([10, 20, 30, 40], 100), 'latencyMs');
    expect(summary.measured?.p50).toBe(25);
    expect(summary.measured?.min).toBe(10);
    expect(summary.measured?.max).toBe(40);
    expect(summary.measured?.mean).toBe(25);
  });

  it('groups fill sources by migration with counts', () => {
    const summary = summarize(corpus([100], 4), 'latencyMs');
    expect(summary.fillSources).toEqual([
      { version: 2, reason: 'migration-default', standsFor: LATENCY_STANDS_FOR, n: 4 },
    ]);
  });

  it('returns a null measured slice when every value was filled', () => {
    const summary = summarize(corpus([], 5), 'latencyMs');
    expect(summary.measured).toBeNull();
    expect(summary.coverage).toBe(0);
  });

  it('refuses an empty row set', () => {
    expect(() => summarize([], 'latencyMs')).toThrow(/empty set of rows/);
  });

  it('refuses rows sitting at different versions', () => {
    const mixed = [lift(ladder, v1Row('a'), { to: 2 }), lift(ladder, v1Row('b'), { to: 3 })];
    expect(() => summarize(mixed, 'latencyMs')).toThrow(/at versions 2 and 3/);
  });

  it('refuses a field that is not on the rows', () => {
    expect(() => summarize(corpus([1], 1), 'nope')).toThrow(/has no field "nope"/);
  });

  it('refuses a non numeric field', () => {
    expect(() => summarize(corpus([1], 1), 'judgeVersion')).toThrow(/not finite numbers/);
  });

  it('refuses a field whose numbers include NaN', () => {
    const rows = liftAll(ladder, [v3Row('a', Number.NaN), v3Row('b', 10)]);
    expect(() => summarize(rows, 'latencyMs')).toThrow(/not finite numbers/);
  });

  it('describes a mixed summary in one sentence naming the coverage', () => {
    const text = describeSummary(summarize(corpus([100, 200], 2), 'latencyMs'));
    expect(text).toMatch(/2 further values were filled and are excluded/);
  });

  it('describes a fully synthetic field without inventing a statistic', () => {
    expect(describeSummary(summarize(corpus([], 3), 'latencyMs'))).toMatch(/no measured values at all/);
  });
});

describe('unsafeCombine', () => {
  it('refuses without a written reason', () => {
    const summary = summarize(corpus([100, 200], 2), 'latencyMs');
    expect(() => unsafeCombine(summary, { because: '   ' })).toThrow(/needs a "because" sentence/);
  });

  it('refuses when there is nothing synthetic to disclose', () => {
    const summary = summarize(liftAll(ladder, [v3Row('a', 100)]), 'latencyMs');
    expect(() => unsafeCombine(summary, { because: 'capacity forecast' })).toThrow(
      /every value is measured/,
    );
  });

  it('produces the mixed number with a disclosure that names the fill source', () => {
    const summary = summarize(corpus([100, 300], 2), 'latencyMs');
    const combined = unsafeCombine(summary, { because: 'total wall clock, not a per-request latency' });
    expect(combined.basis).toBe('mixed');
    expect(combined.n).toBe(4);
    expect(combined.measuredN).toBe(2);
    expect(combined.filledN).toBe(2);
    expect(combined.mean).toBe(100);
    expect(combined.disclosure).toMatch(/2 values that no measurement produced/);
    expect(combined.disclosure).toMatch(/total wall clock/);
  });
});

describe('booleanRate', () => {
  it('returns a null measured slice rather than a rate of zero when nothing was measured', () => {
    // The naive version reports 0.0 percent here, which reads as "refusals never
    // happened" instead of "refusals were never recorded".
    const report = booleanRate(corpus([], 10), 'refused');
    expect(report.measured).toBeNull();
    expect(report.filled).toMatchObject({ n: 10, trueCount: 0, rate: 0 });
    expect(report.coverage).toBe(0);
  });

  it('computes the real rate over the measured population', () => {
    const rows = liftAll(ladder, [
      v3Row('a', 10, 'judge-4', true),
      v3Row('b', 10, 'judge-4', false),
      v3Row('c', 10, 'judge-4', false),
      v3Row('d', 10, 'judge-4', false),
      ...Array.from({ length: 96 }, (_, index) => v1Row(`old${index}`)),
    ]);
    const report = booleanRate(rows, 'refused');
    expect(report.measured).toMatchObject({ n: 4, trueCount: 1, rate: 0.25 });
    expect(report.filled?.n).toBe(96);
    expect(report.coverage).toBe(0.04);
  });

  it('names the migration responsible for the filled slice', () => {
    const report = booleanRate(corpus([], 3), 'refused');
    expect(report.fillSources[0]).toMatchObject({ version: 3, n: 3 });
  });

  it('refuses a field that is not boolean', () => {
    expect(() => booleanRate(corpus([1], 1), 'latencyMs')).toThrow(/not booleans/);
  });

  it('refuses to coerce truthiness', () => {
    const loose = buildLadder({
      baseFields: ['flag'],
      migrations: [],
      nullMeans: 'measured',
    });
    const rows = liftAll(loose, [{ schemaVersion: 1, flag: null }]);
    expect(() => booleanRate(rows, 'flag')).toThrow(/Coercing truthiness/);
  });
});

describe('breakdown', () => {
  it('separates measured and filled counts per bucket', () => {
    const rows = liftAll(ladder, [
      v3Row('a', 10, 'judge-4'),
      v3Row('b', 10, 'judge-4'),
      v3Row('c', 10, 'judge-5'),
      ...Array.from({ length: 5 }, (_, index) => v1Row(`old${index}`)),
    ]);
    const result = breakdown(rows, 'judgeVersion');
    const unknown = result.buckets.find((bucket) => bucket.key === 'unknown');
    expect(unknown).toMatchObject({ measured: 0, filled: 5, syntheticOnly: true, shareOfMeasured: 0 });
    const judge4 = result.buckets.find((bucket) => bucket.key === 'judge-4');
    expect(judge4).toMatchObject({ measured: 2, filled: 0, syntheticOnly: false });
  });

  it('takes shares over the measured denominator so a synthetic bucket cannot dilute the rest', () => {
    const rows = liftAll(ladder, [
      v3Row('a', 10, 'judge-4'),
      v3Row('b', 10, 'judge-5'),
      ...Array.from({ length: 98 }, (_, index) => v1Row(`old${index}`)),
    ]);
    const result = breakdown(rows, 'judgeVersion');
    const judge4 = result.buckets.find((bucket) => bucket.key === 'judge-4');
    expect(judge4?.shareOfMeasured).toBe(0.5);
    expect(result.coverage).toBe(0.02);
  });

  it('returns null shares when there is no measured population at all', () => {
    const result = breakdown(corpus([], 4), 'judgeVersion');
    expect(result.buckets[0]?.shareOfMeasured).toBeNull();
    expect(result.measuredTotal).toBe(0);
  });

  it('buckets booleans and nulls by their scalar value', () => {
    const loose = buildLadder({ baseFields: ['flag'], migrations: [], nullMeans: 'measured' });
    const rows = liftAll(loose, [
      { schemaVersion: 1, flag: true },
      { schemaVersion: 1, flag: null },
    ]);
    expect(breakdown(rows, 'flag').buckets.map((bucket) => bucket.key).sort()).toEqual(['null', 'true']);
  });

  it('refuses to group by an object valued field', () => {
    const loose = buildLadder({ baseFields: ['meta'], migrations: [] });
    const rows = liftAll(loose, [{ schemaVersion: 1, meta: { a: 1 } }]);
    expect(() => breakdown(rows, 'meta')).toThrow(/object or an array/);
  });
});

describe('attributeStepChange', () => {
  it('calls a step change a fill artifact when the measured statistic did not move', () => {
    const before = corpus([800, 840, 880], 200);
    const after = corpus([800, 840, 880], 0);
    const result = attributeStepChange({ before, after, field: 'latencyMs', tolerance: 5 });
    expect(result.verdict).toBe('fill-artifact');
    expect(result.measuredDelta).toBe(0);
    expect(result.naiveBefore).toBe(0);
    expect(result.naiveAfter).toBe(840);
    expect(result.note).toMatch(/attributing this to the release that shipped that day would be wrong/);
  });

  it('calls a step change real when coverage is unchanged', () => {
    const before = corpus([800, 840, 880], 0);
    const after = corpus([1200, 1240, 1280], 0);
    const result = attributeStepChange({ before, after, field: 'latencyMs', tolerance: 5 });
    expect(result.verdict).toBe('real-change');
    expect(result.measuredDelta).toBe(400);
    expect(result.attributedToFill).toBe(0);
  });

  it('refuses to decide when one period has no measurements', () => {
    const result = attributeStepChange({
      before: corpus([], 500),
      after: corpus([800, 840, 880], 0),
      field: 'latencyMs',
      tolerance: 5,
    });
    expect(result.verdict).toBe('undecidable');
    expect(result.measuredDelta).toBeNull();
    expect(result.note).toMatch(/the earlier period/);
  });

  it('calls it mixed when both the measurements and the composition moved', () => {
    const before = corpus([800, 840, 880], 3);
    const after = corpus([1200, 1240, 1280], 0);
    const result = attributeStepChange({ before, after, field: 'latencyMs', tolerance: 5 });
    expect(result.verdict).toBe('mixed');
    expect(result.attributedToFill).not.toBe(0);
  });

  it('honours the requested statistic', () => {
    const before = corpus([100, 200, 900], 0);
    const after = corpus([100, 200, 900], 0);
    const result = attributeStepChange({
      before,
      after,
      field: 'latencyMs',
      statistic: 'mean',
      tolerance: 0,
    });
    expect(result.statistic).toBe('mean');
    expect(result.measuredBefore).toBe(400);
  });

  it('refuses a negative tolerance', () => {
    expect(() =>
      attributeStepChange({
        before: corpus([1], 1),
        after: corpus([1], 1),
        field: 'latencyMs',
        tolerance: -1,
      }),
    ).toThrow(/finite, non-negative tolerance/);
  });

  it('refuses a missing tolerance rather than picking one', () => {
    expect(() =>
      attributeStepChange({
        before: corpus([1], 1),
        after: corpus([1], 1),
        field: 'latencyMs',
        tolerance: undefined as never,
      }),
    ).toThrow(/finite, non-negative tolerance/);
  });
});

describe('assertAllMeasured', () => {
  it('passes when every value in the named fields was measured', () => {
    expect(() =>
      assertAllMeasured(liftAll(ladder, [v3Row('a', 100)]), ['latencyMs', 'refused'], 'latency SLO'),
    ).not.toThrow();
  });

  it('throws naming the field, the counts and what the fill stands for', () => {
    try {
      assertAllMeasured(corpus([100], 3), ['latencyMs'], 'weekly latency SLO');
      expect.unreachable('assertAllMeasured should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaLiftError);
      expect((error as SchemaLiftError).code).toBe('SYNTHETIC_VALUES_PRESENT');
      expect((error as SchemaLiftError).message).toMatch(/weekly latency SLO/);
      expect((error as SchemaLiftError).message).toMatch(/3 of 4 values are filled/);
      expect((error as SchemaLiftError).message).toMatch(new RegExp(LATENCY_STANDS_FOR));
    }
  });

  it('refuses an empty context label', () => {
    expect(() => assertAllMeasured(corpus([100], 1), ['latencyMs'], '  ')).toThrow(
      /needs a context string/,
    );
  });

  it('refuses an empty field list rather than passing vacuously', () => {
    expect(() => assertAllMeasured(corpus([100], 1), [], 'weekly SLO')).toThrow(/no field names to check/);
  });

  it('checks every named field, not just the first', () => {
    expect(() => assertAllMeasured(corpus([100], 2), ['runId', 'refused'], 'judge report')).toThrow(
      /"refused": 2 of 3 values are filled/,
    );
  });
});
