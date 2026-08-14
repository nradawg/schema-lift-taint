import { list, refuse, show, type ErrorCode } from './errors.js';
import type { Controlling, FieldValue, Ladder, MigrationOp } from './ladder.js';

/**
 * Two classes, and only two, because that is the distinction every aggregate
 * has to respect. A value was either observed by the system that produced the
 * row, or it was supplied afterwards by something that never saw the event.
 */
export type ValueClass = 'measured' | 'filled';

export type ProvenanceReason =
  /** Present in the row as written, at the version the writer stamped. */
  | 'written'
  /** Supplied by a migration's fillWith, standing in for a value nobody recorded. */
  | 'migration-default'
  /** Computed from sources that were all measured. */
  | 'derived-clean'
  /** Computed from at least one filled source, so the result is filled too. */
  | 'derived-tainted'
  /** Present in a row stamped before the field was introduced, classified by policy. */
  | 'early-value';

export interface Provenance {
  readonly class: ValueClass;
  readonly reason: ProvenanceReason;
  /** The version at which this value came to exist in the row. */
  readonly version: number;
  /** For filled values, the sentence the migration author wrote. */
  readonly standsFor: string | null;
  readonly derivedFrom: readonly string[] | null;
}

export interface LiftedRow {
  readonly version: number;
  readonly fields: Record<string, FieldValue>;
  readonly provenance: Record<string, Provenance>;
}

export interface LiftOptions {
  /** Target version. Defaults to the ladder head. */
  readonly to?: number;
}

/**
 * A reason implies a class for every case except an early value, where the
 * ladder author's policy decides. Checking this on the way back in is what
 * stops a hand-edited or replayed sidecar from laundering a filled value into
 * a measured one, which is the cheapest possible way to defeat this library.
 */
const CLASS_FOR_REASON: Record<ProvenanceReason, ValueClass | null> = {
  written: 'measured',
  'migration-default': 'filled',
  'derived-clean': 'measured',
  'derived-tainted': 'filled',
  'early-value': null,
};

export function lift(ladder: Ladder, raw: Record<string, FieldValue>, options: LiftOptions = {}): LiftedRow {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    refuse(
      'ROW_SHAPE_MISMATCH',
      `A row must be a plain object of field names to values, but this one is ${show(raw)}. ` +
        `Parse the stored record before lifting it.`,
    );
  }

  const target = options.to ?? ladder.headVersion;
  if (!ladder.hasVersion(target)) {
    refuse(
      'ROW_VERSION_INVALID',
      `Cannot lift to version ${target} because this ladder covers versions ${ladder.baseVersion} through ` +
        `${ladder.headVersion}. Add the migrations that reach ${target}, or pick a version in range.`,
    );
  }

  const declared = readDeclaredVersion(ladder, raw);
  if (declared > target) {
    refuse(
      'ROW_VERSION_INVALID',
      `This row is stamped at version ${declared} and the requested target is version ${target}. ` +
        `Migrations only run forward: a downgrade would have to decide which of the row's fields to delete ` +
        `and could not recover them afterwards. Lift to version ${declared} or later.`,
    );
  }

  const sidecar = raw[ladder.provenanceField];
  const seeded =
    sidecar === undefined
      ? seedFromShape(ladder, raw, declared)
      : seedFromSidecar(ladder, raw, declared, sidecar);

  const fields = seeded.fields;
  const provenance = seeded.provenance;

  for (let version = declared + 1; version <= target; version += 1) {
    const migration = ladder.migrationTo(version);
    for (const op of migration.ops) {
      applyOp(ladder, op, version, fields, provenance);
    }
  }

  assertComplete(ladder, target, fields);
  return { version: target, fields, provenance };
}

export function liftAll(
  ladder: Ladder,
  rows: readonly Record<string, FieldValue>[],
  options: LiftOptions = {},
): LiftedRow[] {
  const lifted: LiftedRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    try {
      lifted.push(lift(ladder, row as Record<string, FieldValue>, options));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // WHY: a batch of ten thousand archived rows produces one bad row and an
      // error with no index is close to useless for finding it. The original
      // code is preserved by rethrowing the same class from the caller's side.
      const rethrown = error as { code?: unknown };
      const code: ErrorCode =
        typeof rethrown.code === 'string' ? (rethrown.code as ErrorCode) : 'ROW_SHAPE_MISMATCH';
      refuse(code, `Row at index ${index} could not be lifted. ${message}`);
    }
  }
  return lifted;
}

