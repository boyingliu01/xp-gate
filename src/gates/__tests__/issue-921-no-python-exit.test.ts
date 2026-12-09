/**
 * @test REQ-921 A project with no Python in it must not fail the Python gate.
 * @intent #921 reported a reverse false positive introduced by #792: a directory
 *         four or more levels deep makes the signal walk finish `inconclusive`,
 *         and `inconclusive` was folded into "not healthy", so a project with
 *         ZERO Python files exited 1.
 *
 *         The report half was fixed with #910 (it no longer claims "healthy"),
 *         but the EXIT CODE still says 1. For `xp-gate check` that is the verdict
 *         — a batch of 47 mixed-language repositories would show 40 Python
 *         failures for projects that contain no Python at all.
 *
 *         Three states must stay distinct, and only one of them is a failure:
 *
 *           no Python signal          -> not applicable, exit 0  (nothing to check)
 *           Python present, tools ok  -> healthy,        exit 0
 *           Python present, broken    -> not healthy,    exit 1  (a real finding)
 *
 *         The `inconclusive` state is the interesting one: the walk ran out of
 *         budget, so "no Python found" is not a fact. It must not be reported as
 *         healthy (that was #792's point) and it must not be reported as a
 *         failure either, because nothing about the PROJECT was established.
 * @covers AC-921-01, AC-921-02, AC-921-03, AC-921-04
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkPythonHealth } from '../python-health';
import { exitStatusFor, verdictLine } from '../python-health-verdict';

/** A project with one non-source file and a directory chain `depth` deep. */
function projectWithDepth(name: string, depth: number): string {
  const dir = mkdtempSync(join(tmpdir(), `issue-921-${name}-`));
  try {
    const deep = join(dir, ...Array.from({ length: depth }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'note.txt'), 'x=1\n');
  } catch (err) {
    throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

describe('#921 no Python is not a Python failure', () => {
  const dirs: string[] = [];
  const track = (d: string) => {
    dirs.push(d);
    return d;
  };

  // Clean up every fixture, including when an assertion throws.
  afterAll(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('AC-921-01: a deep directory with no Python is not "healthy"', () => {
    // #792's requirement, still enforced: an exhausted walk is not evidence of
    // absence, so claiming healthy would be the fail-open #792 removed.
    const result = checkPythonHealth(track(projectWithDepth('deep', 6)));
    expect(result.healthy).toBe(false);
  });

  it('AC-921-02: …and it is not a FAILURE either', () => {
    // The half #921 is about. Nothing about the PROJECT was established, so the
    // run must not report the project as broken.
    const result = checkPythonHealth(track(projectWithDepth('deep2', 6)));
    expect(exitStatusFor(result)).toBe(0);
  });

  it('AC-921-03: a shallow project with no Python behaves the same', () => {
    // Same verdict from both shapes: the depth of the tree must not decide it.
    const result = checkPythonHealth(track(projectWithDepth('shallow', 1)));
    expect(result.healthy).toBe(false);
    expect(exitStatusFor(result)).toBe(0);
  });

  it('AC-921-04: a genuinely broken Python environment still fails', () => {
    // Reverse judgement: the exit code must still be able to say "no".
    // `toolProbesRan: true` is what marks this as a Python project whose tools
    // were actually examined -- without it the case would be "not applicable"
    // and pass for the wrong reason.
    const broken = {
      healthy: false,
      toolProbesRan: true,
      issues: ['Python 3 not found. Install from https://python.org/downloads'],
    };
    expect(exitStatusFor(broken)).toBe(1);
  });

  it('AC-921-05: the notice never reads as a pass', () => {
    // The wording carries the verdict for a human. "not applicable" and
    // "healthy" must not be spellable the same way.
    expect(verdictLine(false)).not.toContain('healthy.');
    expect(verdictLine(false)).toContain('not applicable');
  });
});
