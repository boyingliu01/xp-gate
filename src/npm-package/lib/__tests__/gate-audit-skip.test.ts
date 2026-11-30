/**
 * @test REQ-AUDIT-SKIP-DISTINGUISHABLE
 * @intent The audit journal could not tell PASS from SKIP, and both counted as
 *         a pass.
 *
 *         record_gate_audit received the gate's real status as its third
 *         argument and threw it away:
 *
 *             local gate_result="true"
 *             if [ "$passed" != "PASS" ] && [ "$passed" != "SKIP" ]; then
 *               gate_result="false"
 *             fi
 *
 *         So every SKIP row was written as passed=true. aggregateByGate then
 *         computes pass_pct as passed/total, which means a gate that skipped
 *         every single time reported a 100% pass rate while never having checked
 *         anything.
 *
 *         Measured: a deselected gate-11 wrote `"passed":true` with nothing else
 *         distinguishing it from a real pass.
 *
 *         The fix keeps `passed` exactly as it was — it answers "did this gate
 *         block?", which is still the right question for the retry streak, whose
 *         awk reads `"passed":false`. What is added is the status the gate
 *         actually reached, so a consumer can tell the three states apart.
 *
 * @covers AC-AUDIT-SKIP-01 AC-AUDIT-SKIP-02
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aggregateByGate, findSkipPassedViolations, replaySkipPassedViolations } from '../gate-audit.js';
import type { GateAuditEntry } from '../gate-audit.js';

function entry(over: Partial<GateAuditEntry>): GateAuditEntry {
  return {
    timestamp: '2026-11-18T00:00:00.000Z',
    gate_id: 'gate-1',
    gate_name: 'lint',
    passed: true,
    issues_found: 0,
    duration_ms: 10,
    trigger: 'commit',
    repo_path: '/repo',
    commit_hash: 'abc',
    ...over,
  } as GateAuditEntry;
}

describe('REQ-AUDIT-SKIP-DISTINGUISHABLE', () => {
  it('AC-AUDIT-SKIP-01: a SKIP row is distinguishable from a PASS row', () => {
    // Both rows have passed=true -- that is the existing, deliberate schema.
    const rows: GateAuditEntry[] = [
      entry({ gate_status: 'PASS' }),
      entry({ gate_status: 'SKIP' }),
    ];

    const buckets = aggregateByGate(rows);
    const b = buckets.get('gate-1');
    expect(b).toBeDefined();
    // The status must survive into the aggregate; without it these two rows are
    // byte-identical as far as any consumer is concerned.
    expect(b?.skipped).toBe(1);
    expect(b?.verified).toBe(1);
  });

  it('AC-AUDIT-SKIP-02: a gate that only ever skips does not look like a gate that passes', () => {
    const rows: GateAuditEntry[] = [
      entry({ gate_id: 'gate-11', gate_status: 'SKIP' }),
      entry({ gate_id: 'gate-11', gate_status: 'SKIP' }),
      entry({ gate_id: 'gate-11', gate_status: 'SKIP' }),
    ];

    const b = aggregateByGate(rows).get('gate-11');
    // verified counts only rows where something was actually evaluated.
    expect(b?.verified).toBe(0);
    expect(b?.skipped).toBe(3);
    // The old metric must still read 100% -- it answers a different question,
    // and changing it here would silently move every historical number.
    expect(b?.passed).toBe(3);
  });
});

/**
 * #866: the third state is only real if something goes RED when it is violated.
 *
 * `aggregateByGate` counts SKIP and PASS rows separately, and `passed` stays
 * true for both because the retry streak reads it. That is the deliberate
 * schema. What was missing is an ASSERTION: nothing anywhere forced
 * `gate_status === 'SKIP'` to imply `passed === false`, so a "nothing was
 * checked" row kept its pass in every metric built on `passed`.
 *
 * Making `passed` false for SKIP would move every historical number and break
 * the streak, so the two questions stay separate: `passed` keeps meaning "did
 * this gate block?", and this new predicate names the rows where the pair is
 * self-contradictory.
 */
describe('REQ-866 the SKIP/passed pair is checked, not merely stored', () => {
  it('AC-866-01: a SKIP row with passed=true is reported as a violation', () => {
    const rows: GateAuditEntry[] = [
      entry({ gate_id: 'gate-11', gate_status: 'SKIP', passed: true }),
    ];

    const violations = findSkipPassedViolations(rows);
    expect(violations).toHaveLength(1);
    expect(violations[0].gate_id).toBe('gate-11');
    // The index is carried so a caller replaying a journal can name the LINE,
    // which is what makes the count actionable rather than just a number.
    expect(violations[0].index).toBe(0);
  });

  it('AC-866-02 anti-vacuity: a clean journal produces NO violations', () => {
    // Without this, a predicate that reported every row would pass the case
    // above while telling the operator nothing.
    const rows: GateAuditEntry[] = [
      entry({ gate_status: 'PASS', passed: true }),
      entry({ gate_status: 'WARN', passed: true }),
      entry({ gate_status: 'SKIP', passed: false }),
    ];

    expect(findSkipPassedViolations(rows)).toEqual([]);
  });

  it('AC-866-03: a legacy row with no gate_status is not accused', () => {
    // Rows written before the field existed cannot be judged by it. Counting
    // them as violations would blame the schema for being young, which is how a
    // useful check earns a reputation for noise and gets switched off.
    const rows: GateAuditEntry[] = [entry({ passed: true })];
    expect(findSkipPassedViolations(rows)).toEqual([]);
  });
});

describe('REQ-866 replaying a real journal', () => {
  /** Write a journal under a scratch root and replay it. */
  function replay(rows: GateAuditEntry[]) {
    const root = mkdtempSync(join(tmpdir(), 'audit-replay-'));
    try {
      mkdirSync(join(root, '.xp-gate'), { recursive: true });
      writeFileSync(join(root, '.xp-gate', 'audit.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return replaySkipPassedViolations(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('AC-866-04: counts violations per gate, most frequent first', () => {
    const result = replay([
      entry({ gate_id: 'gate-2', gate_status: 'SKIP', passed: true }),
      entry({ gate_id: 'gate-2', gate_status: 'SKIP', passed: true }),
      entry({ gate_id: 'gate-7', gate_status: 'SKIP', passed: true }),
      entry({ gate_id: 'gate-1', gate_status: 'PASS', passed: true }),
    ]);

    expect(result.total).toBe(4);
    expect(result.violations).toHaveLength(3);
    // Ordered by count so the report leads with the worst offender.
    expect(result.byGate[0]).toEqual({ gate_id: 'gate-2', count: 2 });
    expect(result.byGate[1]).toEqual({ gate_id: 'gate-7', count: 1 });
    expect(result.byGate.map((g) => g.gate_id)).not.toContain('gate-1');
  });

  it('AC-866-05: a missing journal is zero, not an error', () => {
    // `xp-gate audit --stats` runs on machines that have never committed. Throwing
    // here would make a diagnostic into a crash.
    const root = mkdtempSync(join(tmpdir(), 'audit-empty-'));
    try {
      const result = replaySkipPassedViolations(root);
      expect(result.total).toBe(0);
      expect(result.violations).toEqual([]);
      expect(result.byGate).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
