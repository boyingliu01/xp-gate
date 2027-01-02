/**
 * Test Layer Analytics — reports test distribution across unit/integration/e2e layers.
 * Implements #359: layered test protection network (analytics/report mode).
 *
 * Does NOT block commits/pushes. Provides visibility into test coverage distribution.
 */
import fs from 'fs';
import path from 'path';
import { buildOutputDirs } from './project-files';
import {
  buildPairingIndex,
  conventionFor,
  findExpectedTest,
} from './test-layers-pairing';
import {
  analyzeTestLayersGateReport as gateReportOf,
  removeStaleReport,
  resolveSafeOutDir,
  analyzeTestLayersBlockReport,
  removeStaleBlockReport,
  writeBlockReport,
} from './test-layers-gate';

// ── Types ──

export interface TestLayerReport {
  summary: {
    totalSources: number;
    totalTests: number;
    unitTests: number;
    integrationTests: number;
    e2eTests: number;
  };
  layer1: {
    pairedSources: number;
    unpairedSources: string[];
    /**
     * Sources the pairing convention does not describe (#642).
     *
     * Reported apart from `unpairedSources` because the two call for opposite
     * responses: an unpaired source needs a test, whereas an out-of-scope source
     * (a shell script covered by BATS) needs the convention widened. Counting it
     * as "unpaired" would ask the reader to write a .test.ts for `pre-commit`.
     */
    outOfScopeSources: string[];
    pairRate: number;
  };
  /** Test suites that live outside src/ -- BATS and other shell-level suites (#642). */
  shellSuites: {
    total: number;
    bats: number;
    files: string[];
  };
  layer2: {
    integrationFiles: number;
  };
  layer3: {
    e2eFiles: number;
  };
  verdict: 'INFO';
  messages: string[];
}

// ── File Classification ──

/** Files excluded from source counting (not implementation files). */
const EXCLUDED_PATTERNS = [
  /\.d\.ts$/,
  /\.test\.ts$/,
  /\.spec\.ts$/,
  /\.e2e\.test\.ts$/,
  /\.integration\.test\.ts$/,
  /\/__tests__\//,
  /\/__mocks__\//,
  /\/node_modules\//,
];

/** Source files that don't need tests (pure declarations, configs, types). */
const EXEMPT_FILENAMES = [
  'types.ts', 'interfaces.ts', 'constants.ts', 'config.ts',
  'index.ts', 'main.ts', 'app.ts',
];

function isExcluded(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return EXCLUDED_PATTERNS.some(p => p.test(normalized));
}

function isExempt(filename: string): boolean {
  return EXEMPT_FILENAMES.includes(filename);
}

/**
 * Test-file conventions this repository has to recognise.
 *
 * The first two were the only ones for a long time, and the cost was measured on a
 * real .NET + JS repository (#859): 14 xunit `.cs` files, 15 `test/*.js` and 3
 * `plugin/test/*.js` -- all runnable -- and `xp-gate test-layers` reported
 * "Tests: 0 total". A gate that counts nothing reports 0% pairing, which reads as
 * "this project has no tests" rather than "this gate cannot see them".
 *
 * Each entry is a convention, not a language check: the gate does not care what a
 * file IS, only that its path says "test". Adding a convention here is how a new
 * ecosystem becomes visible; leaving it out is how it silently stays at zero.
 */
