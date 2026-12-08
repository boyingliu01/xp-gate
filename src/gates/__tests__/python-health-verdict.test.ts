/**
 * @test REQ-910 the Python health verdict and its wording agree, in every state
 * @intent #910's third site was a verdict function whose empty state scored as a
 *         pass: `!pythonSignal || missingRequired.length === 0` is true by
 *         construction when the tools were never probed. This file pins every
 *         cell of the state table rather than only the one that was wrong,
 *         because the defect was a missing case, not a wrong comparison.
 *
 *         `partitionIssues` is pinned alongside it: the renderer decides which
 *         heading to print from this split, and #910's second site was that
 *         decision not existing at all.
 * @covers AC-910-02, AC-910-03, AC-910-04
 */
import { describe, it, expect } from 'vitest';

import { isHealthy, partitionIssues, verdictLine } from '../python-health-verdict';

describe('isHealthy', () => {
  it('AC-910-03: no Python signal is never healthy, because nothing was probed', () => {
    expect(isHealthy([], [], false)).toBe(false);
    // Even with an issue present, the answer must not change by accident: the
    // "not applicable" state is decided by the signal, not by the issue list.
    expect(isHealthy(['No virtual environment detected. Consider using venv/conda/uv.'], [], false)).toBe(false);
  });

  it('AC-910-04: a probed Python project with its required tools is healthy', () => {
    expect(isHealthy([], [], true)).toBe(true);
    expect(isHealthy(['No virtual environment detected. Consider using venv/conda/uv.'], [], true)).toBe(true);
  });

  it('AC-910-04b: a missing required tool is unhealthy', () => {
    const missing = [{ name: 'mypy' }];
    expect(isHealthy([], missing, true)).toBe(false);
  });

  it('AC-910-04c: a blocking issue is unhealthy whatever the tools say', () => {
    expect(isHealthy(['Python 3 not found. Install from https://python.org/downloads'], [], true)).toBe(false);
    expect(isHealthy(['Python 3.6.0 < 3.8.0 minimum. Upgrade recommended.'], [], true)).toBe(false);
  });

  it('AC-910-03b: an inconclusive signal is not healthy, even on a Python project', () => {
    // #792: the probe walk ran out of budget. "We could not finish looking" is
    // not "we looked and it was fine".
    expect(isHealthy([], [], true, true)).toBe(false);
  });
});

describe('verdictLine', () => {
  it('AC-910-02: the not-healthy line never uses the vocabulary of a pass', () => {
    const line = verdictLine(false);
    expect(line).not.toContain('healthy.');
    expect(line).not.toContain('✅');
    expect(line).toContain('not applicable or not verified');
  });

  it('AC-910-04: the healthy line still says so plainly', () => {
    const line = verdictLine(true);
    expect(line).toContain('✅');
    expect(line).toContain('healthy');
  });
});

describe('partitionIssues', () => {
  it('AC-910-02: a convenience note is separated from a blocking issue', () => {
    const { blocking, notes } = partitionIssues([
      'No virtual environment detected. Consider using venv/conda/uv.',
      'pip not available. Install: python -m ensurepip',
    ]);

    expect(notes).toEqual(['No virtual environment detected. Consider using venv/conda/uv.']);
    expect(blocking).toEqual(['pip not available. Install: python -m ensurepip']);
  });

  it('AC-910-02b: the two lists are exactly the input, with nothing dropped', () => {
    // A split that silently loses an issue would restore the very defect this
    // file exists to prevent: an evidence line the verdict never saw.
    const issues = [
      'Python 3 not found. Install from https://python.org/downloads',
      'No virtual environment detected. Consider using venv/conda/uv.',
      'Required tools missing: mypy. Install: python -m pip install mypy',
    ];
    const { blocking, notes } = partitionIssues(issues);

    expect([...notes, ...blocking].sort()).toEqual([...issues].sort());
  });
});
