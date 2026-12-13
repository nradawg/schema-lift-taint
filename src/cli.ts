/**
 * Command line check for CI: lift a JSONL export through a ladder kept in a
 * JSON file and report, per field, how much of the corpus was measured.
 *
 * Exit codes: 0 ok, 1 a field is under --min-coverage, 2 bad usage or input.
 */
import { readFileSync } from 'node:fs';
import { buildLadder, type LadderSpec } from './ladder.js';
import { isFilled, lift, type LiftedRow } from './lift.js';

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly readFile?: (path: string) => string;
}

export interface FieldCoverage {
  readonly field: string;
  readonly measured: number;
  readonly filled: number;
  /** measured over total, or null when there are no rows. */
  readonly coverage: number | null;
}

export interface JsonlProblem {
  readonly line: number;
  readonly message: string;
}

export const USAGE =
  'Usage: schema-lift-taint coverage --ladder <ladder.json> --rows <rows.jsonl> ' +
  '[--field <name>]... [--min-coverage <0..1>]\n' +
  'Exit codes: 0 ok, 1 a field is under --min-coverage, 2 bad usage or input.\n';

/** Parse JSONL text into objects, collecting problems by 1-based line number instead of stopping at the first. */
export function parseJsonl(text: string): { rows: { line: number; value: unknown }[]; problems: JsonlProblem[] } {
  const rows: { line: number; value: unknown }[] = [];
  const problems: JsonlProblem[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    if (raw.trim() === '') continue;
    try {
      rows.push({ line: index + 1, value: JSON.parse(raw) });
    } catch (error) {
      problems.push({ line: index + 1, message: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return { rows, problems };
}

/** Per-field measured and filled counts over already lifted rows. */
export function coverageByField(rows: readonly LiftedRow[], fields: readonly string[]): FieldCoverage[] {
  return fields.map((field) => {
    let filled = 0;
    for (const row of rows) if (isFilled(row, field)) filled += 1;
    const measured = rows.length - filled;
    return { field, measured, filled, coverage: rows.length === 0 ? null : measured / rows.length };
  });
}

function fail(io: CliIo, message: string): number {
  io.stderr(`${message}\n`);
  return 2;
}

export function runCli(argv: readonly string[], io: CliIo): number {
  const read = io.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== 'coverage') return fail(io, USAGE.trimEnd());

  let ladderPath: string | undefined;
  let rowsPath: string | undefined;
  let minCoverage: number | undefined;
  const wanted: string[] = [];
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) return fail(io, `${String(flag)} needs a value.\n${USAGE.trimEnd()}`);
    if (flag === '--ladder') ladderPath = value;
    else if (flag === '--rows') rowsPath = value;
    else if (flag === '--field') wanted.push(value);
    else if (flag === '--min-coverage') {
      minCoverage = Number(value);
      if (!Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) {
        return fail(io, `--min-coverage must be a number from 0 to 1, but got "${value}".`);
      }
    } else return fail(io, `Unknown option ${String(flag)}.\n${USAGE.trimEnd()}`);
  }
  if (ladderPath === undefined || rowsPath === undefined) return fail(io, USAGE.trimEnd());

  let ladder;
  let text: string;
  try {
    const spec = JSON.parse(read(ladderPath)) as LadderSpec;
    for (const migration of spec?.migrations ?? []) {
      for (const op of migration?.ops ?? []) {
        if (op?.op === 'derive') {
          return fail(
            io,
            `The ladder file has a derive op for "${op.field}". A derive needs a compute function, which JSON ` +
              `cannot hold, so build that ladder in code with buildLadder instead.`,
          );
        }
      }
    }
    ladder = buildLadder(spec);
  } catch (error) {
    return fail(io, `Could not load the ladder from ${ladderPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    text = read(rowsPath);
  } catch (error) {
    return fail(io, `Could not read rows from ${rowsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const parsed = parseJsonl(text);
  const problems = [...parsed.problems];
  const lifted: LiftedRow[] = [];
  for (const { line, value } of parsed.rows) {
    try {
      lifted.push(lift(ladder, value as Record<string, unknown>));
    } catch (error) {
      problems.push({ line, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (problems.length > 0) {
    problems.sort((a, b) => a.line - b.line);
    for (const problem of problems) io.stderr(`${rowsPath}:${problem.line}: ${problem.message}\n`);
    return fail(io, `${problems.length} of ${parsed.rows.length + parsed.problems.length} rows could not be lifted; no coverage reported.`);
  }

  const head = ladder.fieldsAt(ladder.headVersion);
  const unknown = wanted.filter((field) => !head.includes(field));
  if (unknown.length > 0) {
    return fail(io, `Not a field at version ${ladder.headVersion}: ${unknown.join(', ')}. Fields are: ${head.join(', ')}.`);
  }
  const fields = coverageByField(lifted, wanted.length > 0 ? wanted : head);
  const below =
    minCoverage === undefined
      ? []
      : fields.filter((entry) => entry.coverage !== null && entry.coverage < (minCoverage as number)).map((entry) => entry.field);
  io.stdout(`${JSON.stringify({ version: ladder.headVersion, rows: lifted.length, minCoverage: minCoverage ?? null, below, fields }, null, 2)}\n`);
  if (below.length > 0) {
    io.stderr(`Measured coverage is under ${minCoverage} for: ${below.join(', ')}.\n`);
    return 1;
  }
  return 0;
}
