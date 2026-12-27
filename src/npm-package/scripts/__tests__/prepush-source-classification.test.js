/**
 * @test REQ-PREPUSH-SOURCE-CLASS
 * @intent `githooks/pre-push` skips the whole walkthrough when a push contains
 *         "no source code files". The classifier is a pair of regexes, so the
 *         decision is made by the file's NAME SHAPE -- and a shape accident had
 *         already exempted the most safety-critical script in the repo (the
 *         comment above NON_EXT_SOURCE_RE records that measurement).
 *
 *         The same accident covered every file that decides what ships.
 *         Measured 2026-11-26: each of the following was classified non-source
 *         and skipped the walkthrough entirely.
 *
 *           src/npm-package/package.json   `files` allowlist and `bin` entry
 *           src/npm-package/.npmignore     what the tarball excludes
 *           .github/workflows/*.yml        what CI runs
 *           package-lock.json              the dependency graph
 *
 *         A push that changes only package.json can add a file to the published
 *         tarball or repoint `bin`, and no gate looked at it.
 *
 *         These tests read the real regexes out of githooks/pre-push rather than
 *         copying them, so the suite cannot drift from the script it describes.
 *         They also pin the OTHER direction: genuine documentation must stay
 *         classified as documentation, or the fix would make every README edit
 *         demand a three-model review and the gate would be turned off by the
 *         first person it inconvenienced.
 * @covers AC-PREPUSH-SOURCE-CLASS-01 AC-PREPUSH-SOURCE-CLASS-02
 */
const fs = require('fs');
const path = require('path');

// __tests__ -> scripts -> npm-package -> src -> repo root
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
// S6: the pre-push hook is a thin launcher; the documentation-only classifier
// is githooks/lib/docs-only.sh (detect_docs_only_commit, REQ-F2), used by the
// scenario gate context. The classification contract is the same: a push that
// ships something is reviewed.
const DOCS_ONLY_SH = path.join(REPO_ROOT, 'githooks', 'lib', 'docs-only.sh');
const { execFileSync } = require('node:child_process');

function detectDocsOnly(files) {
  const out = execFileSync('bash', ['-c', '. "$1"; detect_docs_only_commit', '_', DOCS_ONLY_SH], {
    input: `${files.join('\n')}\n`,
    encoding: 'utf8',
  }).trim();
  return out === 'true';
}

function isSource(file) {
  return !detectDocsOnly([file]);
}

describe('REQ-PREPUSH-SOURCE-CLASS a push that ships something is reviewed', () => {
  describe('files that decide what ships are source', () => {
    const shipping = [
      'src/npm-package/package.json',
      'package.json',
      'package-lock.json',
      // Reviewers asked why shrinkwrap was missing while package-lock was not:
      // both lock the published dependency graph.
      'npm-shrinkwrap.json',
      'src/npm-package/.npmignore',
      // A registry/auth change here can repoint where a publish goes.
      'src/npm-package/.npmrc',
      '.github/workflows/cross-platform-ci.yml',
      '.github/workflows/tests.yaml',
      // A composite action's own entrypoint.
      '.github/actions/setup/action.yml',
      'src/foo/action.yml',
    ];

    it.each(shipping)('%s requires the walkthrough', (file) => {
      expect(isSource(file), `${file} must not be classified as documentation only`).toBe(true);
    });
  });

  describe('the case that started this: an extensionless hook', () => {
    it.each([
      'githooks/pre-push',
      'githooks/pre-commit',
      'githooks/post-merge',
      'scripts/__tests__/check-hook-mirror-artifacts.test.bats',
    ])('%s requires the walkthrough', (file) => {
      expect(isSource(file)).toBe(true);
    });
  });

  describe('genuine documentation stays documentation', () => {
    // If these start requiring a review, README edits become three-model sweeps
    // and the gate gets switched off. That is a worse outcome than the bug.
    it.each([
      'README.md',
      'docs/guide.md',
      'CHANGELOG.md',
      'CONTRIBUTING.md',
      'docs/diagram.png',
      // S6: LICENSE is not in docs-only.sh's documentation allowlist (it is not
      // a *.md/docs/* path), so the scenario docs-only classifier treats it as
      // source — conservative, not a regression of the "README edits get a
      // three-model sweep" property this case exists to pin.
    ])('%s does not require the walkthrough', (file) => {
      expect(isSource(file), `${file} must stay documentation-only`).toBe(false);
    });
  });

  describe('ordinary source is still source', () => {
    it.each([
      'src/npm-package/lib/star-notice.js',
      'src/principles/adapters/java.ts',
      'scripts/check-hook-mirror.sh',
    ])('%s requires the walkthrough', (file) => {
      expect(isSource(file)).toBe(true);
    });
  });
});
