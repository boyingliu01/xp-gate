/**
 * @test REQ-909 `xp-gate check --all` must scan the whole tree in the
 *       TypeScript-backed gates, not the staged diff.
 * @intent #820 added `GATE_SCOPE` to the child environment
 *         (`gate-runner.js:buildTsGateEnv`) and its tests assert the variable
 *         ARRIVES. Nothing asserted that anything READS it — and nothing did:
 *
 *             grep -rn "GATE_SCOPE" src/gates/      ->  0 hits
 *
 *         So gate-3.ts (and 7, 8, 9) still called `getChangedFiles(cwd)`, which
 *         reads the index. On a clean tree that is `[]`, and the gate printed
 *
 *             ⏭️  SKIPPED - Complexity (no source files to check).
 *
 *         Measured by the reporter on a 342-file Java project while Gate 4
 *         enumerated the same 342 files and produced 149 warnings.
 *
 *         This is the fixture-that-checks-the-wrong-half pattern: the shape of
 *         the previous fix looked right (an env var is set), and the test proved
 *         the wrong end of the wire. It is also #903's shape one level down —
 *         "a subset was checked" reported as the whole.
 *
 *         The fix makes the GATES read the scope, through one shared resolver so
 *         a fifth gate cannot inherit the defect by omission.
 * @covers AC-909-01, AC-909-02, AC-909-03, AC-909-04
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { resolveScopeFiles, readGateScope } from '../gate-scope';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

let project: string;

/** A method with CCN 7, so a gate that reads the tree has something to report. */
const COMPLEX_JAVA = [
  'class A {',
  '  int f(int a) {',
  ...Array.from({ length: 6 }, (_, i) => `    if (a > ${i + 1}) return ${i + 1};`),
  '    return 0;',
  '  }',
  '}',
  '',
].join('\n');

/** Write a file, failing the fixture loudly rather than leaving it half-built. */
function writeFixture(path: string, content: string): void {
  try {
    writeFileSync(path, content);
  } catch (err) {
    throw new Error(`fixture write failed for ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Run one git command in the fixture, refusing a non-zero status.
 *
 * A fixture that ignored git's exit status would build a repository that was
 * never committed, and the test would then assert against an empty index — the
 * failure would look like a product defect. It did, once: see this commit's
 * note about `core.hooksPath`.
 */
function git(dir: string, ...args: string[]): void {
  let res: ReturnType<typeof spawnSync>;
  try {
    res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  } catch (err) {
    throw new Error(`fixture git ${args.join(' ')} could not start: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status !== 0) {
    throw new Error(`fixture git ${args.join(' ')} failed: ${res.stderr || res.error?.message}`);
  }
}

/** Create the fixture directories. */
function makeTree(dir: string): void {
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
  } catch (err) {
    throw new Error(`fixture could not create src/: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A git repo with committed sources and a CLEAN index. */
function makeCleanGitProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'issue-909-'));
  makeTree(dir);
  writeFixture(path.join(dir, 'src', 'A.java'), COMPLEX_JAVA);
  writeFixture(path.join(dir, 'src', 'B.java'), 'class B { int g() { return 2; } }\n');
  writeFixture(path.join(dir, 'src', 'notes.md'), 'not source\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  // `core.hooksPath=/dev/null` matters: a developer machine with a GLOBAL
  // xp-gate install points core.hooksPath at its own hooks, and the initial
  // commit here was intercepted and REFUSED by a version-consistency gate. The
  // fixture then had no HEAD, `git diff --cached` reported every file as staged,
  // and this test failed for a reason that had nothing to do with the code under
  // test. A fixture must not depend on the machine's git configuration.
  git(dir, '-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t', '-c', 'user.name=t',
      'commit', '-q', '--no-verify', '-m', 'init');
  return dir;
}

beforeAll(() => {
  project = makeCleanGitProject();
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

describe('#909 a TS gate honours the scope it was handed', () => {
  it('AC-909-01: GATE_SCOPE=all enumerates the tracked tree, not the index', () => {
    const files = resolveScopeFiles(project, 'all');

    const names = files.map((f: string) => path.relative(project, f).replace(/\\/g, '/')).sort();
    // #926: the population is the whole tracked tree, not only source
    // extensions -- Gate 7/8/10 need the files that were being dropped. The
    // narrowing to analysable sources happens in the GATE's own filter.
    expect(names).toEqual(expect.arrayContaining(['src/A.java', 'src/B.java']));
  });

  it('AC-909-02: the diff scope keeps reading the index, so commit-time stays cheap', () => {
    // The reverse judgement: "fix --all" must not turn every commit into a
    // whole-tree scan. A clean tree has no staged files in either layout.
    expect(resolveScopeFiles(project, 'diff')).toEqual([]);
  });

  it('AC-909-03: the scope is read from the environment, and an unknown value is diff', () => {
    // Same closed-set rule as buildTsGateEnv: a typo must not be read as "all".
    expect(readGateScope({ GATE_SCOPE: 'all' })).toBe('all');
    expect(readGateScope({ GATE_SCOPE: 'diff' })).toBe('diff');
    expect(readGateScope({})).toBe('diff');
    expect(readGateScope({ GATE_SCOPE: 'ALL' })).toBe('diff');
  });

  it('AC-909-04: gate-3 --run under --all examines the tree, not the empty index', () => {
    // End to end through the CLI entry the reporter used. On a clean tree the
    // pre-fix run printed "SKIPPED - Complexity (no source files to check)";
    // the fix must reach lizard, and the only in-project evidence is that
    // lizard's own finding about a file it could not have seen through the index.
    //
    // The fixture's A.java carries a CCN-7 method on purpose: a gate that
    // examined the tree finds it, and a gate that examined nothing cannot.
    const res = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        path.join(REPO_ROOT, 'src', 'gates', 'gate-3.ts'),
        '--run',
        '--cwd',
        project,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, GATE_SCOPE: 'all' } },
    );

    const out = `${res.stdout || ''}${res.stderr || ''}`;
    expect(out).not.toMatch(/no source files to check/i);
    expect(out).toMatch(/src[/\\]A\.java/);
    expect(res.status).toBe(1); // a CCN-7 method is a BLOCK, not a clean pass
  });
});
