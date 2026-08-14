import { list, refuse } from './errors.js';

/**
 * Field values are typed `unknown` on purpose.
 *
 * WHY: this library has no opinion about what a result row holds. It only
 * tracks where each value came from. Narrowing the value type would force a
 * JSON validator into the middle of a provenance library, and every aggregate
 * already narrows at the point where the value's type actually matters
 * (numeric summaries, boolean rates, group-by keys), where it can produce a
 * far more specific error than a generic schema check would.
 */
export type FieldValue = unknown;

/**
 * What to do when a row stamped at an older version already carries a value
 * for a field that a later migration is supposed to introduce.
 *
 * There is no safe default here, so the default is `refuse`. A value that
 * arrived early is either a genuine measurement from a forward-compatible
 * writer or a backfill someone ran by hand, and nothing in the row says which.
 */
export type EarlyValuePolicy = 'refuse' | 'measured' | 'filled';

/**
 * What an explicit `null` means for a field. `measured` says the null is a
 * real recorded outcome. `missing` says the value was never captured, which
 * makes it a candidate for filling.
 */
export type NullPolicy = 'measured' | 'missing';

export interface FillSpec {
  readonly value: FieldValue;
  /**
   * A sentence describing what this value stands in for. Required, and
   * required to be non-empty.
   *
   * WHY: writing `default: 0` takes two seconds and reads as a fact. Writing
   * "no latency was recorded before the March release" forces the author to
   * notice that the number is not a measurement, and it gives every downstream
   * error and report a sentence to quote instead of a bare literal.
   */
  readonly standsFor: string;
}

export interface AddOp {
  readonly op: 'add';
  readonly field: string;
  readonly fillWith: FillSpec;
  readonly earlyValues?: EarlyValuePolicy;
  readonly nullMeans?: NullPolicy;
}

export interface DeriveOp {
  readonly op: 'derive';
  readonly field: string;
  readonly from: readonly string[];
  readonly compute: (sources: Record<string, FieldValue>) => FieldValue;
}

export interface RenameOp {
  readonly op: 'rename';
  readonly from: string;
  readonly to: string;
}

export type MigrationOp = AddOp | DeriveOp | RenameOp;

export interface MigrationSpec {
  /** The version this migration produces. Migrations run in ascending order. */
  readonly to: number;
  readonly label?: string;
  readonly ops: readonly MigrationOp[];
}

export interface LadderSpec {
  readonly baseVersion?: number;
  readonly baseFields: readonly string[];
  readonly migrations: readonly MigrationSpec[];
  readonly versionField?: string;
  readonly provenanceField?: string;
  /** Fallback null policy for fields with no per-field policy, including base fields. */
  readonly nullMeans?: NullPolicy;
}

/** The add operation that governs a field at a given version, plus where it ran. */
export interface Controlling {
  readonly op: AddOp;
  readonly version: number;
}

export interface Ladder {
  readonly baseVersion: number;
  readonly headVersion: number;
  readonly versionField: string;
  readonly provenanceField: string;
  readonly nullMeans: NullPolicy | null;
  readonly migrations: readonly MigrationSpec[];
  /** Field names present at a version, in the order they came into existence. */
  fieldsAt(version: number): readonly string[];
  hasVersion(version: number): boolean;
  /** True if the name is a field at any version on the ladder. */
  everHasField(field: string): boolean;
  /** The earliest version at which this field name exists, or null. */
  firstVersionWith(field: string): number | null;
  /** The add operation that introduced this field, tracked across renames. */
  controllingAdd(version: number, field: string): Controlling | null;
  migrationTo(version: number): MigrationSpec;
  labelFor(version: number): string;
}

