/**
 * @test REQ-CHECK-ALL-BASH-SCOPE `check --all` must hand a bash gate body the
 *       whole tracked tree, not an empty staged diff.
 * @intent #970 S3 made `check --all` able to invoke a `preCommitOnly` gate body
 *         (githooks/gate-entries/gate-N-entry.sh) through `runBashGate`. But the
 *         call site passed no scope: `runGate(...)` got
 *         `{ scope: mode === 'full' ? 'all' : 'diff' }` while `runBashGate(gateId,
 *         target)` got nothing, and its context builder reads
 *         `git diff --cached`. Measured on a clean tree (v0.41.145):
 *
 *             $ xp-gate check . --all
 *             Gate 1: Code Quality
 *             ⏭️  SKIPPED - Code quality: no changed code files in this run (scope: diff).
 *
 *         A gate that analysed nothing must not be counted as a pass, and the
 *         whole point of `--all` is that the tree is in scope. `--allow-exec`
 *         showed the same SKIP for Gate 5/9.
 *
 * @covers AC-CHECK-ALL-BASH-01 the call site passes the scope to the bash path
 * @covers AC-CHECK-ALL-BASH-02 the bash path injects the whole tracked tree
 * @covers AC-CHECK-ALL-BASH-03 context cutoff requires the payload, not only READY
 * @covers AC-CHECK-ALL-BASH-04 anti-vacuity: diff scope keeps the staged diff
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CHECK_JS = path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js');
const GATE_RUNNER_JS = path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-runner.js');
const ENTRY_RUNNER_SH = path.join(REPO_ROOT, 'githooks', 'lib', 'gate-entry-runner.sh');

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('REQ-CHECK-ALL-BASH-SCOPE runBashGate receives the scope', () => {
  it('AC-CHECK-ALL-BASH-01: the --all call site passes the scope to runBashGate', () => {
    const src = read(CHECK_JS);
    // The bash arm and the TS arm must resolve the same value. A call that omits
    // the third argument is exactly what produced the scope: diff SKIP.
    expect(src).toMatch(/runBashGate\(gateId,\s*target,\s*\{\s*scope\s*\}/);
    // #1127: the --all call site wraps the bash gate in runBashGateWithVerdict
    // (so a SKIP body exiting 0 is not tallied as PASS) and still passes scope.
    expect(src).toMatch(/runBashGateWithVerdict\(gate\.id,\s*target,\s*mode === 'full'/);
    // #1188: the TS arm must read the gate's verdict status file too (a TS gate
    // that reports SKIP exits 0); runGateWithVerdict carries the same scope.
    expect(src).toMatch(/runGateWithVerdict\(gate\.id,\s*target,\s*\{\s*scope:/);
  });

  it('AC-CHECK-ALL-BASH-02: the bash path injects XP_STAGED_ACM under scope all', () => {
    const src = read(GATE_RUNNER_JS);
    // gate-context.sh reads XP_STAGED_ACM as the change set before falling back
    // to `git diff --cached`. Under --all the whole tracked tree goes there.
    expect(src).toMatch(/XP_STAGED_ACM\s*:/);
    expect(src).toMatch(/resolveAllModeChangedFiles/);
    // Under diff it must NOT be set, or a commit would scan the whole tree.
    expect(src).toMatch(/allMode\s*\?\s*\{[^}]*XP_STAGED_ACM/);
  });

  it('AC-CHECK-ALL-BASH-03: the context cutoff requires the payload variables', () => {
    const sh = read(ENTRY_RUNNER_SH);
    // The CLI spawns one bash per gate and propagates only XP_GATE_CONTEXT_READY.
    // A child inheriting READY without CHANGED_FILES used to skip the build and
    // read an empty diff. The guard must check the payload.
    expect(sh).toMatch(/XP_GATE_CONTEXT_READY[^\n]*\n?[^\n]*CHANGED_FILES/);
    expect(sh).toMatch(/-n "\$\{CHANGED_FILES\+x\}"/);
    expect(sh).toMatch(/-n "\$\{RAW_CHANGED_FILES\+x\}"/);
  });

  it('AC-CHECK-ALL-BASH-04 (reverse): diff scope does not inject the whole tree', () => {
    const src = read(GATE_RUNNER_JS);
    // Guard against a "fix" that sets XP_STAGED_ACM unconditionally: that would
    // make every commit scan the whole tree and mark unrelated gates as changed.
    expect(src).not.toMatch(/XP_STAGED_ACM\s*:\s*resolveAllModeChangedFiles/);
  });
});
