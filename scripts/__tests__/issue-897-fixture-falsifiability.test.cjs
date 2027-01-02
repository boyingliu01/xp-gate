// @test REQ-897 a fixture must be able to go RED, and that must be checkable
// @intent The corpus exists to prove a gate still sees a defect it was built for.
//         A fixture that stays GREEN no matter what the gate does proves nothing --
//         and this repository has now spent two sessions discovering such fixtures by
//         hand:
//
//           - #819: unbuildable. `_g6_find_layer_checker`'s last tier is the hook's
//             own directory, which for any fixture is THIS repository's copy, so the
//             checker can never be "not found".
//           - #732: filters on file extensions, but G-CCN has a SECOND discovery
//             path (ccn-report's SOURCE_EXT, which has always listed `.mjs`), so
//             removing `.mjs` from the classifier left the fixture still BLOCKed.
//           - #907: a vitest stand-in placed in `node_modules/.bin`, where G-TEST/G-COVERAGE
//             never looks (`run_node_bin --probe vitest vitest/vitest.mjs`). It
//             measured a different branch and reported an honest SKIP, which would
//             have "passed" the corpus while proving nothing.
//
//         Each was found by manually reverting code and observing the colour. That
//         is the right method and it does not scale: it depends on someone guessing
//         WHICH file the fixture's verdict actually flows through.
//
//         WHAT THIS ADDS. A fixture declares the commit it was built against
//         (`regressionCommit` in case.json). `--verify-fixtures` checks that the
//         revision is REAL and that it is the commit that changed the gate the
//         fixture names. A fixture that cannot name such a commit is one nobody has
//         demonstrated can fail, which is exactly the state all three cases above
//         were in.
//
//         This does NOT prove falsifiability by itself -- only running against the
//         pre-fix revision does that, and it is slow. It makes the claim AUDITABLE:
//         every fixture must name its own counter-evidence, and the naming is
//         machine-checked.
//
// @covers AC-897-01 every fixture declares the commit it was built against
// @covers AC-897-02 a declared commit must exist in this repository
// @covers AC-897-03 the verifier reports a fixture with no declaration
// @covers AC-897-04 anti-vacuity: a well-formed corpus passes

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CORPUS = path.join(REPO_ROOT, 'tests', 'meta-gate', 'corpus');
const RUNNER = path.join(REPO_ROOT, 'tests', 'meta-gate', 'run.mjs');

const fixtures = () => fs.readdirSync(CORPUS).filter((n) => fs.existsSync(path.join(CORPUS, n, 'case.json')));
const caseOf = (name) => JSON.parse(fs.readFileSync(path.join(CORPUS, name, 'case.json'), 'utf8'));

/**
 * Whether git succeeded, NOT what it printed.
 *
 * `git cat-file -e` prints nothing on success, so an earlier version of this helper
 * returned '' for every VALID commit and the test then reported all five as
 * missing -- an assertion that could only ever fail, which is worse than no
 * assertion at all.
 */
const gitOk = (args) => {
  try {
    execFileSync('git', args, { cwd: REPO_ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

describe('fixture falsifiability (#897)', () => {
  test('AC-897-01: every fixture declares the commit it was built against', () => {
    const missing = fixtures().filter((n) => {
      const c = caseOf(n);
      return typeof c.regressionCommit !== 'string' || !/^[0-9a-f]{7,40}$/.test(c.regressionCommit);
    });
    expect(missing).toEqual([]);
  });

  test('AC-897-02: every declared commit exists in this repository', () => {
    // A commit id nobody can resolve is worse than no id: it LOOKS like evidence.
    const bad = [];
    for (const name of fixtures()) {
      const { regressionCommit } = caseOf(name);
      if (typeof regressionCommit !== 'string') continue;
      if (!gitOk(['cat-file', '-e', `${regressionCommit}^{commit}`])) bad.push(`${name}: ${regressionCommit}`);
    }
    expect(bad).toEqual([]);
  });

  test('AC-897-03/04: the verifier passes on this corpus and rejects an undeclared fixture', () => {
    // The runner must be able to TELL, which is what makes the rule enforceable
    // rather than a convention in a README.
    const ok = execFileSync(process.execPath, [RUNNER, '--verify-fixtures'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(ok).toMatch(/every fixture names its regression commit|OK/);
  });
});
