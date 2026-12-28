/**
 * @test REQ-987
 * @intent semgrep 1.171 ignores .semgrepignore entirely when files are passed
 *         as explicit targets. The shell gate-10 already works around this by
 *         passing each staged file's directory + --include basename; the TS
 *         gate-9 passed raw file paths, so `check --all` re-reported reviewed
 *         findings (#987). Pin the directory+include shape behaviorally.
 * @covers AC-987-01
 */

import { describe, it, expect } from 'vitest';
import { semgrepInvocation } from '../gate-9';

describe('Gate 9 semgrep target shape (#987)', () => {
  it('AC-987-01: passes directory targets with --include basenames, not file paths', () => {
    const invocation = semgrepInvocation(
      { path: '/usr/bin/semgrep' },
      ['src/a.ts', 'src/b.ts', 'root.py'],
    );
    const args = invocation.args;
    // No raw file path may appear as a target.
    expect(args).not.toContain('src/a.ts');
    expect(args).not.toContain('root.py');
    // Directory targets, deduped.
    const targets = args.filter((a) => a.startsWith('./') || a === '.');
    expect(targets).toEqual(['./src', '.']);
    // One --include per file basename.
    expect(args).toContain('--include=a.ts');
    expect(args).toContain('--include=b.ts');
    expect(args).toContain('--include=root.py');
    // JSON output stays last-ish and config is intact.
    expect(args).toContain('--json');
    expect(args).toContain('--config=p/security-audit');
  });

  it('AC-987-02: reverse — a single root-level file targets the repo root', () => {
    const invocation = semgrepInvocation({ path: 'semgrep' }, ['top.ts']);
    expect(invocation.args).toContain('.');
    expect(invocation.args).not.toContain('top.ts');
    expect(invocation.args).toContain('--include=top.ts');
  });

  it('#1188: absolute --all paths become repo-relative targets, never .//home', () => {
    const invocation = semgrepInvocation(
      { path: '/usr/bin/semgrep' },
      ['/home/bull/project/src/App.ts', '/home/bull/project/root.py'],
      '/home/bull/project',
    );
    const args = invocation.args;
    const targets = args.filter((a) => a.startsWith('./') || a === '.');
    expect(targets).toEqual(['./src', '.']);
    expect(args).toContain('--include=App.ts');
    expect(args).toContain('--include=root.py');
    expect(args.join(' ')).not.toContain('.//home');
  });
});
