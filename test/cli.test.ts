import { describe, expect, it } from 'vitest';
import { coverageByField, parseJsonl, runCli } from '../src/cli.js';
import { buildLadder, liftAll } from '../src/index.js';

const LADDER = {
  baseFields: ['runId', 'passed'],
  migrations: [
    { to: 2, ops: [{ op: 'add', field: 'latencyMs', fillWith: { value: 0, standsFor: 'no latency was recorded' } }] },
  ],
};
const ROWS = [
  { schemaVersion: 1, runId: 'a', passed: true },
  { schemaVersion: 1, runId: 'b', passed: false },
  { schemaVersion: 1, runId: 'c', passed: true },
  { schemaVersion: 2, runId: 'd', passed: true, latencyMs: 0 },
];
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

function run(args: string[], files: Record<string, string>) {
  let out = '';
  let err = '';
  const code = runCli(args, {
    stdout: (text) => (out += text),
    stderr: (text) => (err += text),
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
  });
  return { code, out, err };
}
const FILES = { 'ladder.json': JSON.stringify(LADDER), 'rows.jsonl': jsonl(ROWS) };
const BASE = ['coverage', '--ladder', 'ladder.json', '--rows', 'rows.jsonl'];

describe('parseJsonl', () => {
  it('skips blank lines, accepts CRLF, and reports bad lines by number', () => {
    const parsed = parseJsonl('{"a":1}\r\n\n{oops\n{"a":2}');
    expect(parsed.rows).toEqual([{ line: 1, value: { a: 1 } }, { line: 4, value: { a: 2 } }]);
    expect(parsed.problems).toHaveLength(1);
    expect(parsed.problems[0]?.line).toBe(3);
  });
});

describe('coverageByField', () => {
  it('counts a measured zero as measured and a filled zero as filled', () => {
    const rows = liftAll(buildLadder(LADDER as never), ROWS);
    expect(coverageByField(rows, ['latencyMs', 'passed'])).toEqual([
      { field: 'latencyMs', measured: 1, filled: 3, coverage: 0.25 },
      { field: 'passed', measured: 4, filled: 0, coverage: 1 },
    ]);
    expect(coverageByField([], ['passed'])[0]?.coverage).toBeNull();
  });
});

describe('runCli coverage', () => {
  it('exits 0 and prints per-field coverage as JSON', () => {
    const { code, out, err } = run(BASE, FILES);
    expect(code).toBe(0);
    expect(err).toBe('');
    const report = JSON.parse(out);
    expect(report.rows).toBe(4);
    expect(report.version).toBe(2);
    expect(report.fields.map((f: { field: string }) => f.field)).toEqual(['runId', 'passed', 'latencyMs']);
    expect(report.fields[2]).toEqual({ field: 'latencyMs', measured: 1, filled: 3, coverage: 0.25 });
  });

  it('exits 1 when a field is under --min-coverage and names it', () => {
    const { code, out, err } = run([...BASE, '--min-coverage', '0.5'], FILES);
    expect(code).toBe(1);
    expect(JSON.parse(out).below).toEqual(['latencyMs']);
    expect(err).toContain('latencyMs');
  });

  it('applies --min-coverage only to the fields asked for', () => {
    const { code, out } = run([...BASE, '--field', 'passed', '--min-coverage', '0.5'], FILES);
    expect(code).toBe(0);
    expect(JSON.parse(out).fields).toHaveLength(1);
  });

  it('exits 2 with file:line for a bad JSON line and for a row lift refuses, and prints no report', () => {
    const rows = jsonl(ROWS) + '{oops\n' + JSON.stringify({ runId: 'e', passed: true }) + '\n';
    const { code, out, err } = run(BASE, { ...FILES, 'rows.jsonl': rows });
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('rows.jsonl:5: not valid JSON');
    expect(err).toContain('rows.jsonl:6: ');
    expect(err).toContain('2 of 6 rows');
  });

  it('exits 2 for usage errors, unknown fields, missing files, and bad thresholds', () => {
    expect(run([], FILES).code).toBe(2);
    expect(run(['coverage', '--ladder', 'ladder.json'], FILES).code).toBe(2);
    expect(run([...BASE, '--nope', 'x'], FILES).code).toBe(2);
    expect(run([...BASE, '--field'], FILES).code).toBe(2);
    expect(run([...BASE, '--field', 'ghost'], FILES).err).toContain('ghost');
    expect(run([...BASE, '--min-coverage', '90'], FILES).code).toBe(2);
    expect(run(['coverage', '--ladder', 'missing.json', '--rows', 'rows.jsonl'], FILES).code).toBe(2);
    expect(run(['coverage', '--ladder', 'ladder.json', '--rows', 'missing.jsonl'], FILES).code).toBe(2);
  });

  it('exits 2 for an invalid ladder and explains why a derive op cannot come from JSON', () => {
    const noStandsFor = { baseFields: ['a'], migrations: [{ to: 2, ops: [{ op: 'add', field: 'b', fillWith: { value: 0 } }] }] };
    expect(run(BASE, { ...FILES, 'ladder.json': JSON.stringify(noStandsFor) }).code).toBe(2);
    const derive = { baseFields: ['a'], migrations: [{ to: 2, ops: [{ op: 'derive', field: 'b', from: ['a'] }] }] };
    const result = run(BASE, { ...FILES, 'ladder.json': JSON.stringify(derive) });
    expect(result.code).toBe(2);
    expect(result.err).toContain('buildLadder');
  });

  it('prints usage and exits 0 for --help', () => {
    const { code, out } = run(['--help'], FILES);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
  });
});