function readDeclaredVersion(ladder: Ladder, raw: Record<string, FieldValue>): number {
  const stamped = raw[ladder.versionField];
  if (stamped === undefined) {
    refuse(
      'ROW_VERSION_INVALID',
      `This row has no "${ladder.versionField}" key, so there is no way to know which migrations it has ` +
        `already been through. Guessing from the field set is what corrupts the corpus: a version 1 row and ` +
        `a version 3 row that happens to be missing two keys look identical. Stamp the row with the version ` +
        `its writer used, or configure the ladder's versionField to match the key you actually store.`,
    );
  }
  if (typeof stamped !== 'number' || !Number.isInteger(stamped)) {
    refuse(
      'ROW_VERSION_INVALID',
      `This row's "${ladder.versionField}" is ${show(stamped)}, which is not an integer. Version numbers are ` +
        `compared and stepped through one at a time, so a string or a float cannot address a migration. ` +
        `Store the version as a number.`,
    );
  }
  if (!ladder.hasVersion(stamped)) {
    refuse(
      'ROW_VERSION_INVALID',
      `This row is stamped at version ${stamped}, which is not on this ladder. The ladder covers versions ` +
        `${ladder.baseVersion} through ${ladder.headVersion}. Either the row came from a different schema ` +
        `family or the ladder is missing migrations. Do not restamp the row to make it fit: the stamp is the ` +
        `only record of which of its fields were actually written.`,
    );
  }
  return stamped;
}

interface Seed {
  fields: Record<string, FieldValue>;
  provenance: Record<string, Provenance>;
}

/**
 * Build the starting state for a row that carries no provenance sidecar, by
 * comparing its keys against the field set of the version it claims.
 *
 * This is where the library earns its keep. The naive lift reads the row, fills
 * anything missing, and returns. That works for every row and is wrong for the
 * archived ones, because after it runs nothing distinguishes a latency of 0 that
 * a timer recorded from a latency of 0 that the migration invented.
 */
function seedFromShape(ladder: Ladder, raw: Record<string, FieldValue>, declared: number): Seed {
  const fields: Record<string, FieldValue> = {};
  const provenance: Record<string, Provenance> = {};
  const expected = ladder.fieldsAt(declared);
  const expectedSet = new Set(expected);

  const missing: string[] = [];
  for (const field of expected) {
    const present = Object.prototype.hasOwnProperty.call(raw, field);
    const value = present ? raw[field] : undefined;

    if (!present) {
      missing.push(field);
      continue;
    }

    if (value === null || value === undefined) {
      const controlling = ladder.controllingAdd(declared, field);
      const policy = controlling?.op.nullMeans ?? ladder.nullMeans;
      if (policy === undefined || policy === null) {
        refuse(
          'AMBIGUOUS_VALUE',
          `Field "${field}" is ${value === null ? 'null' : 'undefined'} in a version ${declared} row and ` +
            `nothing on the ladder says what that means. A null is either an outcome the system recorded ` +
            `(the judge returned nothing) or a value it never captured, and those classify differently: ` +
            `the first is a measurement and the second is a hole. Set nullMeans on the add operation for ` +
            `"${field}", or set a ladder-wide nullMeans, so the answer is written down rather than assumed.`,
        );
      }
      if (policy === 'measured') {
        fields[field] = value === undefined ? null : value;
        provenance[field] = {
          class: 'measured',
          reason: 'written',
          version: declared,
          standsFor: null,
          derivedFrom: null,
        };
        continue;
      }
      // policy === 'missing': the hole is filled immediately, because the
      // migration that would have filled it already ran before this row's stamp.
      if (controlling === null) {
        refuse(
          'AMBIGUOUS_VALUE',
          `Field "${field}" is null in a version ${declared} row and the ladder says null means the value ` +
            `is missing, but "${field}" is a base field with no migration behind it, so there is no ` +
            `fillWith value to stand in for it and no sentence describing what a stand-in would mean. ` +
            `Either declare that a null in "${field}" is a measurement, or drop these rows from the corpus ` +
            `rather than inventing a number for them.`,
        );
      }
      fields[field] = controlling.op.fillWith.value;
      provenance[field] = {
        class: 'filled',
        reason: 'migration-default',
        version: controlling.version,
        standsFor: controlling.op.fillWith.standsFor,
        derivedFrom: null,
      };
      continue;
    }

    fields[field] = value;
    provenance[field] = {
      class: 'measured',
      reason: 'written',
      version: declared,
      standsFor: null,
      derivedFrom: null,
    };
  }

  if (missing.length > 0) {
    refuse(
      'ROW_SHAPE_MISMATCH',
      `This row is stamped at version ${declared} but is missing ${list(missing)}, which version ${declared} ` +
        `already had. Filling those in here would mark them as measured, because a row is trusted to contain ` +
        `what its own version declares. Either the stamp is wrong, in which case restamp the row at the ` +
        `version whose field set it actually matches so the later migrations fill and label the gaps, or the ` +
        `fields were dropped in transit, in which case fix the pipeline rather than the row.`,
    );
  }

  for (const key of Object.keys(raw)) {
    if (key === ladder.versionField || key === ladder.provenanceField) continue;
    if (expectedSet.has(key)) continue;
    seedEarlyValue(ladder, key, raw[key], declared, fields, provenance);
  }

  return { fields, provenance };
}

