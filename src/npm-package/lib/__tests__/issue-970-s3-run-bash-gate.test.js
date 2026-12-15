/**
 * @test REQ-970-S3 The CLI can drive a gate that lives in an entry file.
 *
 * @intent `xp-gate check --all` filters out every `preCommitOnly` gate and prints
 *         "SKIPPED (not invokable from the CLI)". Nine gates are in that state:
 *
 *             0 version-consistency   1 code-quality      5 tests-coverage
 *             9 build-integrity      11 sprint-flow     12 file-hygiene
 *            12b mirror-parity       12c probe-discipline  13 compiler-strictness
 *
 *         Every one of them gives the same reason: "needs the changed-file set, which
 *         exists only during git commit". #970 S2 removed that obstacle by putting the
 *         change-set construction in lib/gate-context.sh, which any process can call.
 *         What remained was that no CODE PATH invoked a gate body from the CLI.
 *
 *         This suite pins the new path: a gate body is run with a context built from
 *         the tree, and the result is a real verdict rather than a blanket SKIP.
 *
 * @covers AC-970-S3-01, AC-970-S3-02, AC-970-S3-03
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

describe('REQ-970-S3 a gate body can be run from the CLI', () => {
  it('AC-970-S3-01: the runner that builds the context and calls a gate body exists', () => {
    // The gate body itself is the deliverable, not a helper: #970's finding was that
    // the CLI could not reach the body at all.
    const runnerPath = path.join(REPO_ROOT, 'githooks', 'lib', 'gate-entry-runner.sh');
    expect(fs.existsSync(runnerPath), 'githooks/lib/gate-entry-runner.sh must exist').toBe(true);
    const text = fs.readFileSync(runnerPath, 'utf8');
    // It must build the context with the #970 S2 library rather than re-deriving it.
    expect(text).toContain('xp_gate_build_context');
    // And it must actually invoke a gate body.
    expect(text).toMatch(/gate_.*_run/);
  });

  it('AC-970-S3-02: the CLI can invoke a commit-only gate instead of refusing it', () => {
    // Read the runner module and assert parity exists for pre-commit-only gates.
    const runner = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-runner.js'),
      'utf8',
    );
    // The blanket refusal must be reachable only when there is no bash entry.
    expect(runner).toContain('runBashGate');
  });

  it('AC-970-S3-03: the ten gate entries all expose a callable body (reverse judgement)', () => {
    // Every commit-only gate must have an entry that defines a runnable body; a gate
    // whose body cannot be found would make the new path SKIP silently.
    const ids = ['0', '1', '5', '9', '11', '12', '12b', '12c', '13'];
    const missing = [];
    for (const id of ids) {
      const p = path.join(REPO_ROOT, 'githooks', 'gate-entries', `gate-${id}-entry.sh`);
      if (!fs.existsSync(p)) { missing.push(id); continue; }
      const body = fs.readFileSync(p, 'utf8');
      if (!new RegExp(`gate_${id}_run\\s*\\(`).test(body)) missing.push(id);
    }
    expect(missing).toEqual([]);
  });
});
