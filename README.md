# schema-lift-taint

Lift archived result rows across schema versions while keeping track of which values a system actually measured and which ones a migration invented.

```ts
import { buildLadder, liftAll, summarize, booleanRate } from 'schema-lift-taint';

const ladder = buildLadder({
  baseFields: ['runId', 'model', 'passed'],
  migrations: [
    {
      to: 2,
      label: 'add latency',
      ops: [{
        op: 'add',
        field: 'latencyMs',
        fillWith: { value: 0, standsFor: 'no latency was recorded before this migration ran' },
      }],
    },
    {
      to: 3,
      label: 'add judge metadata',
      ops: [
        { op: 'add', field: 'judgeVersion',
          fillWith: { value: 'unknown', standsFor: 'the judge that scored this row was never recorded' } },
        { op: 'add', field: 'refused',
          fillWith: { value: false, standsFor: 'no refusal flag existed before this migration ran' } },
      ],
    },
  ],
});

const rows = liftAll(ladder, corpus);   // 3800 rows written at v3, 6200 archived at v1

summarize(rows, 'latencyMs');
// measured: { n: 3800, p50: 840, ... }
// filled:   { n: 6200, p50: 0, max: 0 }
// coverage: 0.38
// fillSources: [{ version: 2, n: 6200, standsFor: 'no latency was recorded before this migration ran' }]

booleanRate(archivedRowsOnly, 'refused');
// measured: null        <- not 0.0, because nothing in this period recorded a refusal either way
// filled:   { n: 6200, trueCount: 0, rate: 0 }
```

## A total migration is a total function, and that is the problem

Migrations are written as total functions so that they cannot fail halfway through a table. Each one supplies a default for the field it introduces, and the default is chosen to be harmless: zero for a duration, `false` for a flag, `"unknown"` for a label. The migration runs, every row validates against the new schema, and the corpus is now uniform.

It is also now lying, and nothing in it says so.

Run the naive version over 3800 rows that recorded a latency and 6200 archived rows that predate the field:

```ts
function migrate(row) {
  return { latencyMs: 0, judgeVersion: 'unknown', refused: false, ...row, schemaVersion: 3 };
}
```

Three things happen, in descending order of how obvious they are.

**The corpus p50 latency goes from 840 ms to exactly 0.** Six thousand two hundred zeros sort below every real measurement, so the median lands inside them. The number is not approximately wrong, it is completely determined by rows that never had a latency.

**The per-judge breakdown grows a bucket holding 62 percent of history.** `judgeVersion: "unknown"` looks like a judge. It sits in the same list as `judge-4` and `judge-5`, it has a share, and it makes every real judge's share smaller by the same factor. Someone will eventually ask which judge `unknown` is.

**The refusal rate before the migration date reads as exactly 0.0 percent.** This one is the quietest, because it is not a missing-data shape. `refused: false` is a negative assertion: it says the model was asked and did not refuse. Six thousand two hundred of those in a row produce a clean flat zero on the left of the chart and a real 4 percent on the right, which looks exactly like a bug that somebody fixed.

Nothing throws. The rows round trip through storage cleanly. The only visible symptom is a step change on the day the migration ran, and a release shipped that day too.

## Presence at the declared version, not comparison against the default

The tempting fix is to check whether a value equals the default and call those filled. That is wrong in both directions. A cache hit really does take 0 ms, and a real refusal flag really is `false` most of the time, so the check throws away measurements. Meanwhile a migration whose default is `-1` marks nothing at all, because no measurement equals it.

The signal is not the value, it is whether the field existed yet. Every row carries the schema version its writer used, and the ladder knows the exact field set at each version. So the rule is:

- a field in the row that its declared version already had is **measured**, whatever its value,
- a field the row does not have because its version predates the field is **filled** by the migration that introduces it, and it carries that migration's version and its `standsFor` sentence forever after.

