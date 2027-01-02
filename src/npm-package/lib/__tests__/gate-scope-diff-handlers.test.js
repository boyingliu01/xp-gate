/**
 * @test REQ-GATE-DIFF-SCOPE
 * @intent Incremental scenario handlers (gate 2 jscpd, gate 4 principles, gate 6
 *         architecture) must scope to the staged/change set, never scan the whole
 *         tree or unstaged working-tree noise (design §4.4 pre-commit incremental).
 * @covers AC-GATE-DIFF-SCOPE-01, AC-GATE-DIFF-SCOPE-02
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runGate, GATE_NOT_RUN } = require('../gate-runner.js');

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

describe('incremental gate handlers scope to changed files', () => {
  /**
   * @test REQ-GATE-DIFF-SCOPE
   * @intent G-PRINCIPLES must not report whole-tree violations on unchanged files in
   *         incremental mode, and must honestly skip when no files changed.
   * @covers AC-GATE-DIFF-SCOPE-01
   */
  it('gate 4 returns GATE_NOT_RUN with no changed files and checks only staged files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate4-diff-'));
    try {
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 't@e');
      git(dir, 'config', 'user.name', 't');
      expect(await runGate('4', dir, { scope: 'diff' })).toBe(GATE_NOT_RUN);
      fs.writeFileSync(path.join(dir, 'clean.ts'), 'export const value = 1;\n');
      git(dir, 'add', 'clean.ts');
      expect(await runGate('4', dir, { scope: 'diff' })).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * @test REQ-GATE-DIFF-SCOPE
   * @intent G-ARCH passes the staged snapshot commit to archlint diff in
   *         incremental mode so unstaged working-tree noise cannot block.
   * @covers AC-GATE-DIFF-SCOPE-02
   */
  it('gate 6 uses a staged commit snapshot in diff scope', async () => {
    const { __internals } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-diff-'));
    try {
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 't@e');
      git(dir, 'config', 'user.name', 't');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
      git(dir, 'add', 'a.txt');
      const ref = __internals.stagedSnapshotRef(dir);
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
