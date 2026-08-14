/**
 * Every failure in this module is a refusal rather than a fallback.
 *
 * WHY: the whole subject of this library is that a synthesised value becomes
 * indistinguishable from a measurement the instant it is written into a row.
 * A library that guesses when it cannot tell the two apart manufactures
 * exactly the corruption it exists to prevent, and it does so silently,
 * because the guessed row validates. So the rule is: when provenance is
 * unknowable from the inputs, stop and say so.
 */
export type ErrorCode =
  | 'LADDER_INVALID'
  | 'ROW_VERSION_INVALID'
  | 'ROW_SHAPE_MISMATCH'
  | 'AMBIGUOUS_VALUE'
  | 'EARLY_VALUE_REFUSED'
  | 'FIELD_UNKNOWN'
  | 'SIDECAR_INVALID'
  | 'MIGRATION_FAILED'
  | 'MIXED_VERSIONS'
  | 'EMPTY_INPUT'
  | 'FIELD_NOT_NUMERIC'
  | 'FIELD_NOT_BOOLEAN'
  | 'FIELD_NOT_SCALAR'
  | 'DISCLOSURE_REQUIRED'
  | 'SYNTHETIC_VALUES_PRESENT'
  | 'BAD_OPTION';

export class SchemaLiftError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SchemaLiftError';
    this.code = code;
    // WHY: subclassing Error across the ES2022 target still trips prototype
    // identity in some bundler output, and callers routinely branch on
    // `instanceof`. Restoring it explicitly costs one line and removes a
    // failure mode that only shows up in a consumer's build, never in ours.
    Object.setPrototypeOf(this, SchemaLiftError.prototype);
  }
}

export function refuse(code: ErrorCode, message: string): never {
  throw new SchemaLiftError(code, message);
}

/** Render a value for an error message without letting a huge row blow up the string. */
export function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Join names into a readable clause, e.g. "a, b and c". */
export function list(names: readonly string[]): string {
  if (names.length === 0) return '(none)';
  if (names.length === 1) return String(names[0]);
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
