import { describe, it, expect } from 'vitest';
import { e2eBlockGate } from '../test-layers-e2e';

describe('test-layers E2E release gate (#1182)', () => {
  it('does nothing when --e2e was not requested', () => {
    const r = e2eBlockGate(process.cwd(), null, false);
    expect(r.evidence.requested).toBe(false);
    expect(r.findings).toEqual([]);
  });

  it('fails closed with e2e_missing when no command is declared', () => {
    const r = e2eBlockGate(process.cwd(), null, true);
    expect(r.findings).toContainEqual(expect.objectContaining({ kind: 'e2e_missing' }));
  });

  it('runs the declared command and records exit evidence', () => {
    const strategy = { e2e: { command: ['node', '-e', 'process.exit(0)'] } };
    const r = e2eBlockGate(process.cwd(), strategy, true);
    expect(r.evidence.executed).toBe(true);
    expect(r.evidence.exit_code).toBe(0);
    expect(r.findings).toEqual([]);
  });

  it('blocks a failed command and records its exit code', () => {
    const strategy = { e2e: { command: ['node', '-e', 'process.exit(7)'] } };
    const r = e2eBlockGate(process.cwd(), strategy, true);
    expect(r.evidence.exit_code).toBe(7);
    expect(r.findings).toContainEqual(expect.objectContaining({ kind: 'e2e_failed' }));
  });

  it('honours an explicit not_applicable declaration', () => {
    const r = e2eBlockGate(process.cwd(), { e2e: { not_applicable: true } }, true);
    expect(r.evidence.not_applicable).toBe(true);
    expect(r.findings).toEqual([]);
  });
});