That makes the version stamp load bearing, so `lift` will not proceed without one. It will not infer the version from the field set either, because a version 1 row and a version 3 row that lost two keys in transit are the same object.

The same reasoning produces two refusals that a permissive implementation would skip:

**A row missing a field its own version already declared.** A version 2 row with no `latencyMs` could be a bad version stamp or a dropped key. Filling it here would mark it measured, because a row is trusted to contain what its own version declares. Restamping it at version 1 is a real fix and the library says so; guessing is not.

**A row carrying a field from the future.** A version 1 row with `latencyMs: 840` is either a genuine measurement from a writer that ran ahead of the schema or a backfill someone applied by hand, and the row does not record which. `earlyValues` on the add operation is where you say which one it was, and there is no default because both answers are common and one of them is wrong. When you say `filled`, the value is kept rather than replaced: the ladder's claim is about the value's class, not a reason to destroy data.

## standsFor is required

`fillWith` will not accept a bare value. Every default needs a sentence saying what it stands in for, and an empty one is a build error rather than a warning.

Writing `default: 0` takes two seconds and reads as a fact. Writing `"no latency was recorded before this migration ran"` forces the author to notice, while writing it, that the number is not a measurement. The sentence then travels with the value: it is in the provenance entry, in `summarize().fillSources`, in the disclosure attached to any combined figure, and in the exception thrown when someone tries to publish the number as an observation.

## Derived values are as synthetic as their worst input

A migration that computes `totalTokens` from `inputTokens` and `outputTokens` produces a value that looks computed, and computed reads as real. But `100 + 0` where the zero was invented is arithmetic over a placeholder, and the result is exactly as synthetic as its worst input no matter how much real data went in alongside it.

A `derive` operation declares its sources. If all of them are measured the result is measured. If any one of them is filled the result is filled, the taint propagates to anything derived from it in turn, and the `standsFor` sentence names which input was responsible.

Renames get the same treatment for the same reason. Renaming `latencyMs` to `durationMs` moves the provenance with the value, because a rename that resets provenance is the second cheapest way to launder a filled value: the new name has no history, so it reads as freshly written.

## The aggregates have no mixed number to return

`summarize` does not report a p50. It reports a p50 over the measured values, a separate p50 over the filled values, the coverage between them, and the list of migrations that produced the filled ones. There is no field on the result holding the combined figure, because that figure is the artifact: it moves whenever the proportion of archived rows moves, independently of anything the system did.

`breakdown` counts each bucket's measured and filled rows separately and takes every share over the measured denominator. The `unknown` judge bucket comes back with `measured: 0`, `filled: 6200` and `syntheticOnly: true`, and the two real judges still read 50 percent each, because the synthetic bucket is not in their denominator at all.

`booleanRate` returns `measured: null` when nothing in the corpus measured the field. Null and zero are different claims. Zero says it never happened; null says nobody was watching. Collapsing the second into the first is what turns a schema gap into a fictional bug fix.

When you genuinely need the mixed number, `unsafeCombine` will produce it, and it requires a written reason:

```ts
unsafeCombine(summary, { because: 'total wall clock across the fleet, not a per-request latency' });
// { basis: 'mixed', n: 10000, measuredN: 3800, filledN: 6200, mean: 319.2,
//   disclosure: 'This figure for "latencyMs" mixes 3800 measured values with 6200 values that no
//                measurement produced: 6200 from version 2 (no latency was recorded before this
//                migration ran). It will move whenever the proportion of filled rows moves,
//                independently of anything the system actually did. Combined because: ...' }
```

The reason is not paperwork. It is carried on the result and rendered next to the figure, so the number arrives with its own footnote. `unsafeCombine` also refuses when every value is already measured, because routing clean data through it teaches call sites to reach for it by habit, and then it is still there on the day the data stops being clean.

## Attributing the step change

The step change is the symptom everyone actually sees, and the day it appears there is always a release to blame it on. `attributeStepChange` separates the two explanations by comparing the measured populations on both sides, which is the only comparison that holds fill composition constant.

