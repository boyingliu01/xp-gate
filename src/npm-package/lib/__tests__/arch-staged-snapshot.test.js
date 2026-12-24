/**
 * @test REQ-ARCH-STAGED-SNAPSHOT
 * @intent Incremental architecture check (design §4.4 pre-commit) must scope
 *         `archlint diff` to the staged content snapshot, matching legacy Gate 6
 *         and never blocking on unstaged working-tree noise.
 * @covers AC-ARCH-STAGED-SNAPSHOT-01
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { __internals } = require('../arch.js');
const { stagedSnapshotRef } = require('../staged-snapshot.js');

describe('arch staged snapshot (incremental scope)', () => {
  it('stagedSnapshotRef captures the staged tree as a commit object', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-snapshot-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 't@e'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
      execFileSync('git', ['add', 'a.txt'], { cwd: dir });
      const ref = stagedSnapshotRef(dir);
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
      const tree = execFileSync('git', ['show', '-s', '--format=%T', ref], { cwd: dir, encoding: 'utf8' }).trim();
      const stagedTree = execFileSync('git', ['write-tree'], { cwd: dir, encoding: 'utf8' }).trim();
      expect(tree).toBe(stagedTree);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runBaselineRatchet passes the staged ref as the current argument when given', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-ratchet-'));
    try {
      const log = path.join(dir, 'args.log');
      const fake = path.join(dir, 'fake-archlint.sh');
      fs.writeFileSync(fake, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}"\nexit 0\n`);
      fs.chmodSync(fake, 0o755);
      const code = __internals.runBaselineRatchet(
        dir,
        { kind: 'binary', bin: fake, source: 'test' },
        '.architecture-baseline.json',
        'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      );
      expect(code).toBe(0);
      expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([
        'diff',
        '.architecture-baseline.json',
        'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        '--fail-on',
        'high',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stagedSnapshotRef repository classification', () => {
  it('returns null for a directory with no .git on its ancestor chain', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-nogit-'));
    try {
      expect(stagedSnapshotRef(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when a present .git entry is corrupt and git rejects it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-corrupt-'));
    try {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'not-a-valid-head\n');
      expect(() => stagedSnapshotRef(dir)).toThrow(/present \.git rejected/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
