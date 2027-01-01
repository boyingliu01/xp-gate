/**
 * AC-483-01 (issue #483): spec↔test reference integrity guard.
 *
 * Full-repo measurement during R3/R4: 97 AC references across test files
 * were NOT in specification.yaml, spread over 22 REQs. The R4 architecture
 * seat warned (MJ-02): opening the issue WITHOUT a guard in the same
 * change would repeat the 6ebbd5a incident — a guard that exists but
 * never runs, while the gap silently rots.
 *
 * This guard IS the first deliverable: it freezes the existing debt in a
 * baseline (which may only shrink) and fails the moment any NEW AC
 * reference appears in a test without a matching acceptance_criteria id
 * in specification.yaml. Runs on the `npm test` (vitest) path.
 *
 * Baseline policy (AC-483-02): entries are removed by follow-up batches
 * that either add the AC to the spec or fix the reference. The guard
 * passes when observed ⊆ baseline — new debt is always red, paying down
 * debt is green (then the baseline file is shrunk in the same commit).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '..', '..');
const SPEC = path.join(ROOT, 'specification.yaml');
const BASELINE = path.join(__dirname, 'ac-reference-baseline.json');

// Test corpus: the whole repository, minus generated and dependency trees.
//
// History (#983 walkthrough CI-02 -> R2-C1 -> R3-C3): the corpus started as
// four hand-picked directories, grew plugins/dsh/src when a brand-new dangling
// id passed "not scanned" for "aligned", and was then shown (#983 R2-C1,
// measured: 191 dangling refs across 13 more trees) to have simply RELOCATED
// the vacuum — src/principles alone had already been caught citing two spec
// ids with meanings the spec did not declare. A hand-picked list can only
// contain what someone remembered, so the list is gone: the walk now starts
// at the repository root and skips only directories that cannot hold review
// inputs (dependencies, VCS, and generated output). The pre-existing refs
// this newly exposes are frozen into ac-reference-baseline.json under its
// _meta.issue, per the guard's shrink-only policy.
//
// (This comment deliberately spells no three-part id: the guard scans its own
// file, and a literal id here would register as observed debt.)
const TEST_GLOBS = [
  '.',
];
const EXTS = new Set(['.ts', '.js', '.cjs', '.mjs', '.bats']);
// Trees that cannot hold review inputs: dependencies, VCS/metadata, and
// generated output (plugins/*/lib is rebuilt by `npm run build`, so freezing
// refs from it would ghost the baseline on every rebuild).
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.xp-gate',
  '.sprint-history',
  '.sprint-state',
  '.agent-tmp',
  '.worktrees',
  'dist',
  'coverage',
  // .perf-measure is NOT skipped: it holds tracked .cjs probe scripts (the
  // skip-minimality test below fails if a skip ever covers tracked code).
]);
// Matches BOTH id shapes the specification actually uses: two-part numeric
// (AC-483-01, AC-DEPLOY-01) and three-part (AC-DSH-001-01, AC-GATEID-002-04).
//
// The tail is `-<digits>` followed by any number of `-<digits>`. With a single
// trailing group the regex matched only the first two numeric segments, so
// `AC-GATEID-002-04` was read as `AC-GATEID-002` and `AC-DSH-001-01` as
// `AC-DSH-001`. That truncation did NOT surface as an error, because the
// baseline had been generated with the same truncated ids -- the guard and its
// own baseline were wrong in the same direction and therefore agreed. It only
// showed up once a file cited a three-part id, and then the citation was
// reported as unregistered while the real id never entered `observed` at all.
//
// Keeping the family segment as [A-Za-z0-9]+ and extending only the numeric
// tail confines the change to strings that actually look like ids: prose such
// as "AC-A" or "AC-TODO" does not match.
const AC_PATTERN = /\bAC-[A-Za-z0-9]+-\d{2,}(?:-\d{2,})*\b/g;

