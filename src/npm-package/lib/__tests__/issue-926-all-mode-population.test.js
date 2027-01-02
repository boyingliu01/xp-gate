/**
 * @test REQ-919 `--all` must hand every gate the files that gate cares about,
 *       not just the ones that happen to have a source-code extension.
 * @intent `resolveAllModeChangedFiles()` builds its `git ls-files` pathspecs from
 *         `SOURCE_FILE_EXTENSIONS`, so on a clean tree it returns ONLY source
 *         files. Three gates consume that list and care about other files:
 *
 *             G-IAC (IaC)      Dockerfile, *.tf, *.yaml — no source extension
 *             G-SECRET (secrets)  any file at all, including env.ini
 *             G-SAST (SAST)    whatever filterSemgrepFiles accepts
 *
 *         Measured 2026-12-09 on the published 0.41.108 with a fixture holding
 *         three deliberate defects (a 7-level-nested .py, a Slack token in
 *         secret.txt, `USER root` in a Dockerfile):
 *
 *             $ node -e "...resolveAllModeChangedFiles('/tmp/gv')"
 *             --all 枚举到: "c.py"
 *
 *         `Dockerfile` and `secret.txt` were simply not in the list, so G-IAC
 *         reported "no IaC files detected" and G-SECRET "no secrets detected" —
 *         both TRUE statements about the list they were given, and both false
 *         about the repository. G-CCN was correct only because #909 had already
 *         taught it to read the scope; the LIST it reads is this one.
 *
 *         The gates each own a filter (`filterIaCFiles`, `filterSemgrepFiles`)
 *         that knows what it can read. The enumerator's job is to hand them a
 *         population, not to guess which files any gate might want.
 * @covers AC-919-11, AC-919-12, AC-919-13, AC-919-14
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gateRunner = require('../gate-runner');

/**
 * Create a committed repository holding the given relative paths.
 *
 * `core.hooksPath` is neutralised so a machine-wide install cannot intercept
 * the initial commit (the fixture bug #909 hit).
 *
 * @param {Array<[string, string]>} files path/content pairs
 * @returns {string} the repository root
 */
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-926-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null');
    for (const [rel, body] of files) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

/** The `--all` list as sorted repo-relative paths. */
function allFiles(cwd) {
  return gateRunner.resolveAllModeChangedFiles(cwd).split('\n').filter(Boolean).sort();
}

describe('#926 --all enumerates the tree, not just source extensions', () => {
  const repos = [];

  afterEach(() => {
    for (const dir of repos.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('AC-919-11: an extensionless Dockerfile is in the --all list', () => {
    const repo = makeRepo([
      ['c.py', 'print(1)\n'],
      ['Dockerfile', 'FROM ubuntu\nUSER root\n'],
    ]);
    repos.push(repo);

    expect(allFiles(repo)).toContain('Dockerfile');
  });

  it('AC-919-12: IaC and configuration files are in the list', () => {
    const repo = makeRepo([
      ['main.tf', 'resource "x" "y" {}\n'],
      ['k8s/deploy.yaml', 'kind: Deployment\n'],
      ['env.ini', 'api_key = sk-test\n'],
      ['deploy/helm/Chart.yaml', 'apiVersion: v2\n'],
    ]);
    repos.push(repo);

    const files = allFiles(repo);
    expect(files).toEqual(expect.arrayContaining(['main.tf', 'k8s/deploy.yaml', 'env.ini', 'deploy/helm/Chart.yaml']));
  });

  it('AC-919-13: source files are still enumerated', () => {
    // Reverse judgement: widening the population must not drop the old one.
    const repo = makeRepo([
      ['src/a.ts', 'export const a = 1;\n'],
      ['c.py', 'print(1)\n'],
      ['Dockerfile', 'FROM x\n'],
    ]);
    repos.push(repo);

    const files = allFiles(repo);
    expect(files).toEqual(expect.arrayContaining(['src/a.ts', 'c.py']));
  });

  it('AC-919-14: untracked and ignored files are still excluded', () => {
    // The population is the TRACKED tree. An untracked scratch file is not
    // part of the project, and including it would make the count unrepeatable.
    const repo = makeRepo([['a.ts', 'export const a = 1;\n']]);
    repos.push(repo);
    fs.writeFileSync(path.join(repo, 'scratch.txt'), 'untracked\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(repo, 'ignored.txt'), 'ignored\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: repo, stdio: 'ignore' });

    const files = allFiles(repo);
    expect(files).not.toContain('scratch.txt');
    expect(files).not.toContain('ignored.txt');
  });
});

// ── G-SECRET: the scan SOURCE must follow the scope too ───────────────────────

describe('#926 G-SECRET scans the tree under --all, not the index', () => {
  /** Load the TS gate module through vitest rather than CJS require. */
  let buildGitleaksArgsForScope;

  beforeAll(async () => {
    ({ buildGitleaksArgsForScope } = await import('../../gates/gate-8.ts'));
  });

  it('AC-919-15: --all makes gitleaks scan the filesystem, not `git --staged`', () => {
    // `git --staged` walks `git diff --cached`. On a fresh clone that is EMPTY,
    // so the gate reported "No secrets detected" having read no bytes at all --
    // the fourth site of the same defect (#909 fixed the scope plumbing, #926 the
    // population, this one the SCAN SOURCE).
    const args = buildGitleaksArgsForScope(false, null, 'all');
    expect(args).toContain('dir');
    expect(args).not.toContain('--staged');
  });

  it('AC-919-16: diff scope keeps the staged scan (a commit must stay cheap)', () => {
    // Reverse judgement: the pre-commit path must not suddenly walk the tree.
    const args = buildGitleaksArgsForScope(false, null, 'diff');
    expect(args).toContain('git');
    expect(args).toContain('--staged');
    expect(args).not.toContain('dir');
  });
});
