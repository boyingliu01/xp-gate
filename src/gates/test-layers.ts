/**
 * Test Layer Analytics — reports test distribution across unit/integration/e2e layers.
 * Implements #359: layered test protection network (analytics/report mode).
 *
 * Does NOT block commits/pushes. Provides visibility into test coverage distribution.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { load as loadYaml } from 'js-yaml';
import { buildOutputDirs } from './project-files';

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
  /(?:^|\/)[A-Za-z0-9_.]*Tests?\.cs$/,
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

/**
 * One language family's test-naming convention — and therefore whether the pairing
 * layer can speak about that language at all (#956).
 *
 * This table is the SINGLE source for "which extensions can be paired". It used to be
 * two lists: SCANNED_EXTENSIONS for what to count, and a hand-written allow-list inside
 * `isPairingOutOfScope` for what to pair. They drifted exactly once, on `cs` — scanned
 * since #859, absent from the allow-list — and 20 real C# sources were reported as
 * "Not pair-able (shell/other)" while the same file already contained a working
 * `*Tests?.cs` test convention.
 *
 * A language now either has a convention here or is reported as unpairable BY NAME
 * (see NO_PAIRING_CONVENTION), never silently filed under "shell/other".
 */
interface PairingConvention {
  readonly label: string;
  readonly extensions: readonly string[];
  /** Tests that sit beside the source and differ only in name (TS/JS today). */
  readonly siblingPaths?: (sourcePath: string, stem: string) => string[];
  /**
   * Tests that move elsewhere and add a suffix — the .NET/Java/Go/Python shape.
   * Literal basenames rather than regexes, so the lookup is a map hit rather than a
   * scan over every test file in the tree.
   */
  readonly testBasenames?: (stem: string) => string[];
}

const PAIRING_CONVENTIONS: readonly PairingConvention[] = [
  {
    label: 'TypeScript/JavaScript',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
    siblingPaths: (sourcePath, stem) => {
      const dir = path.dirname(sourcePath);
      const parent = path.dirname(dir);
      const ext = path.extname(sourcePath).toLowerCase();
      const exts = ['.ts', '.tsx'].includes(ext) ? ['.ts'] : ['.js', '.mjs', '.cjs'];
      return exts.flatMap((e) => [
        path.join(dir, `${stem}.test${e}`),
        path.join(dir, `${stem}.spec${e}`),
        path.join(dir, '__tests__', `${stem}.test${e}`),
        path.join(parent, '__tests__', `${stem}.test${e}`),
      ]);
    },
  },
  {
    label: '.NET',
    extensions: ['.cs'],
    // Cross-directory and renamed: src/Foo/Bar.cs -> tests/X.Tests/BarTests.cs.
    // The previous sibling rule could never pair a .cs file — it built
    // `<name>.cs.test.ts`-shaped paths — which is why adding `cs` to the old
    // allow-list alone produced a measured 0/20 (#956).
    testBasenames: (stem) => [`${stem}Test`, `${stem}Tests`, `${stem}Spec`],
  },
  {
    label: 'Python',
    extensions: ['.py'],
    testBasenames: (stem) => [`test_${stem}`, `${stem}_test`],
  },
  {
    label: 'Go',
    extensions: ['.go'],
    testBasenames: (stem) => [`${stem}_test`],
  },
  {
    label: 'Java/Kotlin/Scala',
    extensions: ['.java', '.kt', '.kts', '.scala'],
    testBasenames: (stem) => [`${stem}Test`, `${stem}Tests`, `${stem}IT`, `${stem}Spec`],
  },
  {
    label: 'Ruby',
    extensions: ['.rb'],
    testBasenames: (stem) => [`${stem}_spec`],
  },
  {
    label: 'PHP',
    extensions: ['.php'],
    testBasenames: (stem) => [`${stem}_test`, `test_${stem}`],
  },
];

/**
 * Extensions the scan reads but the pairing layer deliberately does not describe,
 * each with the reason it cannot be paired.
 *
 * Kept as an explicit, reasoned list rather than as the residue of a filter: a language
 * that is scanned and silently unpaired is exactly the drift #956 is about, and the
 * guard test asserts this table plus PAIRING_CONVENTIONS covers SCANNED_EXTENSIONS
 * exactly — so a new extension cannot be added to one and forgotten in the other.
 */