const DEFAULT_VERSION_FIELD = 'schemaVersion';
const DEFAULT_PROVENANCE_FIELD = '__provenance';

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function buildLadder(spec: LadderSpec): Ladder {
  const baseVersion = spec.baseVersion ?? 1;
  const versionField = spec.versionField ?? DEFAULT_VERSION_FIELD;
  const provenanceField = spec.provenanceField ?? DEFAULT_PROVENANCE_FIELD;

  if (!isPositiveInteger(baseVersion)) {
    refuse(
      'LADDER_INVALID',
      `The ladder's baseVersion must be a positive integer, but it is ${String(spec.baseVersion)}. ` +
        `Version numbers order the migrations and are compared against the version stamped on every row, ` +
        `so a fractional or negative base makes both of those comparisons meaningless. ` +
        `Set baseVersion to the integer version of your oldest archived rows, usually 1.`,
    );
  }
  if (versionField === provenanceField) {
    refuse(
      'LADDER_INVALID',
      `The ladder uses "${versionField}" for both versionField and provenanceField. ` +
        `One key cannot hold both the row's version stamp and its provenance sidecar, ` +
        `and a row written that way would lose one of them. Give the two settings different names.`,
    );
  }

  const reserved = new Set([versionField, provenanceField]);

  if (spec.baseFields.length === 0) {
    refuse(
      'LADDER_INVALID',
      `The ladder declares no baseFields. Every field on the ladder has to be introduced somewhere, ` +
        `and a field that appears in rows without ever being declared cannot be classified as measured ` +
        `or filled. List the fields your oldest rows actually carry in baseFields.`,
    );
  }

  // The value is the add operation that governs the field, or null for base
  // fields which were never introduced by a migration. Renames move the entry,
  // which is how the null policy and the early-value policy survive a rename.
  const state = new Map<string, Controlling | null>();
  for (const field of spec.baseFields) {
    if (typeof field !== 'string' || field.length === 0) {
      refuse(
        'LADDER_INVALID',
        `A baseFields entry is ${String(field)}, which is not a usable field name. ` +
          `Field names index into row objects and into the provenance map, so an empty or non-string ` +
          `name would silently collide with other entries. Use the exact key as it appears in your rows.`,
      );
    }
    if (reserved.has(field)) {
      refuse(
        'LADDER_INVALID',
        `The base field "${field}" collides with the ladder's ${field === versionField ? 'versionField' : 'provenanceField'}. ` +
          `Those two keys are stripped from a row before its data fields are read, so a data field with ` +
          `the same name would vanish during lifting. Rename the data field, or configure a different ` +
          `versionField or provenanceField on the ladder.`,
      );
    }
    if (state.has(field)) {
      refuse(
        'LADDER_INVALID',
        `The base field "${field}" is listed twice in baseFields. Duplicate declarations make the field ` +
          `set ambiguous about how many fields a base row is meant to carry, and the shape check that ` +
          `catches wrongly stamped rows depends on that count. Remove the duplicate.`,
      );
    }
    state.set(field, null);
  }

  const fieldSets = new Map<number, Map<string, Controlling | null>>();
  const migrationByVersion = new Map<number, MigrationSpec>();
  const firstSeen = new Map<string, number>();
  for (const field of state.keys()) firstSeen.set(field, baseVersion);
  fieldSets.set(baseVersion, new Map(state));

  const migrations = [...spec.migrations];
  let expected = baseVersion + 1;
  for (const migration of migrations) {
    if (!isPositiveInteger(migration.to)) {
      refuse(
        'LADDER_INVALID',
        `A migration declares to = ${String(migration.to)}, which is not a positive integer. ` +
          `The lift walks version by version from a row's stamp up to the target, so a non-integer step ` +
          `would either loop forever or skip the migration entirely. Use consecutive integers.`,
      );
    }
    if (migration.to !== expected) {
      refuse(
        'LADDER_INVALID',
        `Migrations must be consecutive and ascending. Expected the next migration to produce version ` +
          `${expected} but found one producing version ${migration.to}. A gap means archived rows stamped ` +
          `at the missing version can never be lifted, and a repeat means two migrations claim the same ` +
          `step. Order the migrations by their "to" version and fill in the gap.`,
      );
    }
    if (migration.ops.length === 0) {
      refuse(
        'LADDER_INVALID',
        `The migration producing version ${migration.to} has no operations. An empty migration changes ` +
          `nothing but still forces every row to be restamped, which makes a version bump that carries ` +
          `no information and hides the versions that do. Remove it, or give it the operation it is missing.`,
      );
    }

    for (const op of migration.ops) {
      applyOpToLadderState(op, state, migration.to, reserved, firstSeen);
    }

    migrationByVersion.set(migration.to, migration);
    fieldSets.set(migration.to, new Map(state));
    expected += 1;
  }

  const headVersion = expected - 1;

  return {
    baseVersion,
    headVersion,
    versionField,
    provenanceField,
    nullMeans: spec.nullMeans ?? null,
    migrations,
    fieldsAt(version: number): readonly string[] {
      const set = fieldSets.get(version);
      if (set === undefined) {
        refuse(
          'ROW_VERSION_INVALID',
          `Version ${version} is not on this ladder, which covers versions ${baseVersion} through ${headVersion}. ` +
            `Add the migrations that reach ${version}, or ask for a version inside that range.`,
        );
      }
      return [...set.keys()];
    },
    hasVersion(version: number): boolean {
      return fieldSets.has(version);
    },
    everHasField(field: string): boolean {
      return firstSeen.has(field);
    },
    firstVersionWith(field: string): number | null {
      return firstSeen.get(field) ?? null;
    },
    controllingAdd(version: number, field: string): Controlling | null {
      const set = fieldSets.get(version);
      if (set === undefined) return null;
      return set.get(field) ?? null;
    },
    migrationTo(version: number): MigrationSpec {
      const migration = migrationByVersion.get(version);
      if (migration === undefined) {
        refuse(
          'ROW_VERSION_INVALID',
          `No migration on this ladder produces version ${version}. The ladder runs from ${baseVersion} ` +
            `to ${headVersion}, and version ${baseVersion} is the base rather than the output of a migration.`,
        );
      }
      return migration;
    },
    labelFor(version: number): string {
      const migration = migrationByVersion.get(version);
      if (migration === undefined) return `version ${version}`;
      return migration.label !== undefined && migration.label.length > 0
        ? `${migration.label} (version ${version})`
        : `version ${version}`;
    },
  };
}

