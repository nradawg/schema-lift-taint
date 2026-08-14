export { SchemaLiftError } from './errors.js';
export type { ErrorCode } from './errors.js';

export { buildLadder } from './ladder.js';
export type {
  AddOp,
  Controlling,
  DeriveOp,
  EarlyValuePolicy,
  FieldValue,
  FillSpec,
  Ladder,
  LadderSpec,
  MigrationOp,
  MigrationSpec,
  NullPolicy,
  RenameOp,
} from './ladder.js';

export { explainRow, filledFields, isFilled, lift, liftAll, toStorageRow } from './lift.js';
export type { LiftedRow, LiftOptions, Provenance, ProvenanceReason, ValueClass } from './lift.js';

export {
  assertAllMeasured,
  attributeStepChange,
  booleanRate,
  breakdown,
  describeSummary,
  summarize,
  unsafeCombine,
} from './aggregate.js';
export type {
  Breakdown,
  Bucket,
  CombinedNumber,
  CombineOptions,
  FillSource,
  NumericStats,
  RateReport,
  RateSlice,
  Statistic,
  StepChangeAttribution,
  StepChangeInput,
  StepChangeVerdict,
  Summary,
} from './aggregate.js';