const NO_PAIRING_CONVENTION: Readonly<Record<string, string>> = {
  '.sh': 'enforced by the BATS suite next to it, not by a sibling module test (#642)',
  '.bats': 'a BATS file IS the test',
};

/** The convention that describes this path's language, or null when none does. */
function conventionFor(filePath: string): PairingConvention | null {
  const ext = path.extname(filePath).toLowerCase();
  return PAIRING_CONVENTIONS.find((c) => c.extensions.includes(ext)) ?? null;
}

/**
 * Extensions that are scanned but have no pairing convention, with their reasons.
 *
 * Exported for the guard test: the invariant is that this set plus every convention's
 * extensions equals SCANNED_EXTENSIONS.
 */
export function unpairableExtensions(): Record<string, string> {
  return { ...NO_PAIRING_CONVENTION };
}

/** Every extension a language convention describes. */
export function pairableExtensions(): string[] {
  return PAIRING_CONVENTIONS.flatMap((c) => [...c.extensions]);
}

/** The lookups pairing needs, built once per analysis. */
interface PairingIndex {
  /** Every scanned path, src-prefixed exactly as `computePairing` resolves sources. */
  paths: Set<string>;
  /** Lower-cased test basename without extension -> paths carrying it. */
  testBasenames: Map<string, string[]>;
}

/**
 * Group paths by their lower-cased basename without extension.
 *
 * Lower-cased because .NET and Java name the test file after the type it covers, and a
 * case mismatch is not a different test. Split out of `buildPairingIndex` so that
 * function stays a two-line assembly instead of carrying the bucketing loop too.
 *
 * @param allFiles scanned paths
 * @returns basename -> paths carrying it
 */
function groupByTestBasename(allFiles: string[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const file of allFiles) {
    const key = path.basename(file, path.extname(file)).toLowerCase();
    const bucket = grouped.get(key);
    if (bucket) bucket.push(file);
    else grouped.set(key, [file]);
  }
  return grouped;
}

/** Build the index from the scanned paths.
 *
 * `rooted` says whether the paths already carry their repo-relative root (the
 * --gate scan starts at the repository root). The original console scan gives
 * src-relative paths, which are rooted under 'src' here — once, never twice.
 */
function buildPairingIndex(allFiles: string[], rooted = false): PairingIndex {
  const paths = new Set(allFiles.map((f) => (rooted ? f : path.join('src', f))));
  const testBasenames = groupByTestBasename(rooted ? allFiles.filter(isTestFile) : allFiles);
  return { paths, testBasenames };
}

/**
 * The test file that covers `sourcePath`, or null when none was found.
 *
 * Sibling conventions win first because they are path-exact; the basename conventions
 * follow, because .NET and Java move the test into another project directory where no
 * relative path relationship survives.
 *
 * @param sourcePath src-prefixed source path
 * @param convention the language's convention
 * @param index prebuilt lookups
 * @returns the matching test path, or null
 */
function findExpectedTest(
  sourcePath: string,
  convention: PairingConvention,
  index: PairingIndex,
): string | null {
  const stem = path.basename(sourcePath, path.extname(sourcePath));
  // Sibling paths win: they are path-exact, while a basename convention searches the
  // whole tree. The two lookups are separate questions and read better apart.
  return bySiblingPath(sourcePath, stem, convention, index)
    ?? byTestBasename(stem, convention, index);
}

/**
 * The sibling test file, when the language's convention places one beside the source.
 *
 * @param sourcePath src-prefixed source path
 * @param stem filename without extension
 * @param convention the language's convention
 * @param index prebuilt lookups
 * @returns the matching path, or null
 */
function bySiblingPath(
  sourcePath: string,
  stem: string,
  convention: PairingConvention,
  index: PairingIndex,
): string | null {
  for (const candidate of convention.siblingPaths?.(sourcePath, stem) ?? []) {
    if (index.paths.has(candidate)) return candidate;
  }
  return null;
}

/**
 * The renamed test file, when the convention moves it into another directory.
 *
 * The lookup is case-insensitive because .NET and Java name a test after the type it
 * covers, and a case mismatch is not a different test.
 *
 * @param stem filename without extension
 * @param convention the language's convention
 * @param index prebuilt lookups
 * @returns the matching path, or null
 */