function walkTests(dir, out) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // A directory that vanished or is unreadable between existsSync and the
    // listing must fail THIS test loudly — silently skipping a corpus
    // directory would turn the guard green by not looking (the failure family
    // the anti-vacuity case below exists to prevent).
    throw new Error(
      `cannot list corpus directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      // `.agents/worktrees` holds the DSH agent's other checkouts. `.agents/`
      // itself stays walkable (it can hold tracked skills/content).
      if (e.name === 'worktrees' && path.basename(dir) === '.agents') continue;
      // Generated tsc output ONLY: <plugins>/<name>/lib and its published copy
      // src/npm-package/plugins/<name>/lib — the DIRECT child of a plugin
      // package. An earlier rule skipped any `lib` anywhere under a path merely
      // CONTAINING "plugins", which swallowed tracked source such as
      // skills/reinstall-xp-gate/scripts/lib (caught by the skip-minimality
      // test below, #983 R4-MIN-04/FC-06).
      if (e.name === 'lib' && /^(src\/npm-package\/)?plugins\/[^/]+$/.test(path.relative(ROOT, path.dirname(p)).split(path.sep).join('/'))) continue;
      // `plugins/claude-code/skills` and `plugins/opencode/skills` are
      // gitignored build output (`.gitignore` lines 225-226), copied from
      // `src/npm-package/plugins/...` — whose `__tests__` copies ARE tracked
      // and frozen in the baseline. Scanning the gitignored copies reports
      // the same AC ids a second time as "new debt"; `npm run build`
      // recreates them on every build (measured 2026-12-26).
      // `plugins/qoder/skills` is TRACKED (its `__tests__` is in the baseline)
      // and `plugins/dsh/skills` is a gitignored copy that the baseline
      // already knows about (its entries predate this rule) — neither is
      // skipped, so no baseline file becomes ghost debt.
      if (
        e.name === '__tests__' &&
        /^plugins\/(claude-code|opencode)\/skills\/[^/]+$/.test(path.relative(ROOT, path.dirname(p)).split(path.sep).join('/'))
      ) continue;
      walkTests(p, out);
    } else if (EXTS.has(path.extname(e.name))) {
      // Generated declarations ride next to generated implementations.
      if (e.name.endsWith('.d.ts')) continue;
      out.push(p);
    }
  }
  return out;
}

function specAcIds(specPath = SPEC) {
  let raw;
  try {
    raw = fs.readFileSync(specPath, 'utf8');
  } catch (error) {
    throw new Error(
      `cannot read the specification at ${specPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const doc = yaml.load(raw);
  const ids = new Set();
  for (const req of doc.specification.requirements || []) {
    for (const ac of req.acceptance_criteria || []) {
      if (ac && ac.id) ids.add(ac.id);
    }
  }
  return ids;
}

/**
 * Read one corpus file, naming it on failure (#983 R4-FC-11 pins this path).
 *
 * Extracted so the failure message is testable against a deterministic input:
 * passing a DIRECTORY makes readFileSync fail with EISDIR on the platforms CI
 * covers (Linux/macOS/Windows; FreeBSD returns contents instead — the pin is
 * scoped to CI platforms, #983 R5-MN-01), which is exactly the "file vanished
 * between listing and reading" class this catch exists to report loudly
 * instead of skipping.
 */
function readCorpusFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(
      `cannot read corpus file ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The skip rules as a pure path predicate — the SAME rules the walk applies,
 * restated so the coverage tests below can check them against `git ls-files`
 * (an oracle that does not share the walk's implementation).
 */
function isSkippedPath(rel) {
  const segments = rel.split('/');
  if (segments.some((s) => SKIP_DIRS.has(s))) return true;
  if (/(^|\/)\.agents\/worktrees(\/|$)/.test(rel)) return true;
  // Mirror of the walk's generated-lib rule: only a lib DIRECTLY under a
  // plugin package root counts as build output (see the walk comment).
  if (/^(src\/npm-package\/)?plugins\/[^/]+\/lib(\/|$)/.test(rel)) return true;
  // Mirror of the walk's gitignored skills-test copy rule (see the walk
  // comment). The tracked twin lives under `src/npm-package/plugins/...`, so
  // this never hides a tracked file — the coverage test proves it.
  return /^plugins\/(claude-code|opencode)\/skills\/[^/]+\/__tests__(\/|$)/.test(rel);
}

/** Every tracked file, straight from git — the independent oracle (#983 R4-FC-02). */
function trackedFiles() {
  const { filesFromGitOrWalk } = require('../ac-reference-guard-files.cjs');
  return filesFromGitOrWalk(ROOT, () => execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }));
}

describe('AC-483: spec↔test reference integrity (#483)', () => {
  let specIds;
  let observed; // Map file -> [ac refs not in spec]
  let baseline;

  beforeAll(() => {
    specIds = specAcIds();
    observed = new Map();
    for (const dir of TEST_GLOBS) {
      for (const file of walkTests(path.join(ROOT, dir), [])) {
        const text = readCorpusFile(file);
        const refs = [...new Set([...text.matchAll(AC_PATTERN)].map((m) => m[0]))]
          .filter((ref) => !specIds.has(ref))
          .sort();
        if (refs.length > 0) {
          observed.set(path.relative(ROOT, file).split(path.sep).join('/'), refs);
        }
      }
    }
    baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  });

  it('the corpus actually scanned (anti-vacuity)', () => {
    expect(specIds.size).toBeGreaterThan(10);
  });

  it('no NEW AC reference outside the frozen baseline (incremental guard)', () => {
    const newDebt = [];
    for (const [file, refs] of observed) {
      const known = new Set(baseline.files[file] || []);
      for (const ref of refs) {
        if (!known.has(ref)) newDebt.push(`${file}: ${ref}`);
      }
    }
    expect(newDebt).toEqual([]);
  });

  it('the baseline file only names references that still exist (no ghost debt)', () => {
    // Baseline entries pointing at references that have disappeared (fixed
    // in a pay-down batch) must be REMOVED from the baseline in the same
    // commit — stale baseline entries would make the incremental guard
    // accept regressions into already-fixed files.
    const ghost = [];
    for (const [file, refs] of Object.entries(baseline.files)) {
      // Gitignored generated plugin skill mirrors (plugins/<platform>/skills)
      // may be absent in a fresh checkout/CI build; a missing generated copy is
      // not ghost debt. Tracked copies (skills/**, plugins/qoder/skills/**,
      // src/npm-package/**) still must keep their references.
      if (/^plugins\/(claude-code|opencode|dsh)\/skills\//.test(file) && !fs.existsSync(path.join(ROOT, file))) continue;
      const now = new Set(observed.get(file) || []);
      for (const ref of refs) {
        if (!now.has(ref)) ghost.push(`${file}: ${ref}`);
      }
    }
    expect(ghost).toEqual([]);
  });
});

// ============================================================================
// Corpus coverage, freeze metadata, and failure paths (#983 walkthrough R4).
//
// FC-01..03: a shrink-only baseline with _meta nobody reads is a story, not a
// mechanism; a walk whose skips are unchecked can re-acquire the "not scanned
// reported as aligned" vacuum the root expansion closed; and the three new
// failure paths must fail loudly rather than skip.
// ============================================================================
describe('corpus coverage and freeze metadata (#983 R4)', () => {
  let specIds;
  let visited; // Set of repo-relative paths the walk actually opened
  let baseline;

  beforeAll(() => {
    specIds = specAcIds();
    visited = new Set();
    for (const dir of TEST_GLOBS) {
      for (const file of walkTests(path.join(ROOT, dir), [])) {
        visited.add(path.relative(ROOT, file).split(path.sep).join('/'));
      }
    }
    baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  });

  it('every tracked code file outside the skips is visited (git ls-files oracle)', () => {
    // The oracle is git's own index: a newly added top-level tree, a renamed
    // directory, or a walk bug shows up here even though nobody remembered to
    // update a list — the failure mode R2-C1/R3-C3 were about (#983 R4-FC-02).
    const expected = trackedFiles().filter(
      (f) => EXTS.has(path.extname(f)) && !f.endsWith('.d.ts') && !isSkippedPath(f),
    );
    expect(expected.length).toBeGreaterThan(100); // the oracle itself must be substantive
    const missing = expected.filter((f) => !visited.has(f));
    expect(missing).toEqual([]);
  });

  it('no skip covers a tracked CODE file — skips stay generated/untracked only', () => {
    // If someone tracks source under a skipped name (dist/, coverage/, a
    // plugins/*/lib copy), the skip silently removes it from the corpus. This
    // assertion turns that into red instead (#983 R4-FC-03/MC-03). Non-code
    // tracked files (docs/json under .sprint-history etc.) are not corpus
    // candidates and are filtered on the same terms as the walk.
    const violations = trackedFiles().filter(
      (f) => EXTS.has(path.extname(f)) && !f.endsWith('.d.ts') && isSkippedPath(f),
    );
    expect(violations).toEqual([]);
  });

  it('the freeze metadata is enforceable: owner, tracking issue, FUTURE review_by', () => {
    const meta = baseline._meta;
    expect(typeof meta?.owner, '_meta.owner must name who pays the debt down').toBe('string');
    expect(String(meta.owner).length).toBeGreaterThan(0);
    expect(String(meta?.issue), '_meta.issue must point at the tracking issue').toMatch(/^#\d+$/);
    const due = Date.parse(String(meta?.review_by));
    expect(Number.isNaN(due), `_meta.review_by must be a parseable date, got ${meta?.review_by}`).toBe(false);
    // The deadline is the mechanism: once it passes, this guard goes red and
    // forces pay-down or an explicit re-dating — existence of the field alone
    // is not a mechanism (#983 R4-FC-01).
    expect(due, `_meta.review_by ${meta?.review_by} has passed — pay down or re-date the freeze (#988)`)
      .toBeGreaterThan(Date.now());
  });

  it('failure paths fail loudly, never skip (#983 R4-FC-11)', () => {
    // Deterministic fault injection: a missing spec file, a corpus ENTRY that
    // is a file (readdirSync -> ENOTDIR), and a corpus "file" that is a
    // directory (readFileSync -> EISDIR). Each must throw with the path named,
    // because a corpus that silently skips what it cannot read is the exact
    // "not checked reads as checked" failure this guard exists to prevent.
    expect(() => specAcIds(path.join(ROOT, 'no-such-specification.yaml')))
      .toThrow(/cannot read the specification at/);
    expect(() => walkTests(path.join(ROOT, 'package.json'), []))
      .toThrow(/cannot list corpus directory/);
    expect(() => readCorpusFile(path.join(ROOT, 'src')))
      .toThrow(/cannot read corpus file/);
  });
});

module.exports = { walkTests, specAcIds, readCorpusFile, isSkippedPath, trackedFiles };

describe('trackedFiles sandbox fallback', () => {
  it('falls back to a filesystem walk when git ls-files returns empty (Stryker sandbox)', () => {
    // Extracted pure helper must be importable/testable — see the source change.
    const { filesFromGitOrWalk } = require('../ac-reference-guard-files.cjs');
    const fsMod = require('fs');
    const osMod = require('os');
    const pathMod = require('path');
    const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'ac-guard-fs-'));
    fsMod.writeFileSync(pathMod.join(dir, 'a.ts'), 'x');
    fsMod.mkdirSync(pathMod.join(dir, 'sub'));
    fsMod.writeFileSync(pathMod.join(dir, 'sub', 'b.cjs'), 'x');
    const files = filesFromGitOrWalk(dir, () => '');
    expect(files).toContain('a.ts');
    expect(files).toContain('sub/b.cjs');
  });
});