function seedEarlyValue(
  ladder: Ladder,
  field: string,
  value: FieldValue,
  declared: number,
  fields: Record<string, FieldValue>,
  provenance: Record<string, Provenance>,
): void {
  if (!ladder.everHasField(field)) {
    refuse(
      'FIELD_UNKNOWN',
      `This version ${declared} row carries "${field}" (${show(value)}), which is not a field at any version ` +
        `on this ladder. An undeclared field cannot be classified as measured or filled, and carrying it ` +
        `forward unclassified would let it into aggregates with no provenance at all. Add it to the ladder, ` +
        `or strip it from the row before lifting.`,
    );
  }

  const introducedAt = ladder.firstVersionWith(field);
  const controlling = introducedAt === null ? null : ladder.controllingAdd(introducedAt, field);
  if (controlling === null) {
    refuse(
      'EARLY_VALUE_REFUSED',
      `This version ${declared} row carries "${field}", which does not exist until version ${String(introducedAt)} ` +
        `and is produced there by a derivation or a rename rather than by an add. There is no policy to ` +
        `consult for such a field and no default to compare against, so its provenance is unknowable. ` +
        `Remove the field from the row, or restamp the row at the version whose shape it matches.`,
    );
  }

  const policy = controlling.op.earlyValues ?? 'refuse';
  if (policy === 'refuse') {
    refuse(
      'EARLY_VALUE_REFUSED',
      `This version ${declared} row already carries "${field}" (${show(value)}), but "${field}" is not ` +
        `introduced until ${ladder.labelFor(controlling.version)}. That value is either a real measurement ` +
        `from a writer that ran ahead of the schema or a backfill someone applied by hand, and the row does ` +
        `not say which. Set earlyValues on the add operation for "${field}" to "measured" if your writers ` +
        `were genuinely ahead, or to "filled" if the values were backfilled, or strip the field from these rows.`,
    );
  }

  fields[field] = value;
  provenance[field] =
    policy === 'measured'
      ? {
          class: 'measured',
          reason: 'early-value',
          version: declared,
          standsFor: null,
          derivedFrom: null,
        }
      : {
          class: 'filled',
          reason: 'early-value',
          version: declared,
          // WHY: the value is kept rather than replaced by fillWith.value. It may
          // well be the real number. What the ladder said is that it cannot be
          // trusted as a measurement, which is a statement about its class, not a
          // reason to throw the data away.
          standsFor:
            `written into a version ${declared} row before ${ladder.labelFor(controlling.version)} ` +
            `introduced the field, and this ladder does not treat early values as measurements`,
          derivedFrom: null,
        };
}