function byTestBasename(
  stem: string,
  convention: PairingConvention,
  index: PairingIndex,
): string | null {
  for (const name of convention.testBasenames?.(stem) ?? []) {
    const match = index.testBasenames.get(name.toLowerCase());
    if (match && match.length > 0) return match[0];
  }
  return null;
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
 * Files from test roots outside `src/` that actually exist.
 *
 * Each entry is prefixed with its own directory so the path keeps the segment the
 * classifier keys on. A missing directory contributes nothing rather than an
 * error: most repositories have only `src/`, and a gate that fails on an absent
 * conventional directory would fail everywhere.
 */
function collectAdditionalTestRoots(dir: string): string[] {
  const out: string[] = [];
  for (const root of TEST_ROOT_CANDIDATES) {
    const full = path.join(dir, root);
    if (!fs.existsSync(full)) continue;
    for (const rel of scanDirectory(full)) out.push(path.join(root, rel));
  }
  return out;
}

export function analyzeTestLayers(cwd?: string): TestLayerReport {
  const dir = cwd || process.cwd();
  const allFiles = [
    ...scanDirectory(path.join(dir, 'src')),
    ...collectAdditionalTestRoots(dir),
  ];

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



// ── Gate Report (--gate, P1: measurement only) ──

interface GateLayerCount {
  test_files: number;
  test_cases: number;
  min_percent: number;
  percent: number | null;
  below_threshold: boolean;
}

interface GateReflectionFile {
  path: string;
  sha256: string;
  in_baseline: boolean;
}

export interface GateReport {
  schema_version: '1.0';
  verdict: 'INFO';
  exit_code: 0;
  generated_at: string;
  head_commit: string | null;
  changed_files_basis: string;
  changed_files: string[];
  layers: { unit: GateLayerCount; integration: GateLayerCount; e2e: GateLayerCount };
  pairing: { paired: number; needed: number; rate: number; unpaired: string[]; out_of_scope: string[] };
  legacy: { reflection_only: GateReflectionFile[]; shared_helpers: GateReflectionFile[] };
  scope: { declared_layers: string[]; coverage_include: string[]; mismatch: string[] };
  waivers: string[];
  e2e: { declared: boolean; not_applicable: boolean; command: string[] | null; executed: false };
  checks: Array<{ id: string; status: 'INFO'; message: string }>;
  messages: string[];
}

/** Test file conventions that mark a layer, by filename suffix or directory segment. */
function gateLayerOf(filePath: string): 'unit' | 'integration' | 'e2e' {
  // Single rule table: delegate to classifyTestLayer (console path) so both
  // reports classify a file into the same layer.
  const layer = classifyTestLayer(filePath);
  return layer === 'unknown' ? 'unit' : layer;
}

/** Every file under `dir`, relative forward-slash paths. */
function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readDirectoryEntries(dir)) {
    if (isSkippedDirectory(entry)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

function isTestLike(filePath: string): boolean {
  // isTestFile is the single source of test-file conventions; the extra PHP
  // convention mirrors the PHP pairing entry (foo_test.php / test_foo.php).
  return isTestFile(filePath) || /(?:(?:^|\/)test_[^/]+\.php$|_test\.php$)/.test(filePath.replace(/\\/g, '/'));
}

/** Max bytes read from any single candidate file (avoid FIFO/huge-file stalls). */
const GATE_READ_LIMIT = 2 * 1024 * 1024;

/** Read a candidate file safely: regular file, not a symlink, bounded size. */
function readBounded(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > GATE_READ_LIMIT) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Count `it(`/`test(` occurrences as a cheap case-count signal. */
function countCases(content: string): number {
  return (content.match(/\b(?:it|test)\s*\(/g) || []).length;
}

/** Read .xp-gate/test-strategy.yml, tolerating absence and malformed input. */
function readTestStrategy(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, '.xp-gate', 'test-strategy.yml');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = readBounded(file);
    if (raw === null) return null;
    const loaded = loadYaml(raw);
    return loaded && typeof loaded === 'object' ? loaded as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Files matching the reflection-only marker, per language adapter. */
const REFLECTION_MARKERS = /ReflectionMethod|ReflectionProperty|invokeMethod|setAccessible|Reflect\.apply/;

/**
 * The P1 measurement report for `xp-gate test-layers --gate`.
 *
 * Measurement only: verdict is always INFO and exit code always 0. Blocking
 * policy belongs to the consumer (quality-hub, DR-007), never this report.
 */
/** Layer counts for one layer key. */
function gateLayerCounts(files: string[], dir: string, layer: 'unit' | 'integration' | 'e2e'): GateLayerCount {
  const layerFiles = files.filter(f => gateLayerOf(f) === layer);
  let cases = 0;
  for (const f of layerFiles) {
    const content = readBounded(path.join(dir, f));
    if (content !== null) cases += countCases(content);
  }
  return { test_files: layerFiles.length, test_cases: cases, min_percent: 0, percent: null, below_threshold: false };
}

/** Declared layer keys from the parsed strategy object. */
function declaredLayerKeys(strategy: Record<string, unknown> | null): string[] {
  if (!strategy || !strategy.layers || typeof strategy.layers !== 'object') return [];
  return Object.keys(strategy.layers as Record<string, unknown>);
}

/** coverage.include values from the parsed strategy object. */
function coverageIncludeOf(strategy: Record<string, unknown> | null): string[] {
  const coverage = strategy?.coverage as Record<string, unknown> | undefined;
  return Array.isArray(coverage?.include)
    ? (coverage.include as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
}

/** Declared layer paths, keyed by layer name. */
function declaredLayerPaths(strategy: Record<string, unknown> | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const layers = strategy?.layers;
  if (!layers || typeof layers !== 'object') return out;
  for (const [name, cfg] of Object.entries(layers as Record<string, unknown>)) {
    const paths = cfg && typeof cfg === 'object' ? (cfg as { paths?: unknown }).paths : undefined;
    out[name] = Array.isArray(paths) ? (paths as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  }
  return out;
}

/**
 * Layers whose declared paths are NOT covered by coverage.include.
 * A declared path is covered when some include entry equals it or is a prefix
 * of it (dir/ prefix comparison, forward slashes).
 */
function scopeMismatchOf(strategy: Record<string, unknown> | null): string[] {
  const include = coverageIncludeOf(strategy).map(p => p.replace(/\\/g, '/').replace(/\/+$/, ''));
  const declared = declaredLayerPaths(strategy);
  const out: string[] = [];
  for (const [layer, paths] of Object.entries(declared)) {
    const covered = paths.every((p) => {
      const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
      return include.some((inc) => inc === norm || norm.startsWith(`${inc}/`) || inc.startsWith(`${norm}/`));
    });
    if (!covered) out.push(layer);
  }
  return out;
}

/** Reflection-only test files, each with its content sha256. */
function reflectionOnlyFiles(files: string[], dir: string): GateReflectionFile[] {
  const out: GateReflectionFile[] = [];
  for (const f of files) {
    const content = readBounded(path.join(dir, f));
    if (content !== null && REFLECTION_MARKERS.test(content)) {
      out.push({ path: f, sha256: crypto.createHash('sha256').update(content).digest('hex'), in_baseline: false });
    }
  }
  return out;
}

/** Drop a previous run's report so a failed write never leaves stale evidence. */
function removeStaleReport(cwd: string): void {
  try {
    const dir = path.join(cwd, '.xp-gate');
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    const f = path.join(dir, 'test-layers-report.json');
    if (fs.existsSync(f) && fs.lstatSync(f).isFile()) fs.unlinkSync(f);
  } catch { /* nothing to remove */ }
}

/** Resolve the .xp-gate output dir, refusing a symlinked dir or report file. */
function resolveSafeOutDir(cwd: string): string | null {
  const outDir = path.join(cwd, '.xp-gate');
  try {
    if (fs.lstatSync(outDir).isSymbolicLink()) return null;
    if (fs.existsSync(outDir) && !fs.lstatSync(outDir).isDirectory()) return null;
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, 'test-layers-report.json');
    if (fs.existsSync(outFile) && fs.lstatSync(outFile).isSymbolicLink()) fs.unlinkSync(outFile);
    return outDir;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      try { fs.mkdirSync(outDir, { recursive: true }); return outDir; } catch { return null; }
    }
    return null;
  }
}

/** e2e declaration state read from the strategy object (never executed in P1). */
function e2eDeclaration(strategy: Record<string, unknown> | null): GateReport['e2e'] {
  const e2eCfg = (strategy?.e2e && typeof strategy.e2e === 'object' ? strategy.e2e : {}) as { command?: unknown; not_applicable?: boolean };
  const command = Array.isArray(e2eCfg.command) ? e2eCfg.command as string[] : null;
  return {
    declared: Boolean(command || e2eCfg.not_applicable !== undefined),
    not_applicable: Boolean(e2eCfg.not_applicable),
    command,
    executed: false,
  };
}

/** Pairing block for the gate report (P1: no blocking, unpaired listed). */
function gatePairing(sourceFiles: string[], allFiles: string[]): GateReport['pairing'] {
  // Gate paths are repo-root relative, so computePairing is told they are
  // already rooted (rooted: true) — it must not add a second 'src/' prefix.
  const { unpairedSources, outOfScopeSources, pairedCount } = computePairing(sourceFiles, allFiles, { rooted: true });
  const needed = sourceFiles.filter((f) => !isExempt(path.basename(f)) && !isPairingOutOfScope(f)).length;
  return {
    paired: pairedCount,
    needed,
    rate: needed > 0 ? pairedCount / needed : 0,
    unpaired: unpairedSources,
    out_of_scope: outOfScopeSources,
  };
}

export type { GateLayerCount, GateReflectionFile };

/** The P1 measurement report for `xp-gate test-layers --gate`. */
export function analyzeTestLayersGateReport(cwd?: string): GateReport {
  const dir = cwd || process.cwd();
  const allFiles = walkFiles(dir);
  const testFiles = allFiles.filter(isTestLike);
  const sourceFiles = allFiles.filter(f => !isExcluded(f) && !isTestLike(f) && isScannableSource(f));
  const strategy = readTestStrategy(dir);
  const declaredLayers = declaredLayerKeys(strategy);
  const reflectionOnly = reflectionOnlyFiles(testFiles, dir);

  const layers = {
    unit: gateLayerCounts(testFiles, dir, 'unit'),
    integration: gateLayerCounts(testFiles, dir, 'integration'),
    e2e: gateLayerCounts(testFiles, dir, 'e2e'),
  };
  const pairing = gatePairing(sourceFiles, allFiles);
  const e2e = e2eDeclaration(strategy);

  return {
    schema_version: '1.0',
    verdict: 'INFO',
    exit_code: 0,
    generated_at: new Date().toISOString(),
    head_commit: null,
    changed_files_basis: 'none',
    changed_files: [],
    layers,
    pairing,
    legacy: { reflection_only: reflectionOnly, shared_helpers: [] },
    scope: { declared_layers: declaredLayers, coverage_include: coverageIncludeOf(strategy), mismatch: scopeMismatchOf(strategy) },
    waivers: [],
    e2e,
    checks: [
      { id: 'layers', status: 'INFO', message: `${testFiles.length} test files scanned` },
      { id: 'pairing', status: 'INFO', message: `${pairing.unpaired.length} unpaired sources` },
      { id: 'reflection', status: 'INFO', message: `${reflectionOnly.length} reflection-only files` },
      { id: 'scope', status: 'INFO', message: declaredLayers.length ? `${declaredLayers.length} declared layers` : 'no test-strategy.yml' },
      { id: 'e2e', status: 'INFO', message: 'e2e is never executed in P1 (measurement only)' },
    ],
    messages: [
      `Gate report (P1 measurement): unit=${layers.unit.test_files} integration=${layers.integration.test_files} e2e=${layers.e2e.test_files}`,
      'Measurement only: verdict INFO, exit 0. Blocking policy belongs to the consumer.',
    ],
  };
}

// ── CLI Entry Point ──

if (process.argv.includes('--run')) {
  const cwdIdx = process.argv.indexOf('--cwd');
  const cwdArg = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : undefined;
  const cwd = cwdArg !== undefined ? cwdArg : process.cwd();
  if (cwdIdx >= 0 && (cwdArg === undefined || cwdArg.startsWith('--'))) {
    console.error('test-layers --gate: --cwd requires a directory argument');
    process.exit(2);
  }
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    console.error(`test-layers --gate: --cwd directory not found: ${cwd}`);
    process.exit(2);
  }
  if (process.argv.includes('--gate')) {
    const gateReport = analyzeTestLayersGateReport(cwd);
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
    gateReport.messages.forEach(m => console.log(m));
    process.exit(0);
  }
  const report = analyzeTestLayers(cwd);
  report.messages.forEach(m => console.log(m));
  process.exit(0);
}
