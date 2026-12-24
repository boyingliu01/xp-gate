/**
 * @test REQ-ARCH-STAGED-SNAPSHOT
 * @intent Incremental architecture check (design §4.4 pre-commit) must scope
 *         `archlint diff` to the staged content snapshot, matching legacy Gate 6
 *         and never blocking on unstaged working-tree noise.
 * @covers AC-ARCH-STAGED-SNAPSHOT-01
 */
'use strict';

const { execFileSync } = require('node:child_process');
const GIT_ENV_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
];
/** Isolate fixture git calls from inherited discovery env vars. */
function withCleanGitEnv(fn) {
  const saved = {};
  for (const key of GIT_ENV_VARS) {
    if (process.env[key] !== undefined) saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    return fn();
  } finally {
    for (const key of GIT_ENV_VARS) {
      if (saved[key] !== undefined) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}
function git(dir, ...args) {
  return withCleanGitEnv(() =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim());
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
      expect(() => stagedSnapshotRef(dir)).toThrow(/git repository rejected/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stagedSnapshotRef git discovery semantics', () => {
  it('honors GIT_DIR env discovery even with no ancestor .git entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-gitdir-'));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-repo-'));
    try {
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 't@e');
      git(repo, 'config', 'user.name', 't');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
      git(repo, 'add', 'a.txt');
      const prev = process.env.GIT_DIR;
      try {
        process.env.GIT_DIR = path.join(repo, '.git');
        // rev-parse succeeds via GIT_DIR; hasGitEntry is false for dir, but git's
        // success must be authoritative (never discarded as "not a repo").
        expect(stagedSnapshotRef(dir)).toMatch(/^[0-9a-f]{40,64}$/);
      } finally {
        if (prev === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prev;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('stagedSnapshotRef empty GIT_DIR', () => {
  it('treats GIT_DIR="" on a non-repo directory as not a repo (measured git behavior)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-empty-gitdir-'));
    const prev = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = '';
      // Git exits 128 with "fatal: not a git repository: ''" for this idiom.
      expect(stagedSnapshotRef(dir)).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stagedSnapshotRef GIT_DIR="" inside a real repo', () => {
  it('fails loudly when GIT_DIR="" overrides discovery of an existing repo', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-empty-gitdir-repo-'));
    const prev = process.env.GIT_DIR;
    try {
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 't@e');
      git(dir, 'config', 'user.name', 't');
      process.env.GIT_DIR = '';
      // Git refuses the explicit empty dir even though .git exists; our code
      // detects the ancestor .git and surfaces the failure instead of null.
      expect(() => stagedSnapshotRef(dir)).toThrow(/git repository rejected/);
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