function seedFromSidecar(
  ladder: Ladder,
  raw: Record<string, FieldValue>,
  declared: number,
  sidecar: FieldValue,
): Seed {
  if (sidecar === null || typeof sidecar !== 'object' || Array.isArray(sidecar)) {
    refuse(
      'SIDECAR_INVALID',
      `This row's "${ladder.provenanceField}" is ${show(sidecar)}, which is not a provenance sidecar. ` +
        `The sidecar is the only thing that survives a round trip through storage, so a malformed one means ` +
        `the row's provenance is gone. Re-lift the row from its original archived form with toStorageRow, ` +
        `or delete the key so the row is read as freshly written at its stamped version.`,
    );
  }

  const record = sidecar as Record<string, unknown>;
  const sidecarVersion = record['version'];
  if (sidecarVersion !== declared) {
    refuse(
      'SIDECAR_INVALID',
      `This row is stamped at version ${declared} but its provenance sidecar says version ${show(sidecarVersion)}. ` +
        `The two disagree, so one of them was rewritten without the other. Whichever is stale, the field ` +
        `classifications no longer line up with the fields present, and trusting either one would mislabel ` +
        `values. Re-lift the row from its archived form.`,
    );
  }

  const entries = record['provenance'];
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    refuse(
      'SIDECAR_INVALID',
      `This row's provenance sidecar has no usable "provenance" map (it is ${show(entries)}). Without the ` +
        `per-field entries there is nothing to distinguish the row's measured values from its filled ones, ` +
        `and every one of them would read as measured. Re-lift the row from its archived form.`,
    );
  }

  const provenanceRecord = entries as Record<string, unknown>;
  const dataKeys = Object.keys(raw).filter(
    (key) => key !== ladder.versionField && key !== ladder.provenanceField,
  );
  const expected = ladder.fieldsAt(declared);

  const shapeMissing = expected.filter((field) => !dataKeys.includes(field));
  const shapeExtra = dataKeys.filter((field) => !expected.includes(field));
  if (shapeMissing.length > 0 || shapeExtra.length > 0) {
    refuse(
      'ROW_SHAPE_MISMATCH',
      `This row carries a provenance sidecar, so it was produced by this library at version ${declared}, but ` +
        `its fields do not match version ${declared}'s field set. ` +
        (shapeMissing.length > 0 ? `Missing: ${list(shapeMissing)}. ` : '') +
        (shapeExtra.length > 0 ? `Unexpected: ${list(shapeExtra)}. ` : '') +
        `Something edited the row after it was lifted. Re-lift it from its archived form rather than ` +
        `reconciling the difference here, because any reconciliation would have to invent a class for the ` +
        `fields that changed.`,
    );
  }

  const provKeys = Object.keys(provenanceRecord);
  const provMissing = dataKeys.filter((field) => !provKeys.includes(field));
  const provExtra = provKeys.filter((field) => !dataKeys.includes(field));
  if (provMissing.length > 0 || provExtra.length > 0) {
    refuse(
      'SIDECAR_INVALID',
      `The provenance sidecar does not cover this row's fields exactly. ` +
        (provMissing.length > 0
          ? `No entry for ${list(provMissing)}, so ${provMissing.length === 1 ? 'that field has' : 'those fields have'} ` +
            `no class and would default to looking measured. `
          : '') +
        (provExtra.length > 0
          ? `Entries for ${list(provExtra)}, which the row does not carry. `
          : '') +
        `A partial sidecar is more dangerous than none, because the fields it omits are exactly the ones a ` +
        `reader will assume were measured. Re-lift the row from its archived form.`,
    );
  }

  const fields: Record<string, FieldValue> = {};
  const provenance: Record<string, Provenance> = {};
  for (const field of dataKeys) {
    fields[field] = raw[field];
    provenance[field] = parseProvenanceEntry(field, provenanceRecord[field]);
  }
  return { fields, provenance };
}

