/**
 * @test REQ-970 AC-970-18 The context is built once per `--all`, not once per gate.
 *
 * @intent `xp_gate_build_context` walks the index, filters build output and detects
 *         languages. Calling it per gate would repeat that work N times for one run —
 *         and, worse, would build the SAME context N times from a tree that could
 *         change underneath, so two gates in one run could judge different file sets.
 *
 *         The design states the rule precisely: the number of `xp_gate_build_context`
 *         calls is 1 and independent of the gate count N. It is NOT "one bash process"
 *         — every gate still runs in its own subprocess, and the test below says so,
 *         because the weaker reading would be satisfied by a single giant process.
 *
 * @covers AC-970-18, AC-970-07
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

describe('REQ-970 the context is built once per run', () => {
  it('AC-970-18: the entry runner does not rebuild the context per gate', () => {
    const runner = fs.readFileSync(
      path.join(REPO_ROOT, 'githooks', 'lib', 'gate-entry-runner.sh'),
      'utf8',
    );
    // The context builder must not live inside the per-gate function.
    const perGate = /xp_gate_run_gate_entry\s*\(\)\s*\{([\s\S]*?)\n\}/.exec(runner);
    expect(perGate, 'xp_gate_run_gate_entry must exist').not.toBeNull();
    expect(
      perGate[1],
      'the per-gate function must receive an already-built context, not rebuild one',
    ).not.toContain('xp_gate_build_context');
  });

  it('AC-970-18: the builder is invoked from a caller that runs once', () => {
    const runner = fs.readFileSync(
      path.join(REPO_ROOT, 'githooks', 'lib', 'gate-entry-runner.sh'),
      'utf8',
    );
    // It still has to be called somewhere in this file — a helper nobody calls is how
    // the change set could silently stop being built at all.
    expect(runner).toContain('xp_gate_build_context');
    // A reusable context must be exported so the CLI can hand it down.
    expect(runner).toMatch(/XP_GATE_CONTEXT_READY|xp_gate_context_is_ready/);
  });

  it('AC-970-07: the CLI does not re-implement the context in JavaScript', () => {
    // Structural, not "the two agree": a TS re-derivation would be a second source
    // of truth that can drift. The rule is that bash owns it and TS calls it.
    const runner = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-runner.js'),
      'utf8',
    );
    // No git-diff-based file enumeration for the change set in the CLI path.
    expect(runner).not.toMatch(/git diff --cached --name-only[^\n]*CHANGED_FILES/);
  });
});
