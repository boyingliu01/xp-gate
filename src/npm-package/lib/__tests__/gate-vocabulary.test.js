/**
 * @test REQ-GATE-STATUS-VOCABULARY
 * @intent The six-state gate status vocabulary (design §4.2) is one table.
 *         Exit codes, tally buckets, check-result statuses and the TS status
 *         file mapping all derive from it, so SKIP / NOT_CHECKED / ERROR stay
 *         distinct and none of them can be read as PASS. A tool that is absent
 *         surfaces as NOT_CHECKED with its name and an install hint.
 * @covers AC-GATEVOCAB-01 AC-GATEVOCAB-02 AC-GATEVOCAB-03
 */
'use strict';

const vocabulary = require('../gate-vocabulary.js');
const { RESULT_STATUSES } = require('../check-catalog.js');
const { CODE_BUCKETS, bucketFor } = require('../check-tally.js');
const {
  GATE_WARN_EXIT, GATE_NOT_CHECKED_EXIT, GATE_ERROR_EXIT, GATE_NOT_RUN,
} = require('../gate-exit-codes.js');

describe('REQ-GATE-STATUS-VOCABULARY unified status table', () => {
  it('AC-GATEVOCAB-01: every status has one exit code, bucket and result status', () => {
    expect(vocabulary.STATUSES).toEqual([
      'PASS', 'WARN', 'BLOCK', 'SKIP', 'NOT_CHECKED', 'ERROR',
    ]);
    const seenExits = new Set();
    for (const status of vocabulary.STATUSES) {
      const entry = vocabulary.TABLE[status];
      expect(entry.exitCode, status).toBeDefined();
      expect(entry.bucket, status).toBeTruthy();
      expect(entry.resultStatus, status).toBeTruthy();
      // One exit code per status; SKIP uses its own string sentinel.
      if (typeof entry.exitCode === 'number') expect(seenExits.has(entry.exitCode), `${status} reuses exit code`).toBe(false);
      seenExits.add(entry.exitCode);
      expect(vocabulary.exitCodeFromStatus(status)).toBe(entry.exitCode);
      expect(vocabulary.bucketFromStatus(status)).toBe(entry.bucket);
    }
    expect(GATE_WARN_EXIT).toBe(3);
    expect(GATE_NOT_CHECKED_EXIT).toBe(4);
    expect(GATE_ERROR_EXIT).toBe(2);
    expect(GATE_NOT_RUN).toBe(vocabulary.SKIP_SENTINEL);
  });

  it('AC-GATEVOCAB-02: SKIP, NOT_CHECKED and ERROR are distinct and never PASS', () => {
    expect(vocabulary.STATUSES.filter((status) => vocabulary.isPass(status))).toEqual(['PASS']);
    expect(vocabulary.TABLE.SKIP.exitCode).not.toBe(0);
    expect(vocabulary.TABLE.NOT_CHECKED.exitCode).not.toBe(vocabulary.TABLE.SKIP.exitCode);
    expect(vocabulary.TABLE.ERROR.exitCode).not.toBe(0);
    expect(vocabulary.TABLE.SKIP.bucket).toBe('skipped');
    expect(vocabulary.TABLE.NOT_CHECKED.bucket).toBe('notChecked');
    expect(vocabulary.TABLE.ERROR.bucket).toBe('failed');
    expect(vocabulary.isBlocking('ERROR')).toBe(true);
    expect(vocabulary.isBlocking('NOT_CHECKED')).toBe(false);
    expect(vocabulary.requiresReason('SKIP')).toBe(true);
    expect(vocabulary.requiresReason('NOT_CHECKED')).toBe(true);
    expect(vocabulary.requiresReason('PASS')).toBe(false);
  });

  it('AC-GATEVOCAB-02: exit codes and status-file strings map through the same table', () => {
    expect(vocabulary.statusFromExitCode(0)).toBe('PASS');
    expect(vocabulary.statusFromExitCode(3)).toBe('WARN');
    expect(vocabulary.statusFromExitCode(1)).toBe('BLOCK');
    expect(vocabulary.statusFromExitCode(4)).toBe('NOT_CHECKED');
    expect(vocabulary.statusFromExitCode(2)).toBe('ERROR');
    expect(vocabulary.statusFromExitCode('NOT_RUN')).toBe('SKIP');
    // Unknown codes fail closed, never pass.
    expect(vocabulary.statusFromExitCode(99)).toBe('ERROR');
    expect(vocabulary.statusFromExitCode(undefined)).toBe('ERROR');

    expect(vocabulary.verdictFromStatusFile('PASS')).toBe(0);
    expect(vocabulary.verdictFromStatusFile('SKIP')).toBe('NOT_RUN');
    expect(vocabulary.verdictFromStatusFile('NOT_CHECKED')).toBe(4);
    expect(vocabulary.verdictFromStatusFile('WARN')).toBe(3);
    expect(vocabulary.verdictFromStatusFile('BLOCK')).toBe(1);
    expect(vocabulary.verdictFromStatusFile('ERROR')).toBe(2);
    expect(vocabulary.verdictFromStatusFile(undefined)).toBe(0);

    expect(bucketFor(0)).toBe('passed');
    expect(bucketFor(3)).toBe('warned');
    expect(bucketFor(1)).toBe('failed');
    expect(bucketFor(2)).toBe('failed');
    expect(bucketFor(4)).toBe('notChecked');
    expect(bucketFor('NOT_RUN')).toBe('skipped');
    // Every numeric vocabulary exit code has a bucket row (derived, not restated).
    for (const [code, bucket] of CODE_BUCKETS) {
      expect(bucketFor(code)).toBe(bucket);
    }
  });

  it('AC-GATEVOCAB-03: the check-result status set is derived from the vocabulary and NOT_CHECKED names the tool', () => {
    expect([...RESULT_STATUSES].sort()).toEqual(['clean', 'error', 'findings', 'not_applicable', 'tool_missing']);
    expect(vocabulary.TABLE.NOT_CHECKED.resultStatus).toBe('tool_missing');
    expect(vocabulary.TABLE.SKIP.resultStatus).toBe('not_applicable');

    const jscpd = vocabulary.formatToolMissing('jscpd', 'not on PATH');
    expect(jscpd).toContain('missing tool: jscpd');
    expect(jscpd).toContain('install:');
    expect(jscpd).toContain('jscpd');
    expect(jscpd).toContain('not on PATH');

    const unknown = vocabulary.formatToolMissing('some-new-tool');
    expect(unknown).toContain('missing tool: some-new-tool');
    expect(unknown).toContain('install');

    // A NOT_CHECKED check that is not a known tool must not be told to install itself.
    const notChecked = vocabulary.formatToolMissing('architecture', 'gate reported NOT_CHECKED');
    expect(notChecked).toContain('gate reported NOT_CHECKED');
    expect(notChecked).not.toContain('missing tool: architecture');
  });
});

describe('AC-GATEVOCAB-05: NOT_CHECKED is fail-closed in gate policy', () => {
  it('tool_missing produces a gate failure, never a pass', () => {
    const { evaluateGatePolicy } = require('../gate-policy.js');
    const config = { gates: { G_SECRET: { policy: { blocking: 'block' } } } };
    const plan = { nodes: [{ key: 'secret-scanning/full', check: 'secret-scanning', mode: 'full', gate: 'G_SECRET' }] };
    const results = { 'secret-scanning/full': { check: 'secret-scanning', mode: 'full', status: 'tool_missing', errors: 0, warnings: 0, findings: [], detail: 'gitleaks missing' } };
    const outcome = evaluateGatePolicy({ scenario: 'pre-push', plan, results, config, changedFiles: [] });
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.failures.some((f) => f.check === 'secret-scanning')).toBe(true);
  });
});