function parseProvenanceEntry(field: string, entry: unknown): Provenance {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    refuse(
      'SIDECAR_INVALID',
      `The provenance entry for "${field}" is ${show(entry)}, which is not a provenance record. ` +
        `Each entry needs a class, a reason and the version at which the value came to exist.`,
    );
  }
  const record = entry as Record<string, unknown>;
  const valueClass = record['class'];
  const reason = record['reason'];
  const version = record['version'];

  if (valueClass !== 'measured' && valueClass !== 'filled') {
    refuse(
      'SIDECAR_INVALID',
      `The provenance entry for "${field}" has class ${show(valueClass)}, which is neither "measured" nor ` +
        `"filled". Those are the only two classes, because they are the only distinction the aggregates ` +
        `can act on.`,
    );
  }
  if (typeof reason !== 'string' || !(reason in CLASS_FOR_REASON)) {
    refuse(
      'SIDECAR_INVALID',
      `The provenance entry for "${field}" has reason ${show(reason)}, which is not one of ` +
        `${list(Object.keys(CLASS_FOR_REASON))}. The reason is what lets a report name the migration ` +
        `responsible for a value, so an unrecognised one cannot be carried forward.`,
    );
  }
  const implied = CLASS_FOR_REASON[reason as ProvenanceReason];
  if (implied !== null && implied !== valueClass) {
    refuse(
      'SIDECAR_INVALID',
      `The provenance entry for "${field}" says class "${valueClass}" with reason "${reason}", but that ` +
        `reason always produces class "${implied}". A filled value relabelled as measured is precisely the ` +
        `corruption this library exists to catch, and it is not accepted from a sidecar just because the ` +
        `sidecar is well formed. Re-lift the row from its archived form.`,
    );
  }
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    refuse(
      'SIDECAR_INVALID',
      `The provenance entry for "${field}" has version ${show(version)}, which is not an integer. ` +
        `The version identifies the migration that produced the value and is quoted in every report about it.`,
    );
  }

  const standsFor = record['standsFor'];
  const derivedFrom = record['derivedFrom'];
  return {
    class: valueClass,
    reason: reason as ProvenanceReason,
    version,
    standsFor: typeof standsFor === 'string' ? standsFor : null,
    derivedFrom: Array.isArray(derivedFrom) ? derivedFrom.map((name) => String(name)) : null,
  };
}

function applyOp(
  ladder: Ladder,
  op: MigrationOp,
  version: number,
  fields: Record<string, FieldValue>,
  provenance: Record<string, Provenance>,
): void {
  if (op.op === 'add') {
    // WHY: an early value already sits here and was classified by the ladder's
    // policy when the row was seeded. Overwriting it with the default would
    // discard a value the ladder was explicitly told to keep.
    if (Object.prototype.hasOwnProperty.call(fields, op.field)) return;
    fields[op.field] = op.fillWith.value;
    provenance[op.field] = {
      class: 'filled',
      reason: 'migration-default',
      version,
      standsFor: op.fillWith.standsFor,
      derivedFrom: null,
    };
    return;
  }

  if (op.op === 'derive') {
    const sources: Record<string, FieldValue> = {};
    const tainted: string[] = [];
    for (const name of op.from) {
      if (!Object.prototype.hasOwnProperty.call(fields, name)) {
        refuse(
          'MIGRATION_FAILED',
          `The derivation of "${op.field}" at version ${version} reads "${name}", which is not present on ` +
            `this row. The ladder verified that "${name}" exists at version ${version - 1}, so the row has ` +
            `lost a field it should have had. Re-lift it from its archived form.`,
        );
      }
      sources[name] = fields[name];
      const sourceProvenance = provenance[name];
      if (sourceProvenance !== undefined && sourceProvenance.class === 'filled') tainted.push(name);
    }

    let computed: FieldValue;
    try {
      computed = op.compute(sources);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      refuse(
        'MIGRATION_FAILED',
        `The derivation of "${op.field}" at version ${version} threw while computing from ` +
          `${list(op.from)}: ${message}. A derivation runs over archived rows whose values it has never ` +
          `seen, so it has to tolerate whatever those rows contain, including the placeholder values earlier ` +
          `migrations wrote. Fix the derivation, or add a guard for the case it hit.`,
      );
    }
    if (computed === undefined) {
      refuse(
        'MIGRATION_FAILED',
        `The derivation of "${op.field}" at version ${version} returned undefined. There is no provenance ` +
          `class for a value that does not exist, and storing undefined would make the field read as absent ` +
          `in some serialisations and present in others. Return a value, or use null with an explicit ` +
          `nullMeans policy.`,
      );
    }

    fields[op.field] = computed;
    provenance[op.field] =
      tainted.length === 0
        ? {
            class: 'measured',
            reason: 'derived-clean',
            version,
            standsFor: null,
            derivedFrom: [...op.from],
          }
        : {
            // WHY: this is the quiet one. A derived value looks computed, and
            // computed reads as real. But arithmetic over a placeholder returns
            // a placeholder, and the result is exactly as synthetic as its worst
            // input no matter how much real data went in alongside it.
            class: 'filled',
            reason: 'derived-tainted',
            version,
            standsFor:
              `computed at version ${version} from ${list([...op.from])}, of which ${list(tainted)} ` +
              `${tainted.length === 1 ? 'was' : 'were'} filled rather than measured`,
            derivedFrom: [...op.from],
          };
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(fields, op.from)) {
    refuse(
      'MIGRATION_FAILED',
      `The rename of "${op.from}" to "${op.to}" at version ${version} found no "${op.from}" on this row, ` +
        `although the ladder says it exists at version ${version - 1}. Re-lift the row from its archived form.`,
    );
  }
  const value = fields[op.from];
  const carried = provenance[op.from];
  delete fields[op.from];
  delete provenance[op.from];
  fields[op.to] = value;
  if (carried !== undefined) {
    // WHY: the provenance follows the value across the rename. A rename that
    // resets provenance is the second-cheapest way to launder a filled value,
    // because the new name has no history and reads as freshly written.
    provenance[op.to] = carried;
  }
}