```ts
attributeStepChange({ before, after, field: 'latencyMs', statistic: 'p50', tolerance: 5 });
// measuredBefore: 840, measuredAfter: 840, measuredDelta: 0
// naiveBefore: 0, naiveAfter: 840, naiveDelta: 840
// attributedToFill: 840
// verdict: 'fill-artifact'
```

The verdict is `fill-artifact` when the measured statistic held still while the naive one jumped, `real-change` when composition explains almost none of the movement, `mixed` when both moved, and `undecidable` when one of the two periods has no measurements at all. `undecidable` is a real answer: if every latency in the earlier period was invented, there is no honest comparison to make and the function says so instead of returning a number.

`tolerance` is required and has no default. How much movement counts as real depends on the metric's units and variance, and a default there would be this module quietly choosing your significance level, which is the same category of mistake as a migration quietly choosing your latency.

## Persistence and the sidecar

`toStorageRow` writes the provenance map alongside the fields, always, including for rows where every value is measured. A sidecar that only appears on interesting rows teaches readers that its absence means nothing to see, and the day a serialiser drops it is the day a corpus of filled values reads as fully measured.

Reading it back is checked rather than trusted. The sidecar's version must match the row's stamp, it must have exactly one entry per field with none left over, and its class must agree with its reason: an entry claiming `class: "measured"` with `reason: "migration-default"` is rejected, because a filled value relabelled as measured is precisely the corruption this library exists to catch and it does not become acceptable by arriving in a well formed record.

## Command line check for CI

For a ladder with only `add` and `rename` ops, kept as JSON, and a JSONL export of rows:

```bash
npx schema-lift-taint coverage --ladder ladder.json --rows results.jsonl --field latencyMs --min-coverage 0.9
```

It prints measured and filled counts and coverage per field as JSON. Exit code 0 means ok, 1 means a field is under `--min-coverage`, and 2 means bad usage or input. Any line that is not JSON, or that `lift` refuses, is reported as `file:line: reason` and no coverage is printed, because a figure over the rows that happened to parse is the same kind of quiet lie. Without `--field` every field at the head version is checked. A `derive` op needs a function, so a ladder with one must be built in code.

## Known limitations

**A lifted row persisted without its sidecar is unrecoverable.** If the provenance map is stripped, the plain row is a valid head-version row and reads as fully measured. Nothing in the values can distinguish it, which is the whole premise of the library, so there is no repair path. Persist with `toStorageRow`, or keep the provenance in a side table keyed by row id, and re-lift from the archived original if you lose it.

**Provenance is per field, not per byte.** A field holding an object is one unit: if any part of it was synthesised, mark the field, because this library does not walk into values. Project the parts you aggregate on into their own fields.

**Coverage is the only quality signal.** A field can be entirely measured and still be measured badly. This library says where a value came from, not whether the instrument was calibrated.

**Aggregates hold their inputs in memory.** `summarize` keeps the sorted measured and filled series on the result so callers can compute quantiles it did not pick. That is fine for the corpus sizes evals produce and wrong for a streaming aggregation over a very large table.

**The ladder is linear.** One chain of consecutive integer versions, no branches and no merges. Two teams that migrated the same corpus independently produce two ladders, and reconciling them is out of scope.

**Nothing here dates a migration.** The library knows which version filled a value, not when that version ran. Splitting a corpus into a before period and an after period for `attributeStepChange` is your query's job.

## Test

```bash
npm install
npm test   # 132 tests: ladder validation, lifting, taint propagation, sidecar tampering, the CLI,
           # and the naive migration reproduced end to end so its failures are visible
```

`test/naive.test.ts` runs the obvious implementation over the same 10000 rows and asserts the bad numbers: p50 0 instead of 840, a 62 percent `unknown` judge bucket, and a 0.0 percent refusal rate before the migration date.

## License

MIT