const TEST_FILE_PATTERNS: RegExp[] = [
  // JS/TS littered, in-tree: foo.test.ts, foo.spec.js
  /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/,
  // A file inside a test DIRECTORY: test/foo.js, tests/a/b.py, plugin/test/x.js.
  // The segment must stand alone, so `latest/` and `contest/` do not match.
  /(?:^|\/)(?:__tests__|tests?|specs?|testcases?)(?:\/|$)/,
  // Python: test_foo.py, foo_test.py
  /(?:^|\/)test_[^/]*\.py$|_test\.py$/,
  // .NET: xunit/nunit/mstest conventions, plus the namespace suffix.
  /(?:^|\/)[A-Za-z0-9_.]*Tests?\.cs$|Spec\.cs$/,
  // Go: foo_test.go and anything inside a testdata directory.
  /_test\.go$/,
  // Java/Kotlin: FooTest.java, FooIT.kt, FooSpec.kt
  /(?:Test|Tests|IT|Spec)\.(?:java|kt|kts|scala)$/,
  // Shell: *.bats and *-verify.sh suites.
  /\.bats$|[-_]verify\.sh$/,
  // Ruby: foo_spec.rb and spec/ directories (covered by the segment rule above).
  /_spec\.rb$/,
  // PHP (LimeSurvey / Symfony): foo_test.php, test_foo.php and *Test.php.
  /(?:^|\/)test_[^/]*\.php$|_test\.php$|Test\.php$/,
];

/**
 * Whether this path is a test, by any convention the gate knows.
 *
 * A path is a test if its FILENAME matches, or if it sits under a test directory.
 * Both halves matter: `test/helpers.js` has no marker in its name, and
 * `src/a/foo.test.ts` has no test directory.
 */
export function isTestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return TEST_FILE_PATTERNS.some((re) => re.test(normalized));
}

/** The layer a test file belongs to. */
type TestLayer = 'unit' | 'integration' | 'e2e' | 'unknown';

/**
 * Layer markers, OUTERMOST first.
 *
 * Order matters: a path under `e2e/integration/` is an E2E test, and a rule table that
 * tested integration first would relabel it. Each entry matches a filename suffix or a
 * directory segment, because both conventions are in use.
 */
