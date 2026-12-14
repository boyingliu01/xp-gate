/**
 * @test REQ-953 A tool whose output exceeded the buffer must not look like a tool
 *       that reported nothing.
 * @intent Measured in the issue on a 11,749-file repository: lizard's CSV was
 *         240,551 lines / 53 MB. `execFileSync` raised ENOBUFS, stdout was cut at
 *         exactly 10,491,516 bytes (the 10 MiB default), and Gate 3 reported
 *
 *             ⚠️  WARN - lizard produced no parsable results
 *
 *         which describes the tool when the truth describes this repository's
 *         buffer. It is #937 one layer down: that one bounded the INPUT (the file
 *         listing), this one bounded the OUTPUT.
 * @covers AC-953-01, AC-953-02, AC-953-03
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const spawnMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnMock(...args),
}));

import { buildComplexityVerdict } from '../gate-3';

/** A spawn result with no output and the given error code. */
function spawnError(code: string) {
  return { status: null, stdout: null, stderr: null, signal: null, error: Object.assign(new Error(code), { code }) };
}

describe('#953 the output buffer is survivable and its overflow is named', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  })

  it('AC-953-01: ENOBUFS is reported as truncated, not as an empty run', async () => {
    spawnMock.mockReturnValue(spawnError('ENOBUFS'));
    const { runTool } = await import('../common-process');
    const result = runTool('lizard', ['--csv']);

    expect(result.truncated).toBe(true);
    // The distinction is the whole point: an empty run is `truncated: false`.
    expect(result.stdout).toBe('');
  })

  it('AC-953-02: a timeout and a truncation are different facts', async () => {
    spawnMock.mockReturnValue(spawnError('ETIMEDOUT'));
    const { runTool } = await import('../common-process');
    const result = runTool('lizard', ['--csv']);

    expect(result.timedOut).toBe(true);
    expect(result.truncated).toBe(false);
  })

  it('AC-953-03: the gate blames the buffer, not the tool, when truncated', () => {
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: false }, '', true);

    expect(verdict.messages.join('\n')).toMatch(/truncated/);
    expect(verdict.messages.join('\n')).not.toMatch(/lizard produced no parsable results/);
    // And it tells the reader what to do about it.
    expect(verdict.messages.join('\n')).toMatch(/XP_GATE_MAX_OUTPUT_BYTES/);
    // Still WARN, never PASS: nothing was measured.
    expect(verdict.status).toBe('WARN');
  })

  it('AC-953-04: an untruncated empty parse keeps the original wording (reverse judgement)', () => {
    // The fix must not relabel every unparsable run as a buffer problem.
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: false }, '', false);

    expect(verdict.messages.join('\n')).toMatch(/lizard produced no parsable results/);
  })
})

/**
 * @test REQ-967 Batching removes the truncation instead of raising the ceiling.
 * @intent A whole-tree lizard call exceeds any buffer once the paths are absolute (each
 *         CSV row repeats the path twice). Measured on `vscode`: one invocation produced
 *         more than 64MB, the run was truncated, and because some rows still parsed the
 *         gate reported an EXACT count of 14,113 against a true 17,688. Batching measures
 *         ~2MB per call, so the truncation does not happen at all.
 * @covers AC-967-01, AC-967-02, AC-967-03, AC-967-04
 */
describe('#967 lizard is measured in batches', () => {
  /** A lizard CSV row: the second column is the CCN this gate counts. */
  const row = (ccn: number) => `10,${ccn},40,1,10,"f@1-10@a.py","a.py","f","f ( )",1,10`;

  /** Drive `runGate3` with a lizard stub; `truncateFrom` cuts every call at/after N. */
  async function runWith(files: string[], opts: { ccn?: number; truncateFrom?: number } = {}) {
    const { runGate3 } = await import('../gate-3');
    let calls = 0;
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      const argv = Array.isArray(args) ? args : [];
      if (!argv.includes('--csv')) return { status: 0, stdout: 'lizard 1.25.1\n', stderr: '', signal: null };
      calls += 1;
      if (opts.truncateFrom !== undefined && calls >= opts.truncateFrom) {
        // `toToolResult` derives `truncated` from the code, so the stub fails like Node.
        return { status: null, stdout: row(opts.ccn ?? 9), stderr: '', signal: null, error: Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS' }) };
      }
      const measured = argv.slice(argv.indexOf('--csv') + 3);
      return { status: 0, stdout: measured.map(() => row(opts.ccn ?? 9)).join('\n'), stderr: '', signal: null };
    });
    return { result: runGate3({ changedFiles: files, projectLang: 'typescript' }), calls: () => calls };
  }

  it('AC-967-02: the count is the sum over files, not the first batch', async () => {
    const files = Array.from({ length: 1200 }, (_, i) => `src/f${i}.ts`);
    const { result, calls } = await runWith(files, { ccn: 9 });

    expect(calls()).toBe(3); // 1200 files at 500 per batch
    expect(result.messages.join('\n')).toContain('1200 functions with CCN > 5');
  });

  it('AC-967-01: an overflowing batch is split, so truncation cannot shrink the total', async () => {
    const files = Array.from({ length: 500 }, (_, i) => `src/f${i}.ts`);
    const { result } = await runWith(files, { ccn: 9, truncateFrom: 2 });

    expect(result.messages.join('\n')).toContain('500 functions with CCN > 5');
  });

  it('AC-967-03: a run that cannot finish reports a FLOOR, never a precise number', async () => {
    const files = Array.from({ length: 1200 }, (_, i) => `src/f${i}.ts`);
    const { result } = await runWith(files, { truncateFrom: 3 });

    const text = result.messages.join('\n');
    expect(result.status).toBe('WARN');
    expect(text).toContain('at least');
    expect(text).toContain('the real count is higher');
    // The dangerous shape is a precise-looking BLOCKED built from a prefix.
    expect(text).not.toContain('BLOCKED -');
  });

  it('AC-967-04: a clean repository is unaffected by batching', async () => {
    const { result } = await runWith(['src/a.ts', 'src/b.ts'], { ccn: 1 });
    expect(result.messages.join('\n')).toContain('within complexity threshold');
  });
});
