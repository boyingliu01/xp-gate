/**
 * @test Gate Audit Logger
 * @intent Verify JSONL audit logging for quality gate executions
 * @covers AUDIT-001-01, AUDIT-001-02, AUDIT-001-03, AUDIT-001-04, AUDIT-001-05, AUDIT-001-06
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  appendAuditEntry,
  readTailEntries,
  computeStats,
  rotateIfNeeded,
  parseCliOptions,
  getCommitHash,
  resolveCommitHash,
  stageAuditEntry,
  flushPendingAudit,
  sanitizeDurationMs,
  computeAnomalies,
  AUDIT_ANOMALY_SINCE,
  type GateAuditEntry,
} from '../gate-audit';

const TEST_DIR = join(process.cwd(), '.xp-gate-test');

function makeEntry(overrides: Partial<GateAuditEntry> = {}): GateAuditEntry {
  return {
    timestamp: new Date().toISOString(),
    gate_id: 'gate-1',
    gate_name: 'code-quality',
    passed: true,
    issues_found: 0,
    duration_ms: 100,
    trigger: 'commit',
    repo_path: TEST_DIR,
    commit_hash: 'abc123',
    ...overrides,
  };
}

describe('gate-audit', () => {
  beforeEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true, force: true });
    }
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true, force: true });
    }
  });

  describe('appendAuditEntry', () => {
    it('should create .xp-gate/ directory on first write', () => {
      const repoRoot = join(TEST_DIR, 'new-project');
      appendAuditEntry(makeEntry({ repo_path: repoRoot }), repoRoot);
      expect(existsSync(join(repoRoot, '.xp-gate'))).toBe(true);
    });

    it('should write valid JSONL', () => {
      const repoRoot = join(TEST_DIR, 'jsonl-test');
      const entry = makeEntry({ repo_path: repoRoot, gate_id: 'gate-2', gate_name: 'dup-code' });
      appendAuditEntry(entry, repoRoot);

      const logPath = join(repoRoot, '.xp-gate', 'audit.jsonl');
      expect(existsSync(logPath)).toBe(true);

      const content = readFileSync(logPath, 'utf8').trim();
      const parsed = JSON.parse(content) as GateAuditEntry;
      expect(parsed.gate_id).toBe('gate-2');
      expect(parsed.gate_name).toBe('dup-code');
      expect(typeof parsed.timestamp).toBe('string');
    });

    it('should append multiple entries as separate lines', () => {
      const repoRoot = join(TEST_DIR, 'multi-test');
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1' }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-2' }), repoRoot);

      const logPath = join(repoRoot, '.xp-gate', 'audit.jsonl');
      const lines = readFileSync(logPath, 'utf8').trim().split('\n');
      expect(lines.length).toBe(2);
      expect(JSON.parse(lines[0]).gate_id).toBe('gate-1');
      expect(JSON.parse(lines[1]).gate_id).toBe('gate-2');
    });

    it('should never throw even when filesystem is broken', () => {
      const badPath = '/nonexistent/path/that/cannot/exist/for/real';
      expect(() => appendAuditEntry(makeEntry({ repo_path: badPath }), badPath)).not.toThrow();
    });
  });

  describe('readTailEntries', () => {
    it('should return last N entries', () => {
      const repoRoot = join(TEST_DIR, 'tail-test');
      for (let i = 1; i <= 30; i++) {
        appendAuditEntry(
          makeEntry({ repo_path: repoRoot, gate_id: `gate-${i % 3}`, duration_ms: i * 10 }),
          repoRoot,
        );
      }

      const tail = readTailEntries(5, repoRoot);
      expect(tail.length).toBe(5);
      expect(tail[0].duration_ms).toBe(260);
      expect(tail[4].duration_ms).toBe(300);
    });

    it('should return empty array when log does not exist', () => {
      const result = readTailEntries(10, join(TEST_DIR, 'empty-project'));
      expect(result).toEqual([]);
    });

    it('should default to 20 entries', () => {
      const repoRoot = join(TEST_DIR, 'default-tail');
      for (let i = 0; i < 50; i++) {
        appendAuditEntry(makeEntry({ repo_path: repoRoot, duration_ms: i }), repoRoot);
      }
      const tail = readTailEntries(undefined, repoRoot);
      expect(tail.length).toBe(20);
    });

    it('should skip malformed JSON lines', () => {
      const repoRoot = join(TEST_DIR, 'malformed-tail');
      const logDir = join(repoRoot, '.xp-gate');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'audit.jsonl'),
        `not-json\n${JSON.stringify(makeEntry({ repo_path: repoRoot, gate_id: 'gate-valid' }))}\n`,
        'utf8',
      );
      const tail = readTailEntries(10, repoRoot);
      expect(tail.length).toBe(1);
      expect(tail[0].gate_id).toBe('gate-valid');
    });

    it('should return empty array for empty log file', () => {
      const repoRoot = join(TEST_DIR, 'empty-log');
      const logDir = join(repoRoot, '.xp-gate');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, 'audit.jsonl'), '', 'utf8');
      expect(readTailEntries(10, repoRoot)).toEqual([]);
    });
  });

  describe('computeStats', () => {
    it('should aggregate per-gate statistics correctly', () => {
      const repoRoot = join(TEST_DIR, 'stats-test');
      // gate-1: 3 runs, 2 passed, durations 100+200+300
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', passed: true, duration_ms: 100 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', passed: true, duration_ms: 200 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', passed: false, duration_ms: 300 }), repoRoot);
      // gate-2: 2 runs, 2 passed
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-2', passed: true, duration_ms: 50 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-2', passed: true, duration_ms: 150 }), repoRoot);

      const stats = computeStats(repoRoot);
      expect(stats.length).toBe(2);

      const g1 = stats.find(s => s.gate_id === 'gate-1')!;
      expect(g1.pass_pct).toBe('66.7%');
      expect(g1.avg_ms).toBe(200);

      const g2 = stats.find(s => s.gate_id === 'gate-2')!;
      expect(g2.pass_pct).toBe('100.0%');
      expect(g2.avg_ms).toBe(100);
    });

    it('should return empty array when no log exists', () => {
      const result = computeStats(join(TEST_DIR, 'no-stats'));
      expect(result).toEqual([]);
    });

    it('should calculate avg_issues correctly', () => {
      const repoRoot = join(TEST_DIR, 'issues-test');
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-3', issues_found: 5 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-3', issues_found: 3 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-3', issues_found: 0 }), repoRoot);

      const stats = computeStats(repoRoot);
      expect(stats[0].avg_issues).toBe(2.67);
    });

    it('should return empty array for empty stats log', () => {
      const repoRoot = join(TEST_DIR, 'empty-stats-log');
      const logDir = join(repoRoot, '.xp-gate');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, 'audit.jsonl'), '', 'utf8');
      expect(computeStats(repoRoot)).toEqual([]);
    });

    it('should skip malformed lines during stats aggregation', () => {
      const repoRoot = join(TEST_DIR, 'malformed-stats');
      const logDir = join(repoRoot, '.xp-gate');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'audit.jsonl'),
        `${JSON.stringify(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1' }))}\n{bad json}\n`,
        'utf8',
      );
      const stats = computeStats(repoRoot);
      expect(stats).toHaveLength(1);
      expect(stats[0].gate_id).toBe('gate-1');
    });
  });

  describe('duration_anomaly handling', () => {
    it('should exclude duration_anomaly entries from avg_ms calculation', () => {
      const repoRoot = join(TEST_DIR, 'anomaly-avg-test');
      // 2 normal entries: 100ms + 200ms → avg 150ms
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', duration_ms: 100 }), repoRoot);
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', duration_ms: 200 }), repoRoot);
      // 1 anomalous entry: should be excluded from avg
      appendAuditEntry(
        makeEntry({ repo_path: repoRoot, gate_id: 'gate-1', duration_ms: 1784536915891, duration_anomaly: true }),
        repoRoot,
      );

      const stats = computeStats(repoRoot);
      const g1 = stats.find(s => s.gate_id === 'gate-1')!;
      // avg should be (100+200)/2 = 150, NOT (100+200+1784536915891)/3
      expect(g1.avg_ms).toBe(150);
    });

    it('should count anomaly entries separately in stats output', () => {
      const repoRoot = join(TEST_DIR, 'anomaly-count-test');
      appendAuditEntry(makeEntry({ repo_path: repoRoot, gate_id: 'gate-5', duration_ms: 500 }), repoRoot);
      appendAuditEntry(
        makeEntry({ repo_path: repoRoot, gate_id: 'gate-5', duration_ms: 9999999999999, duration_anomaly: true }),
        repoRoot,
      );
      appendAuditEntry(
        makeEntry({ repo_path: repoRoot, gate_id: 'gate-5', duration_ms: 8888888888888, duration_anomaly: true }),
        repoRoot,
      );

      const stats = computeStats(repoRoot);
      const g5 = stats.find(s => s.gate_id === 'gate-5')!;
      expect(g5.anomaly_count).toBe(2);
      // avg_ms only from the 1 normal entry
      expect(g5.avg_ms).toBe(500);
    });
  });

  describe('CLI helpers', () => {
    it('should parse CLI options and skip dangling flags', () => {
      expect(parseCliOptions(['--gate-id', 'gate-1', '--passed', 'true', '--dangling'])).toEqual({
        'gate-id': 'gate-1',
        passed: 'true',
      });
    });

    it('should return a commit hash string or unknown', () => {
      expect(typeof getCommitHash()).toBe('string');
    });
  });

  describe('rotateIfNeeded', () => {
    it('should not rotate when file is under 10MB', () => {
      const logPath = join(TEST_DIR, 'small-log', '.xp-gate', 'audit.jsonl');
      mkdirSync(join(TEST_DIR, 'small-log', '.xp-gate'), { recursive: true });
      writeFileSync(logPath, 'small content', 'utf8');

      rotateIfNeeded(logPath);
      expect(existsSync(logPath)).toBe(true);
      expect(existsSync(`${logPath}.1`)).toBe(false);
    });

    it('should rotate when file exceeds 10MB', () => {
      const logPath = join(TEST_DIR, 'big-log', '.xp-gate', 'audit.jsonl');
      mkdirSync(join(TEST_DIR, 'big-log', '.xp-gate'), { recursive: true });

      // Write > 10MB of data
      const bigContent = 'x'.repeat(10 * 1024 * 1024 + 100);
      writeFileSync(logPath, bigContent, 'utf8');

      rotateIfNeeded(logPath);
      expect(existsSync(`${logPath}.1`)).toBe(true);
    });

    it('should keep max 3 archives', () => {
      const logPath = join(TEST_DIR, 'archive-test', '.xp-gate', 'audit.jsonl');
      mkdirSync(join(TEST_DIR, 'archive-test', '.xp-gate'), { recursive: true });
      const bigContent = 'x'.repeat(10 * 1024 * 1024 + 100);

      // Create 3 rotations
      for (let i = 0; i < 3; i++) {
        writeFileSync(logPath, `${bigContent} round ${i}`, 'utf8');
        rotateIfNeeded(logPath);
      }

      // Should have .1, .2, .3 but NOT .4
      expect(existsSync(`${logPath}.1`)).toBe(true);
      expect(existsSync(`${logPath}.2`)).toBe(true);
      expect(existsSync(`${logPath}.3`)).toBe(true);
      expect(existsSync(`${logPath}.4`)).toBe(false);
    });
  });
  describe('pre-commit staging + post-commit flush (commit attribution)', () => {
    const NL = String.fromCharCode(10);
    const repo = () => {
      try {
        const r = join(TEST_DIR, 'attr');
        mkdirSync(r, { recursive: true });
        return r;
      } catch (err) {
        throw new Error(`cannot build the attribution repo fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    };

    it('@covers AUDIT-001-07 resolveCommitHash prefers an explicit --commit-hash', () => {
      expect(resolveCommitHash({ 'commit-hash': 'deadbeef' }, () => 'PARENT')).toBe('deadbeef');
    });

    it('@covers AUDIT-001-07 resolveCommitHash falls back to HEAD when no explicit hash', () => {
      expect(resolveCommitHash({}, () => 'HEADHASH')).toBe('HEADHASH');
    });

    it('@covers AUDIT-001-08 flushPendingAudit stamps staged entries with the real commit', () => {
      const r = repo();
      stageAuditEntry(makeEntry({ repo_path: r, gate_id: 'gate-1', commit_hash: '' }), r);
      stageAuditEntry(makeEntry({ repo_path: r, gate_id: 'gate-2', commit_hash: '' }), r);
      const logPath = join(r, '.xp-gate', 'audit.jsonl');
      expect(existsSync(logPath)).toBe(false);

      const n = flushPendingAudit(r, 'REAL_COMMIT_SHA');
      expect(n).toBe(2);

      const entries = readFileSync(logPath, 'utf8').trim().split(NL).map((l) => JSON.parse(l));
      expect(entries.map((e) => e.gate_id)).toEqual(['gate-1', 'gate-2']);
      expect(entries.every((e) => e.commit_hash === 'REAL_COMMIT_SHA')).toBe(true);
      expect(existsSync(join(r, '.xp-gate', 'audit.pending.jsonl'))).toBe(false);
    });

    it('@covers AUDIT-001-08 flush is idempotent and a no-op with nothing staged', () => {
      const r = repo();
      expect(flushPendingAudit(r, 'X')).toBe(0);
      expect(existsSync(join(r, '.xp-gate', 'audit.jsonl'))).toBe(false);
    });

    it('@covers AUDIT-001-08 a blank commit hash never invents one', () => {
      const r = repo();
      stageAuditEntry(makeEntry({ repo_path: r, gate_id: 'gate-9', commit_hash: '' }), r);
      expect(flushPendingAudit(r, '')).toBe(1);
      const e = JSON.parse(readFileSync(join(r, '.xp-gate', 'audit.jsonl'), 'utf8').trim());
      expect(e.commit_hash).toBe('');
    });

    it('@covers AUDIT-001-08 a torn pending line is dropped, not fatal', () => {
      const r = repo();
      mkdirSync(join(r, '.xp-gate'), { recursive: true });
      const pp = join(r, '.xp-gate', 'audit.pending.jsonl');
      const good = JSON.stringify(makeEntry({ repo_path: r, gate_id: 'gate-3', commit_hash: '' }));
      writeFileSync(pp, good + NL + '{ broken' + NL, 'utf8');
      expect(flushPendingAudit(r, 'SHA')).toBe(1);
      const entries = readFileSync(join(r, '.xp-gate', 'audit.jsonl'), 'utf8').trim().split(NL);
      expect(entries.length).toBe(1);
    });
  });

  describe('sanitizeDurationMs (writer-side epoch guard, REQ-B backstop)', () => {
    it('@covers AUDIT-001-09 keeps a plausible duration untouched', () => {
      expect(sanitizeDurationMs(1234)).toEqual({ duration_ms: 1234 });
      expect(sanitizeDurationMs(0)).toEqual({ duration_ms: 0 });
    });

    it('@covers AUDIT-001-09 null stays null with no reason', () => {
      expect(sanitizeDurationMs(null)).toEqual({ duration_ms: null });
    });

    it('@covers AUDIT-001-09 an epoch-sized duration is rejected, not stored as a number', () => {
      // end - 0 == Date.now() ~= 1.7e12 — the classic poisoned-start bug.
      const r = sanitizeDurationMs(1750000000000);
      expect(r.duration_ms).toBeNull();
      expect(r.duration_reason).toBe('poisoned_start_ms');
    });

    it('@covers AUDIT-001-09 negative or NaN durations are rejected', () => {
      expect(sanitizeDurationMs(-5).duration_reason).toBe('poisoned_start_ms');
      expect(sanitizeDurationMs(Number.NaN).duration_reason).toBe('poisoned_start_ms');
    });
  });

  describe('computeAnomalies (CI ledger gate, P0-2)', () => {
    const NL = String.fromCharCode(10);
    const repo = () => {
      try {
        const r = join(TEST_DIR, 'anom');
        mkdirSync(r, { recursive: true });
        return r;
      } catch (err) {
        throw new Error(`cannot build the anomaly repo fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    };
    const write = (r: string, rows: Partial<GateAuditEntry>[]) => {
      try {
        mkdirSync(join(r, '.xp-gate'), { recursive: true });
        const lines = rows.map((x) => JSON.stringify(makeEntry({ repo_path: r, ...x }))).join(NL);
        writeFileSync(join(r, '.xp-gate', 'audit.jsonl'), lines + NL, 'utf8');
      } catch (err) {
        throw new Error(`cannot write the audit ledger in ${r}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    };

    it('@covers AUDIT-001-10 a clean ledger has zero anomalies', () => {
      const r = repo();
      write(r, [{ gate_id: 'gate-1', commit_hash: 'abc', duration_ms: 100 }]);
      const a = computeAnomalies(r);
      expect(a.total).toBe(0);
      expect(a.scanned).toBe(1);
    });

    it('@covers AUDIT-001-10 epoch duration + blank commit are both counted', () => {
      const r = repo();
      write(r, [
        { gate_id: 'gate-1', commit_hash: 'abc', duration_ms: 1750000000000 },
        { gate_id: 'gate-2', commit_hash: '', duration_ms: 100 },
        { gate_id: 'gate-3', commit_hash: 'unknown', duration_ms: 100 },
        { gate_id: 'gate-4', commit_hash: 'def', duration_ms: 50 },
      ]);
      const a = computeAnomalies(r);
      expect(a.implausible_duration).toBe(1);
      expect(a.missing_commit).toBe(2);
      expect(a.total).toBe(3);
    });

    it('@covers AUDIT-001-10 null+reason is honest, not an anomaly', () => {
      const r = repo();
      write(r, [{ gate_id: 'gate-1', commit_hash: 'abc', duration_ms: null, duration_reason: 'poisoned_start_ms' }]);
      const a = computeAnomalies(r);
      expect(a.null_with_reason).toBe(1);
      expect(a.total).toBe(0);
    });

    it('@covers AUDIT-001-10 since-scope ignores grandfathered anomalies', () => {
      const r = repo();
      write(r, [
        { gate_id: 'gate-1', commit_hash: '', duration_ms: 1750000000000, timestamp: '2020-01-01T00:00:00.000Z' },
        { gate_id: 'gate-2', commit_hash: 'abc', duration_ms: 100, timestamp: '2030-01-01T00:00:00.000Z' },
      ]);
      const all = computeAnomalies(r);
      expect(all.total).toBe(2); // old row: 1 implausible + 1 missing commit
      const scoped = computeAnomalies(r, AUDIT_ANOMALY_SINCE);
      expect(scoped.total).toBe(0);
      expect(scoped.scanned).toBe(1);
    });
  });

});