const LAYER_MARKERS: Array<{ layer: TestLayer; suffix: RegExp; segment: RegExp }> = [
  { layer: 'e2e', suffix: /\.e2e\.(test|spec)\./, segment: /(?:^|\/)e2e\// },
  { layer: 'integration', suffix: /\.integration\.(test|spec)\./, segment: /(?:^|\/)integration\// },
];

function classifyTestLayer(filePath: string): TestLayer {
  // Normalised first: every marker is written with forward slashes.
  const normalized = filePath.replace(/\\/g, '/');
  const marker = LAYER_MARKERS.find((m) => m.suffix.test(normalized) || m.segment.test(normalized));
  if (marker) return marker.layer;
  // Everything else that IS a test is a unit test; anything that is not is unknown.
  return isTestFile(filePath) ? 'unit' : 'unknown';
}

// ── Directory Scanner ──

/**
 * Directories that never hold hand-written source, so scanning them inflates
 * the source count and fabricates "unpaired" entries (#636 follow-up).
 *
 * `coverage` matters most: `src/npm-package/coverage/` is a gitignored istanbul
 * output directory (`.gitignore:99`), so it is untracked yet full of `.js`
 * files. Counting `block-navigation.js` / `prettify.js` / `sorter.js` as sources
 * understated the pairing rate and pushed three phantom files into the unpaired
 * list — the metric was measuring a build artifact.
 *
 * Kept as a Set for O(1) lookup; names are matched exactly, not by substring,
 * so a real source directory called e.g. `coverage-rules/` stays scanned.
 */
const SKIPPED_DIRECTORIES = new Set([
  ...buildOutputDirs(),
  // `.git` is version control, not build output: it belongs per-gate, not in a list
  // every language shares.
  '.git',
]);

/**
 * Read a directory, tolerating the ways it can be unreadable.
 *
 * An unreadable directory (EACCES, ENOENT from a racing delete, a broken
 * symlink) must not abort the whole scan: this runs inside gate reporting, where
 * a partial answer beats a crash. Returning an empty list skips the subtree
 * instead of throwing.
 */
function readDirectoryEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function scanDirectory(dir: string, basePath?: string): string[] {
  const results: string[] = [];
  const base = basePath || dir;

  if (!fs.existsSync(dir)) return results;

  for (const entry of readDirectoryEntries(dir)) {
    results.push(...pathsForEntry(dir, entry, base));
  }
  return results;
}

/**
 * The scan results one directory entry contributes.
 *
 * An empty array means "nothing here", which is what lets the caller treat a skipped,
 * non-source and unreadable entry the same way without a cascade of conditions.
 */
function pathsForEntry(dir: string, entry: fs.Dirent, base: string): string[] {
  if (isSkippedDirectory(entry)) return [];
  const fullPath = path.join(dir, entry.name);
  if (entry.isDirectory()) return scanDirectory(fullPath, base);
  if (!isScannableSource(entry.name)) return [];
  // Forward slashes everywhere: the reported paths are compared across platforms, and a
  // Windows separator would silently fail every name match downstream.
  return [path.relative(base, fullPath).replace(/\\/g, '/')];
}

/** Whether this directory is one the scan must not descend into. */
function isSkippedDirectory(entry: fs.Dirent): boolean {
  return entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name);
}

/**
 * Extensions the layer analysis reads.
 *
 * `.ts` and `.js` alone made the gate blind to every other ecosystem, and the
 * blindness was silent: a .NET repository's 14 xunit `.cs` files were not
 * "skipped", they were never a candidate, so the report said "Tests: 0 total".
 *
 * The list now covers the ecosystems `isTestFile` recognises. Pairing is still by
 * NAME, which is why the additions are the languages whose test conventions put
 * the name in the filename (`FooTests.cs`, `foo_test.go`, `FooTest.java`).
 *
 * `.tsx` and `.jsx` stay absent: they never appeared in the sets this analysis was
 * built for, and adding an extension whose tests are not named after their source
 * would create unpaired entries rather than pairing them.
 */
const SCANNED_EXTENSIONS = ['.ts', '.js', '.cs', '.go', '.py', '.java', '.kt', '.rb', '.php', '.bats', '.sh'];

/** Whether this file is one the scan reports. */
function isScannableSource(name: string): boolean {
  return SCANNED_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/**
 * Every extension the scan reads. Exported for the anti-drift guard (#956): the
 * invariant is that each of these is described either by a PAIRING_CONVENTIONS entry
 * or by NO_PAIRING_CONVENTION, so a new extension cannot be scanned-but-unpairable by
 * accident.
 */
export function scannedExtensions(): string[] {
  return [...SCANNED_EXTENSIONS];
}

// ── Main Analysis ──

/** How many unpaired sources are listed individually before summarising. */
const UNPAIRED_DISPLAY_LIMIT = 10;

/** The per-layer counts one scan produces, before formatting. */
interface LayerCounts {
  sourceFiles: string[];
  testFiles: string[];
  unitTests: string[];
  integrationTests: string[];
  e2eTests: string[];
  unpairedSources: string[];
  outOfScopeSources: string[];
  shellSuites: string[];
  pairedCount: number;
}

/**
 * Append the Layer 1 block: pairing rate plus the unpaired list, truncated once
 * it gets long enough that printing every path would bury the summary (#620).
 */
/**
 * The Layer-1 pairing line, or the honest statement that there is nothing to pair.
 *
 * #910: a zero denominator was rendered as `0/0 (100%)`. That is the "nothing was
 * measured, reported as perfect" shape this repository keeps finding, and 100 is
 * the least defensible number to choose for an empty set — the sibling `pbt` gate
 * already says `not measured (no test files were found to inspect)` for the same
 * state, and two gates describing one repository must not disagree.
 *
 * @param paired sources that have the sibling test they should
 * @param needed sources that could have one
 * @returns the text after `Paired:`
 */
export function pairingLine(paired: number, needed: number): string {
  if (needed === 0) return `${paired}/0 — not measured (no source files need tests)`;
  return `${paired}/${needed} (${Math.round((paired / needed) * 100)}%)`;
}

function appendPairingLines(messages: string[], counts: LayerCounts, totalNeedingTests: number): void {
  messages.push('  Layer 1 (Unit Pairing):');
  messages.push(`    Paired:    ${pairingLine(counts.pairedCount, totalNeedingTests)}`);

  appendUnpairedLines(messages, counts.unpairedSources);

  // Out-of-scope sources get their own line: folding them into the unpaired list
  // would ask the reader to write a module test for a shell script (#642).
  //
  // #956: named by EXTENSION, never as "shell/other". The old label filed 20 C#
  // source files under "shell", which was a factual error in the report and read as
  // "C# needs no tests" — the opposite of the truth for a .NET project with 32 xunit
  // suites.
  if (counts.outOfScopeSources.length > 0) {
    const exts = unpairableExtensionsIn(counts.outOfScopeSources).join(', ');
    messages.push(`    Not pair-able (no pairing convention for ${exts}): ${counts.outOfScopeSources.length}`);
  }
}

/** Unpaired list, kept short enough not to bury the summary above it (#620). */
function appendUnpairedLines(messages: string[], unpaired: string[]): void {
  if (unpaired.length === 0) return;
  if (unpaired.length <= UNPAIRED_DISPLAY_LIMIT) {
    messages.push(`    Unpaired:  ${unpaired.join(', ')}`);
    return;
  }
  messages.push(`    Unpaired:  ${unpaired.length} files (showing first 10)`);
  unpaired.slice(0, UNPAIRED_DISPLAY_LIMIT).forEach(f => messages.push(`      - ${f}`));
}

/** Format the console block for one analysis. */
function buildLayerMessages(counts: LayerCounts, totalNeedingTests: number): string[] {
  const messages: string[] = [
    '',
    '━━━ Test Layer Analytics ━━━',
    '',
    `  Sources:     ${counts.sourceFiles.length} files`,
    `  Tests:       ${counts.testFiles.length + counts.shellSuites.length} total`,
    `    Unit:      ${counts.unitTests.length}`,
    `    Integra:   ${counts.integrationTests.length + counts.shellSuites.length}`,
    `    E2E:       ${counts.e2eTests.length}`,
    // Printed separately rather than folded into "Integra": whether a suite is
    // BATS or a TS integration test is a fact about the repo that the reader is
    // here to learn, and a shell suite is never counted as a unit test (#642).
    `    Shell:     ${counts.shellSuites.length}`,
    '',
  ];

  appendPairingLines(messages, counts, totalNeedingTests);

  // Layers 2 and 3 only earn a section when they have content.
  if (counts.integrationTests.length > 0) {
    messages.push('', `  Layer 2 (Integration): ${counts.integrationTests.length} files`);
  }
  if (counts.e2eTests.length > 0) {
    messages.push('', `  Layer 3 (E2E): ${counts.e2eTests.length} files`);
  }
  messages.push('');

  return messages;
}

/**
 * Layer 1 pairing: split sources into paired and unpaired against the test that should
 * cover each one, using the convention that describes its language.
 *
 * #956: this used to ask `findExpectedTest`, which hardcoded the TypeScript sibling
 * shape for every language — so a `.cs` source was checked against `<name>.cs.test.ts`,
 * a path no .NET project has ever produced.
 */
function computePairing(
  sourceFiles: string[],
  allFiles: string[],
  opts: { rooted?: boolean } = {},
): { unpairedSources: string[]; outOfScopeSources: string[]; pairedCount: number } {
  const rooted = opts.rooted === true;
  const index = buildPairingIndex(allFiles, rooted);
  const unpairedSources: string[] = [];
  const outOfScopeSources: string[] = [];
  let pairedCount = 0;

  for (const source of sourceFiles) {
    if (isExempt(path.basename(source))) continue;
    // A source the convention does not describe is not "unpaired" -- nobody was
    // ever asked to pair it. Reporting it as unpaired would send the reader to
    // write a module test for a shell script (#642).
    const convention = conventionFor(source);
    if (!convention) {
      outOfScopeSources.push(source);
      continue;
    }
    if (findExpectedTest(rooted ? source : path.join('src', source), convention, index)) {
      pairedCount++;
    } else {
      unpairedSources.push(source);
    }
  }

  return { unpairedSources, outOfScopeSources, pairedCount };
}

/**
 * Directories that hold test suites but are not under `src/` (#642).
 *
 * `test-layers` used to scan only `<repo>/src`, so this repository's 166 BATS
 * suites were invisible: the report said "Integration: 0" about a repo whose
 * hook tests spawn real git, real shell adapters and real processes. A metric
 * that omits 37% of the suites cannot be used to judge the test strategy.
 */
const SHELL_SUITE_DIRS = [
  'githooks/__tests__',
  'scripts/__tests__',
  'tests',
  'test',
];

/** A shell-level test suite: BATS or a bare .test.cjs/.test.mjs. */
function isShellSuite(normalized: string): boolean {
  return /\.test\.bats$/.test(normalized)
    || /\.test\.(cjs|mjs)$/.test(normalized)
    || /\/__tests__\/[^/]+\.bats$/.test(normalized);
}

/**
 * Find test suites outside `src/` (#642).
 *
 * Bounded to the conventional test directories rather than walking the whole
 * repo: node_modules and build output would otherwise dominate, and a suite that
 * is not under one of these roots is not discoverable by the runner either.
 */
function listDirNames(abs: string): string[] {
  try {
    // Explicit encoding: without it readdirSync may hand back Buffer entries.
    // The array check covers stubbed/mocked fs implementations too -- a suite
    // that exercises the "directory missing" path must not crash the scanner.
    const listing = fs.readdirSync(abs, { encoding: 'utf8' });
    return Array.isArray(listing) ? listing : [];
  } catch {
    return [];
  }
}

/** Suites under one shell-test root, as repo-relative forward-slash paths. */
function suitesInDir(root: string, rel: string): string[] {
  const prefix = rel.split(path.sep).join('/');
  return listDirNames(path.join(root, rel))
    .map(name => `${prefix}/${name}`)
    .filter(isShellSuite);
}

export function discoverShellSuites(cwd?: string): string[] {
  const root = cwd || process.cwd();
  const found = SHELL_SUITE_DIRS.flatMap(rel => suitesInDir(root, rel));
  // Sorted so the report is stable across filesystems with differing readdir order.
  return found.sort();
}

/**
 * Whether the pairing convention is silent about this file (#642, #956).
 *
 * Derived from PAIRING_CONVENTIONS rather than from a second hand-written list: a
 * language is "pair-able" exactly when a convention describes it, which is the whole
 * point of having one table.
 */
function isPairingOutOfScope(filePath: string): boolean {
  return conventionFor(filePath) === null;
}

/** The extensions among `sources` that no convention describes, for the report line. */
function unpairableExtensionsIn(sources: string[]): string[] {
  const seen = new Set<string>();
  for (const source of sources) {
    const ext = path.extname(source).toLowerCase();
    if (ext) seen.add(ext);
  }
  return [...seen].sort();
}

/** The summary block; shell suites are added to the test total (#642). */
function buildSummary(counts: LayerCounts, shellOutsideSrc: string[]): TestLayerReport['summary'] {
  return {
    totalSources: counts.sourceFiles.length,
    totalTests: counts.testFiles.length + shellOutsideSrc.length,
    unitTests: counts.unitTests.length,
    integrationTests: counts.integrationTests.length,
    e2eTests: counts.e2eTests.length,
  };
}

/**
 * Shell-level suites that the src/ scan did not already pick up (#642).
 *
 * Keeping these out of the count made "Integration: 0" a statement about the
 * scanner rather than about the repository.
 */
function shellSuitesOutside(testFiles: string[], dir: string): string[] {
  return discoverShellSuites(dir).filter(f => !testFiles.includes(f));
}

/**
 * Analyze test layer distribution for a project.
 */
/**
 * Split the scanned files into SOURCES and TESTS.
 *
 * An excluded path is not a source, and a test file is not a source either -- the two
 * filters are separate because a test that is also matched by an exclude pattern must
 * still count as a test.
 */
function splitSourcesAndTests(allFiles: string[]): { sourceFiles: string[]; testFiles: string[] } {
  return {
    sourceFiles: allFiles.filter((f) => !isExcluded(f) && !isTestFile(f)),
    testFiles: allFiles.filter((f) => isTestFile(f)),
  };
}

/** The counts one analysis produces, from the file lists. */
function gatherCounts(
  sourceFiles: string[],
  testFiles: string[],
  allFiles: string[],
  shellOutsideSrc: string[],
): LayerCounts {
  const byLayer = (layer: string): string[] => testFiles.filter((f) => classifyTestLayer(f) === layer);
  const { unpairedSources, outOfScopeSources, pairedCount } = computePairing(sourceFiles, allFiles);
  return {
    sourceFiles,
    testFiles,
    unitTests: byLayer('unit'),
    integrationTests: byLayer('integration'),
    e2eTests: byLayer('e2e'),
    unpairedSources,
    outOfScopeSources,
    shellSuites: shellOutsideSrc,
    pairedCount,
  };
}

/**
 * How many sources the pair rate is computed over.
 *
 * Exempt names and out-of-scope sources are removed from the DENOMINATOR rather than
 * counted as unpaired: a barrel file or a type-only module has no test to pair with, and
 * including it would make the rate a statement about the exemption list.
 */
function countNeedingTests(sourceFiles: string[]): number {
  return sourceFiles.filter((f) => !isExempt(path.basename(f)) && !isPairingOutOfScope(f)).length;
}

/**
 * Where tests are looked for, in addition to `src/`.
 *
 * `src/` alone was the scan root, so a repository keeping its tests beside the
 * code -- `tests/`, `test/`, `plugin/test/`, `spec/` -- had them counted as
 * nothing at all (#859). The measured case: 14 xunit `.cs`, 15 `test/*.js` and 3
 * `plugin/test/*.js`, all runnable, reported as "Tests: 0 total".
 *
 * Only directories that EXIST are scanned, so this costs nothing on a repository
 * that keeps everything under `src/`. `plugin/` is listed because plugin layouts
 * put their tests one level down (`plugin/test/`), which the segment rule then
 * recognises.
 */
const TEST_ROOT_CANDIDATES = ['tests', 'test', 'spec', 'specs', 'plugin', '__tests__'];

/**
 * Whether a nested directory is a test root already covered by another scan
 * pass (root-level candidates and shell-suite directories).
 */
function isScannedTestRoot(name: string, rel: string): boolean {
  return rel !== '' && TEST_ROOT_CANDIDATES.includes(name) && !SHELL_SUITE_DIRS.includes(rel);
}

/**
 * Find test roots nested below the repository root (e.g. `tool/test`,
 * `packages/app/tests`). A repository whose product lives in a subdirectory
 * otherwise reports "0 test files scanned" while its suites run on every commit.
 */
function readDirEntries(dir: string, rel: string): fs.Dirent[] {
  try {
    const entries = fs.readdirSync(rel ? path.join(dir, rel) : dir, { withFileTypes: true });
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function isIgnoredNestedName(name: string): boolean {
  return SKIPPED_DIRECTORIES.has(name) || name.startsWith('.');
}

function collectNestedTestRootFiles(dir: string, rel: string, name: string, childRel: string, out: string[]): void {
  if (rel === '' || !isScannedTestRoot(name, childRel)) return;
  for (const f of scanDirectory(path.join(dir, childRel))) out.push(`${childRel}/${f}`);
}

function shouldDescendIntoNested(rel: string, name: string, childRel: string): boolean {
  if (rel === '' && name === 'src') return false;
  return !SHELL_SUITE_DIRS.includes(childRel);
}

function visitNestedDirectory(dir: string, rel: string, name: string, out: string[]): void {
  if (isIgnoredNestedName(name)) return;
  const childRel = rel ? `${rel}/${name}` : name;
  if (TEST_ROOT_CANDIDATES.includes(name)) {
    collectNestedTestRootFiles(dir, rel, name, childRel, out);
    return;
  }
  if (shouldDescendIntoNested(rel, name, childRel)) scanNestedTestRoots(dir, childRel, out);
}

function scanNestedTestRoots(dir: string, rel: string, out: string[]): void {
  for (const entry of readDirEntries(dir, rel)) {
    if (!entry.isDirectory()) continue;
    visitNestedDirectory(dir, rel, entry.name, out);
  }
}

/**
 * Files from test roots outside `src/` that actually exist.
 *
 * Each entry is prefixed with its own directory so the path keeps the segment the
 * classifier keys on. A missing directory contributes nothing rather than an
 * error: most repositories have only `src/`, and a gate that fails on an absent
 * conventional directory would fail everywhere.
 */
function collectAdditionalTestRoots(dir: string): string[] {
  const out = new Set<string>();
  for (const root of TEST_ROOT_CANDIDATES) {
    const full = path.join(dir, root);
    if (!fs.existsSync(full)) continue;
    for (const rel of scanDirectory(full)) out.add(path.join(root, rel));
  }
  const nested: string[] = [];
  scanNestedTestRoots(dir, '', nested);
  for (const file of nested) out.add(file);
  return [...out];
}

export function analyzeTestLayers(cwd?: string): TestLayerReport {
  const dir = cwd || process.cwd();
  const allFiles = [...new Set([
    ...scanDirectory(path.join(dir, 'src')),
    ...collectAdditionalTestRoots(dir),
  ])];

  const { sourceFiles, testFiles } = splitSourcesAndTests(allFiles);
  const shellOutsideSrc = shellSuitesOutside(testFiles, dir);
  const counts = gatherCounts(sourceFiles, testFiles, allFiles, shellOutsideSrc);
  const totalNeedingTests = countNeedingTests(sourceFiles);

  return {
    summary: buildSummary(counts, shellOutsideSrc),
    layer1: {
      pairedSources: counts.pairedCount,
      unpairedSources: counts.unpairedSources,
      outOfScopeSources: counts.outOfScopeSources,
      pairRate: totalNeedingTests > 0 ? Math.round((counts.pairedCount / totalNeedingTests) * 100) : 0,
    },
    shellSuites: {
      total: shellOutsideSrc.length,
      bats: shellOutsideSrc.filter(f => f.endsWith('.test.bats') || f.endsWith('.bats')).length,
      files: shellOutsideSrc,
    },
    layer2: {
      integrationFiles: counts.integrationTests.length,
    },
    layer3: {
      e2eFiles: counts.e2eTests.length,
    },
    verdict: 'INFO',
    messages: buildLayerMessages(counts, totalNeedingTests),
  };
}



export const testLayersInternals = {
  isExcluded,
  isExempt,
  classifyTestLayer,
  readDirectoryEntries,
  isSkippedDirectory,
  isScannableSource,
  isPairingOutOfScope,
  computePairing,
  scanDirectory,
  collectAdditionalTestRoots,
};

export { pairableExtensions, unpairableExtensions } from './test-layers-pairing';
export { analyzeTestLayersGateReport } from './test-layers-gate';
export type { GateReport, GateLayerCount, GateReflectionFile } from './test-layers-gate';

// ── CLI Entry Point ──

const BLOCK_CLI_FLAGS = new Set(['--run', '--gate', '--block', '--cwd', '--base', '--artifacts', '--e2e']);
const BLOCK_CLI_VALUE_FLAGS = new Set(['--cwd', '--base', '--artifacts']);

/** Why one CLI token is rejected, or null when it is a valid occurrence. */
function blockCliArgProblem(arg: string, seen: Set<string>): string | null {
  if (!BLOCK_CLI_FLAGS.has(arg)) return `unknown or positional argument: ${arg}`;
  if (seen.has(arg)) return `duplicate ${arg}`;
  return null;
}

function validateBlockCliArgs(args: string[]): string | null {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const problem = blockCliArgProblem(arg, seen);
    if (problem) return problem;
    seen.add(arg);
    if (!BLOCK_CLI_VALUE_FLAGS.has(arg)) continue;
    const value = args[i + 1];
    if (!value || value.startsWith('--')) return `${arg} requires a value`;
    i += 1;
  }
  if (!seen.has('--gate')) return '--block requires --gate';
  if (!seen.has('--run')) return '--gate/--block requires --run';
  if (seen.has('--e2e') && !seen.has('--block')) return '--e2e requires --block';
  return null;
}

const cliArgs = process.argv.slice(2);
if (!cliArgs.includes('--run') && (cliArgs.includes('--gate') || cliArgs.includes('--block'))) {
  console.error('test-layers: --gate/--block requires --run');
  process.exit(2);
}

if (cliArgs.includes('--run')) {
  const cwdIdx = cliArgs.indexOf('--cwd');
  const cwdArg = cwdIdx >= 0 ? cliArgs[cwdIdx + 1] : undefined;
  const cwd = cwdArg !== undefined ? cwdArg : process.cwd();
  if (cwdIdx >= 0 && (cwdArg === undefined || cwdArg.startsWith('--'))) {
    console.error('test-layers --gate: --cwd requires a directory argument');
    process.exit(2);
  }
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    console.error(`test-layers --gate: --cwd directory not found: ${cwd}`);
    process.exit(2);
  }
  if (cliArgs.includes('--block')) {
    const blockError = validateBlockCliArgs(cliArgs);
    if (blockError) {
      console.error(`test-layers --gate --block: ${blockError}`);
      process.exit(2);
    }
    removeStaleBlockReport(cwd);
    try {
      const flagValue = (flag: string): string | undefined => {
        const idx = cliArgs.indexOf(flag);
        return idx >= 0 ? cliArgs[idx + 1] : undefined;
      };
      const report = analyzeTestLayersBlockReport(cwd, {
        base: flagValue('--base'),
        artifactsDir: flagValue('--artifacts'),
        e2e: cliArgs.includes('--e2e'),
      });
      if (!writeBlockReport(cwd, report)) throw new Error('block report could not be written');
      console.log(`test-layers blocking gate: ${report.verdict} (${report.findings.length} finding(s))`);
      process.exit(report.exit_code);
    } catch (err) {
      removeStaleBlockReport(cwd);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`test-layers --gate --block: ${message.slice(0, 200)}`);
      process.exit(2);
    }
  }
  if (cliArgs.includes('--gate') || cliArgs.includes('--json')) {
    const gateReport = gateReportOf(cwd);
    if (cliArgs.includes('--gate')) {
      try {
        // Refuse to write through a symlinked .xp-gate directory or report file: a
        // crafted clone could point either outside the repository.
        const outDir = resolveSafeOutDir(cwd);
        if (outDir) {
          fs.writeFileSync(path.join(outDir, 'test-layers-report.json'), JSON.stringify(gateReport, null, 2));
        } else {
          removeStaleReport(cwd);
          console.error('test-layers --gate: report NOT written (unsafe or missing .xp-gate directory)');
        }
      } catch (err) {
        removeStaleReport(cwd);
        console.error(`test-layers --gate: report NOT written (${String(err)})`);
      }
    }
    if (cliArgs.includes('--json')) {
      // Stable machine-readable output (#1182): stdout is pure JSON.
      process.stdout.write(`${JSON.stringify(gateReport, null, 2)}\n`);
      process.exit(0);
    }
    gateReport.messages.forEach(m => console.log(m));
    process.exit(0);
  }
  const report = analyzeTestLayers(cwd);
  report.messages.forEach(m => console.log(m));
  process.exit(0);
}