function assertComplete(ladder: Ladder, target: number, fields: Record<string, FieldValue>): void {
  const expected = ladder.fieldsAt(target);
  const present = Object.keys(fields);
  const missing = expected.filter((field) => !present.includes(field));
  const extra = present.filter((field) => !expected.includes(field));
  if (missing.length === 0 && extra.length === 0) return;
  refuse(
    'MIGRATION_FAILED',
    `After lifting to version ${target} the row does not match version ${target}'s field set. ` +
      (missing.length > 0 ? `Missing: ${list(missing)}. ` : '') +
      (extra.length > 0 ? `Unexpected: ${list(extra)}. ` : '') +
      `This is a fault in the ladder rather than in the row, and returning the row anyway would put a ` +
      `differently shaped record into a corpus that later aggregates assume is uniform.`,
  );
}

/** Serialise a lifted row for storage, including the provenance sidecar. */
export function toStorageRow(ladder: Ladder, row: LiftedRow): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [field, value] of Object.entries(row.fields)) out[field] = value;
  out[ladder.versionField] = row.version;
  // WHY: the sidecar is written unconditionally, even when every field is
  // measured. A sidecar that only appears on interesting rows teaches readers
  // that its absence means "nothing to see", and the day it is dropped by a
  // serialiser is the day a corpus of filled values reads as fully measured.
  out[ladder.provenanceField] = {
    version: row.version,
    provenance: Object.fromEntries(
      Object.entries(row.provenance).map(([field, entry]) => [
        field,
        {
          class: entry.class,
          reason: entry.reason,
          version: entry.version,
          standsFor: entry.standsFor,
          derivedFrom: entry.derivedFrom === null ? null : [...entry.derivedFrom],
        },
      ]),
    ),
  };
  return out;
}

export function isFilled(row: LiftedRow, field: string): boolean {
  const entry = row.provenance[field];
  if (entry === undefined) {
    refuse(
      'FIELD_UNKNOWN',
      `This row has no field "${field}", so there is nothing to classify. Fields on the row are ` +
        `${list(Object.keys(row.fields))}.`,
    );
  }
  return entry.class === 'filled';
}

export function filledFields(row: LiftedRow): string[] {
  return Object.keys(row.provenance).filter((field) => {
    const entry = row.provenance[field];
    return entry !== undefined && entry.class === 'filled';
  });
}

/** One sentence per field, for logs and for looking at a row that surprised you. */
export function explainRow(row: LiftedRow): string[] {
  return Object.keys(row.fields)
    .sort()
    .map((field) => {
      const entry = row.provenance[field];
      const value = show(row.fields[field]);
      if (entry === undefined) return `${field} = ${value}: no provenance recorded.`;
      switch (entry.reason) {
        case 'written':
          return `${field} = ${value}: measured, written by the producer at version ${entry.version}.`;
        case 'migration-default':
          return `${field} = ${value}: filled by version ${entry.version}, standing for ${entry.standsFor ?? 'an unstated reason'}.`;
        case 'derived-clean':
          return `${field} = ${value}: measured, derived at version ${entry.version} from ${list(entry.derivedFrom ?? [])}, all of which were measured.`;
        case 'derived-tainted':
          return `${field} = ${value}: filled, ${entry.standsFor ?? 'derived from at least one filled value'}.`;
        case 'early-value':
          return entry.class === 'measured'
            ? `${field} = ${value}: measured, present in a version ${entry.version} row ahead of the schema and accepted by policy.`
            : `${field} = ${value}: filled, ${entry.standsFor ?? 'present ahead of the schema and not trusted'}.`;
      }
    });
}
