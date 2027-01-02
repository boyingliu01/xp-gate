/**
 * @test REQ-925 A shared checkout must stay a checkout.
 * @intent This repository is edited from more than one agent session at once, and
 *         twice during that work `.git/config` came back with `bare = true`. The
 *         symptoms look like four unrelated failures and none of them names the
 *         cause:
 *
 *             git rev-parse --show-toplevel    -> "this operation must be run in a work tree"
 *             git checkout <branch>            -> "fatal: this operation must be run in a work tree"
 *             gate 3                           -> "BLOCKED - complexity verifier unavailable
 *                                                 (scripts/ccn-report.cjs needs node)"
 *
 *         The last one is the expensive part: the gate derives its verifier path
 *         from `git rev-parse --show-toplevel`, gets an empty string, and reports
 *         a missing tool for a file that is present. Time went into the tool
 *         before the repository.
 *
 *         This does not prevent another process from rewriting the config -- it
 *         makes the state impossible to mistake for a code defect. A run that
 *         starts failing everything should say "the checkout is not a checkout"
 *         once, at the top, rather than leaving it to be inferred from a gate.
 * @covers AC-925-01, AC-925-02, AC-925-03
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');

/**
 * True inside Stryker's mutation sandbox (`.stryker-tmp/sandbox-*`).
 *
 * Stryker copies the tree without `.git`, so `git rev-parse --show-toplevel`
 * walks up and answers the PARENT checkout's root while this suite's REPO_ROOT
 * is the sandbox copy -- the assertion "toplevel equals REPO_ROOT" fails for a
 * reason that has nothing to do with `.git/config` being rewritten. The real
 * checkout is still checked on every `npm test` / G-TEST/G-COVERAGE run outside the
 * sandbox (same policy as in-tree-drift-guards.test.cjs, #752).
 */
const IN_MUTATION_SANDBOX = /[\\/]\.stryker-tmp[\\/]sandbox-/.test(REPO_ROOT);

/** Run git in the repository and return trimmed stdout. */
function git(...args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

describe('#925 the shared checkout is still a checkout', () => {
  // A linked worktree stores `.git` as a pointer file, not a directory. Ask git for
  // the config path instead of assuming a single-worktree layout; that keeps the
  // invariant under test the same while allowing isolated CI/test worktrees.
  const configPath = path.resolve(REPO_ROOT, git('rev-parse', '--git-path', 'config'));

  it.skipIf(IN_MUTATION_SANDBOX)('AC-925-01: `git rev-parse --show-toplevel` names this directory', () => {
    // The single command every gate uses to find the repository root. When
    // `bare = true` leaks into the config it prints nothing and exits non-zero,
    // and each caller invents its own explanation.
    let toplevel;
    try {
      toplevel = git('rev-parse', '--show-toplevel');
    } catch (err) {
      throw new Error(
        `this checkout cannot name its own root (${err instanceof Error ? err.message : String(err)}).\n`
          + 'If .git/config contains `bare = true`, remove that line -- several agent sessions share '
          + 'this directory and a rewrite of it looks like a dozen unrelated failures.',
      );
    }
    expect(fs.realpathSync(toplevel)).toBe(fs.realpathSync(REPO_ROOT));
  })

  it('AC-925-02: the config does not claim to be bare', () => {
    const config = fs.readFileSync(configPath, 'utf8');
    expect(config).not.toMatch(/^\s*bare\s*=\s*true\s*$/m);
  })

  it('AC-925-03: the check is not vacuous — the config file was actually read', () => {
    // Reverse judgement: an unreadable or empty config would satisfy AC-925-02
    // while proving nothing about the repository.
    const config = fs.readFileSync(configPath, 'utf8');
    expect(config.length).toBeGreaterThan(20);
    expect(config).toMatch(/\[core\]/);
  })
})
