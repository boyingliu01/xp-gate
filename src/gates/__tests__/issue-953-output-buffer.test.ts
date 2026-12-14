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
