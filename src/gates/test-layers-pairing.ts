/**
 * Pairing conventions and the pairing index — the language-aware rules that decide
 * whether a source file has the sibling/basename test that should cover it.
 *
 * Split out of test-layers.ts to keep the main analysis module under the repository's
 * large-file threshold (1050 lines, .principlesrc clean-code.large-file).
 */
import path from 'path';
import { isTestFile } from './test-layers';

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
export interface PairingConvention {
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
    testBasenames: (stem) => [`${stem}Test`, `${stem}Tests`, `${stem}Spec`, `${stem}.Test`, `${stem}.Tests`, `${stem}.Spec`],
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
    testBasenames: (stem) => [`${stem}_test`, `test_${stem}`, `${stem}Test`],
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
export function conventionFor(filePath: string): PairingConvention | null {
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
export interface PairingIndex {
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
export function groupByTestBasename(allFiles: string[]): Map<string, string[]> {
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
export function buildPairingIndex(allFiles: string[], rooted = false): PairingIndex {
  const norm = (f: string) => f.replace(/\\/g, '/');
  const paths = new Set<string>();
  for (const f of allFiles) {
    paths.add(rooted ? norm(f) : path.join('src', f).replace(/\\/g, '/'));
    // Console scans also pull test roots outside src/ (tests/, __tests__/, plugin/):
    // those paths are already repo-relative, so index them as-is too (MC-01).
    if (!rooted && !f.startsWith('src/')) paths.add(norm(f));
  }
  // The basename bucket is a TEST bucket: a source file sharing a stem with a
  // test must not be counted as its own test (SC-01).
  const testBasenames = groupByTestBasename(allFiles.filter(isTestFile));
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
export function findExpectedTest(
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
export function bySiblingPath(
  sourcePath: string,
  stem: string,
  convention: PairingConvention,
  index: PairingIndex,
): string | null {
  for (const candidate of convention.siblingPaths?.(sourcePath, stem) ?? []) {
    const normalized = candidate.replace(/\\/g, '/');
    if (index.paths.has(normalized)) return normalized;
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
export function byTestBasename(
  stem: string,
  convention: PairingConvention,
  index: PairingIndex,
): string | null {
  for (const name of convention.testBasenames?.(stem) ?? []) {
    const match = index.testBasenames.get(name.toLowerCase());
    // Only a test from the SAME language family counts: `foo_test` is Python's
    // convention for .py and Go's for .go, so a Go test must not pair a Python
    // source (SC-02).
    const sameExt = match?.find((file) => convention.extensions.some((ext) => file.toLowerCase().endsWith(ext)));
    if (sameExt) return sameExt;
  }
  return null;
}