function applyOpToLadderState(
  op: MigrationOp,
  state: Map<string, Controlling | null>,
  version: number,
  reserved: ReadonlySet<string>,
  firstSeen: Map<string, number>,
): void {
  if (op.op === 'add') {
    guardName(op.field, version, reserved);
    if (state.has(op.field)) {
      refuse(
        'LADDER_INVALID',
        `The migration producing version ${version} adds the field "${op.field}", but that field already ` +
          `exists at version ${version - 1}. Adding it again would overwrite real measurements with the ` +
          `migration's default and mark them as filled, which discards data. If the intent is to change ` +
          `the meaning of the field, rename the old one first so both histories stay separable.`,
      );
    }
    const standsFor = typeof op.fillWith.standsFor === 'string' ? op.fillWith.standsFor.trim() : '';
    if (standsFor.length === 0) {
      refuse(
        'LADDER_INVALID',
        `The migration producing version ${version} adds "${op.field}" without a fillWith.standsFor sentence. ` +
          `Every value this migration writes into an archived row is a placeholder, not a measurement, and ` +
          `standsFor is the sentence that says so wherever the value surfaces. Write what the default stands ` +
          `in for, for example "no latency was recorded before this migration ran".`,
      );
    }
    if (op.earlyValues !== undefined && !['refuse', 'measured', 'filled'].includes(op.earlyValues)) {
      refuse(
        'LADDER_INVALID',
        `The add operation for "${op.field}" at version ${version} sets earlyValues to ${String(op.earlyValues)}, ` +
          `which is not one of refuse, measured or filled. Leave it unset to refuse early values, which is ` +
          `the only choice that cannot silently mislabel one.`,
      );
    }
    if (op.nullMeans !== undefined && !['measured', 'missing'].includes(op.nullMeans)) {
      refuse(
        'LADDER_INVALID',
        `The add operation for "${op.field}" at version ${version} sets nullMeans to ${String(op.nullMeans)}, ` +
          `which is not one of measured or missing. Say whether a stored null is a recorded outcome or an ` +
          `absent one, because the two classify differently and nothing else in the row distinguishes them.`,
      );
    }
    state.set(op.field, { op, version });
    if (!firstSeen.has(op.field)) firstSeen.set(op.field, version);
    return;
  }

  if (op.op === 'derive') {
    guardName(op.field, version, reserved);
    if (state.has(op.field)) {
      refuse(
        'LADDER_INVALID',
        `The migration producing version ${version} derives "${op.field}", but a field with that name already ` +
          `exists at version ${version - 1}. Deriving over it would replace whatever those rows measured with ` +
          `a computed value, and the original would not be recoverable. Derive into a new name.`,
      );
    }
    if (op.from.length === 0) {
      refuse(
        'LADDER_INVALID',
        `The derive operation for "${op.field}" at version ${version} lists no source fields. The source list ` +
          `is what carries taint: a derived value is only a measurement if every input to it was measured. ` +
          `A derivation with no declared inputs cannot be classified at all. List the fields compute() reads.`,
      );
    }
    for (const source of op.from) {
      if (!state.has(source)) {
        refuse(
          'LADDER_INVALID',
          `The derive operation for "${op.field}" at version ${version} reads "${source}", which does not exist ` +
            `at that point on the ladder. Fields present there are ${list([...state.keys()])}. Add or rename ` +
            `"${source}" in an earlier operation, or correct the source list.`,
        );
      }
    }
    state.set(op.field, null);
    if (!firstSeen.has(op.field)) firstSeen.set(op.field, version);
    return;
  }

  guardName(op.to, version, reserved);
  if (!state.has(op.from)) {
    refuse(
      'LADDER_INVALID',
      `The migration producing version ${version} renames "${op.from}", which does not exist at version ` +
        `${version - 1}. Fields present there are ${list([...state.keys()])}. Renaming a field that is not ` +
        `there would create it out of nothing, with no provenance attached to the value.`,
    );
  }
  if (state.has(op.to)) {
    refuse(
      'LADDER_INVALID',
      `The migration producing version ${version} renames "${op.from}" to "${op.to}", but "${op.to}" already ` +
        `exists. The rename would overwrite it, and the overwritten values would keep the provenance of the ` +
        `field they replaced. Drop or rename the existing "${op.to}" first.`,
    );
  }
  const controlling = state.get(op.from) ?? null;
  state.delete(op.from);
  // WHY: the entry moves rather than resetting to null. The null policy and the
  // early-value policy belong to the value, not to the string it is keyed by,
  // and a rename is exactly where a naive implementation drops both.
  state.set(op.to, controlling);
  if (!firstSeen.has(op.to)) firstSeen.set(op.to, version);
}

function guardName(field: string, version: number, reserved: ReadonlySet<string>): void {
  if (typeof field !== 'string' || field.length === 0) {
    refuse(
      'LADDER_INVALID',
      `The migration producing version ${version} names a field ${String(field)}, which is not a usable ` +
        `field name. Field names index into row objects and into the provenance map, so an empty or ` +
        `non-string name would collide with other entries instead of failing loudly.`,
    );
  }
  if (reserved.has(field)) {
    refuse(
      'LADDER_INVALID',
      `The migration producing version ${version} names a field "${field}", which is the ladder's version ` +
        `or provenance key. Those keys are stripped before a row's data fields are read, so a data field ` +
        `with that name would disappear during lifting. Pick another name, or configure the ladder to use ` +
        `different reserved keys.`,
    );
  }
}
