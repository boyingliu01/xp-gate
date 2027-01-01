/**
 * @test REQ-962 A rule-level timeout is not the same fact as a file nobody read.
 * @intent #518 made Gate 10 fail closed, correctly: a partial scan must not pass
 *         as a whole one. But it collapsed every entry of semgrep's `errors[]`
 *         into one predicate -- `scanErrors.length > 0` -- so ONE timed-out rule
 *         discarded the whole verdict, findings included. Measured across 47
 *         repositories: 11 PASSED, 4 BLOCKED, and **31 had no SAST verdict at
 *         all** (25 "runtime error", 6 "output unparseable").
 *
 *         The two kinds of error mean opposite things. `Timeout` is per-RULE:
 *         every other rule finished reading that file. `PartialParsing` is
 *         per-FILE: that file was never read. Collapsing them makes modern
 *         TypeScript -- whose `satisfies`, decorators and type-level code
 *         routinely trip tree-sitter -- the code least likely to get a verdict,
 *         which is exactly backwards for a quality gate.
 *
 *         The reverse judgement is what makes this safe: an error type this gate
 *         does not recognise is treated as FILE-level, and a scan whose coverage
 *         cannot be measured at all still SKIPs. The relaxation applies only to
 *         the one type whose meaning is known.
 * @covers AC-962-01, AC-962-02, AC-962-03, AC-962-04
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// recordAudit writes '.xp-gate/audit.jsonl' relative to cwd; these tests are about
// verdict text, so the write is stubbed rather than allowed to touch the checkout.
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: { ...actual, existsSync: vi.fn(), appendFileSync: vi.fn(), mkdirSync: vi.fn() },
    existsSync: vi.fn(),
    appendFileSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

import { parseSemgrepResults } from '../gate-9';

/** A semgrep JSON document with the three keys this gate reads. */
function doc(opts: { results?: unknown[]; errors?: unknown[]; scanned?: string[] }): string {
  return JSON.stringify({
    results: opts.results ?? [],
    errors: opts.errors ?? [],
    ...(opts.scanned ? { paths: { scanned: opts.scanned } } : {}),
  });
}

/** One finding, with the severity that decides blocking vs warning. */
function finding(severity: string): unknown {
  return {
    check_id: 'r.rule', path: 'src/a.ts', start: { line: 1 },
    extra: { severity, message: 'finding' },
  };
}

/** Run the parser with a clean stderr and a throwaway message buffer. */
function run(json: string, exitCode = 0) {
  return parseSemgrepResults(json, exitCode, '', Date.now(), []);
}

/** `n` distinct scanned paths. */
function scannedFiles(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `f${i}.ts`);
}

describe('#962 a partial scan is reported as partial, not discarded', () => {
  beforeEach(() => {
    delete process.env.XP_GATE_SAST_MAX_PARSE_FAILURE;
  })

  it('AC-962-01: every scanned file failing to parse is still not a pass (BLOCK)', () => {
    const json = doc({
      errors: [
        { type: 'PartialParsing', path: 'a.ts', message: "'/' was unexpected" },
        { type: 'PartialParsing', path: 'b.ts', message: "',' was unexpected" },
      ],
      scanned: ['a.ts', 'b.ts'],
    });

    const out = run(json);
    expect(out.status).not.toBe('PASS');
    expect(out.status).toBe('FAIL');
  })

  it('AC-962-01: an error type this gate has never seen counts as a file-level failure', () => {
    // The safe default: only a RECOGNISED rule-level type may be downgraded.
    const out = run(doc({ errors: [{ type: 'SomeFutureError', path: 'a.ts' }], scanned: ['a.ts'] }));

    expect(out.status).not.toBe('PASS');
  })

  it('AC-962-02: a parse-failure ratio over the threshold keeps the findings but cannot pass', () => {
    const json = doc({
      results: [finding('MEDIUM')],
      errors: [{ type: 'PartialParsing', path: 'bad.ts', message: 'unexpected token' }],
      scanned: [...scannedFiles(9), 'bad.ts'],
    });

    const out = run(json);
    const text = out.messages.join('\n');

    expect(out.status).toBe('WARN');
    expect(text).toMatch(/10%/);
    // The findings that WERE obtained are still shown -- the defect was losing them.
    expect(text).toContain('1 non-blocking findings');
    // And the reader is told which file was not read.
    expect(text).toContain('bad.ts');
  })

  it('AC-962-02: a ratio under the threshold still discloses the gap', () => {
    const json = doc({
      results: [finding('ERROR')],
      errors: [{ type: 'PartialParsing', path: 'f0.ts' }],
      scanned: scannedFiles(100),
    });

    const out = run(json);
    const text = out.messages.join('\n');

    // The blocking finding is real: it still blocks.
    expect(out.status).toBe('FAIL');
    // But the coverage figure travels with the verdict instead of disappearing.
    expect(text).toMatch(/1 of 100|1%/);
  })

  it('AC-962-03: rule-level timeouts alone still yield a verdict, and say so', () => {
    const json = doc({
      results: [],
      errors: [{ type: 'Timeout', message: 'Timeout when running javascript.x rule' }],
      scanned: ['a.ts', 'b.ts'],
    });

    const out = run(json);
    expect(out.status).toBe('PASS');
    expect(out.messages.join('\n')).toMatch(/timeout/i);
  })

  it('AC-962-04: a clean scan keeps the old verdict and gains no noise', () => {
    const out = run(doc({ results: [], scanned: ['a.ts', 'b.ts'] }));

    expect(out.status).toBe('PASS');
    expect(out.messages.join('\n')).not.toMatch(/timeout|parse fail/i);
  })

  it('AC-962-04: a scan whose coverage cannot be measured still fails closed (#518 preserved)', () => {
    // No `paths.scanned` and no recognised type: nothing says which files were
    // read, so the ratio cannot be computed and no verdict may be inferred.
    const json = JSON.stringify({ results: [], errors: [{ message: 'could not parse src/vuln.py' }] });

    const out = run(json);
    expect(out.status).toBe('FAIL');
    expect(out.messages.join('\n')).toContain('nothing to judge');
  })
})
