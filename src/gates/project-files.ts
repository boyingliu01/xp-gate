/**
 * Which files are "our project" — one definition for every gate that has to decide.
 *
 * ## Why this module exists (#960)
 *
 * Measured on the 47 repositories of the coderace8 audit: on one of them Gate 3
 * reported 16,163 functions over complexity 5, while only 22 of them belonged to the
 * project — the rest were dependency sources the repository had committed. A 734x
 * overstatement, and every one of those numbers looked exact.
 *
 * The cause was not a missing filter. "Which files are project code" was answered in
 * five places, and they disagreed:
 *
 *     githooks/lib/jscpd-run.sh     JSCPD_BUILD_OUTPUT_PATTERNS   (the maintained one)
 *     src/gates/test-layers.ts      SKIPPED_DIRECTORIES
 *     src/gates/python-health.ts    SIGNAL_SKIP_DIRS
 *     src/gates/pbt-detect.ts       SKIPPED_DIRS
 *     src/gates/gate-3.ts           (nothing — every tracked file was graded)
 *
 * Gate 3's omission was the visible one, but three of the others had already drifted
 * from the shell list, so fixing only Gate 3 would have left four answers to a question
 * that needs one.
 *
 * ## The rule
 *
 * A path is a project file unless one of its path SEGMENTS is a dependency directory
 * or a build-output directory. Segment matching, not substring: `src/buildtools/` is
 * the project's own code and `src/distributed/` is not a `dist` tree.
 *
 * The segment list is the shell list, kept byte-identical and checked against it by
 * `issue-960-project-files.test.ts`. The shell file is the authority because it is the
 * one the commit path enforces; this module follows it rather than competing with it.
 */

/**
 * Directories that never hold hand-written project source.
 *
 * Exported only for the parity test against the shell definition — callers should use
 * {@link isProjectFile}, so that a future addition to the rule reaches them without an
 * edit.
 *
 * @returns the alternation body shared with `JSCPD_BUILD_OUTPUT_PATTERNS`
 */
export function buildOutputNames(): string {
  return 'node_modules|dist|build|target|coverage|out|\\.next|\\.nuxt|vendor|__pycache__|\\.pytest_cache|\\.mypy_cache|\\.ruff_cache|\\.tox|\\.turbo|\\.cache';
}

/**
 * The regular expression form, anchored on path segments.
 *
 * `(^|/)` before and `/` after is what makes this a segment test: `src/distributed/`
 * contains the substring `dist` and must NOT match, while `packages/app/node_modules/x`
 * must match at the nested segment.
 *
 * @returns the pattern as a string, in the same shape the shell file stores it
 */
export function buildOutputPatterns(): string {
  return `(^|/)(${buildOutputNames()})/`;
}

const BUILD_OUTPUT = new RegExp(buildOutputPatterns());

/**
 * The same names as a Set, for callers that walk a directory tree.
 *
 * Included because three gates skip directories during a walk (`readdirSync` + a name
 * test) rather than testing finished paths. Both forms come from one string above, so a
 * name added there reaches every consumer.
 *
 * @returns the build-output directory names
 */
export function buildOutputDirs(): ReadonlySet<string> {
  return BUILD_OUTPUT_DIRS;
}

const BUILD_OUTPUT_DIRS: ReadonlySet<string> = new Set(
  buildOutputNames().split('|').map((name) => name.replace(/\\/g, '')),
);

/**
 * Is this path part of the project's own source?
 *
 * Backslashes are normalised first: a Windows caller passes `src\node_modules\x.js`,
 * and an unnormalised path would sail past every `/`-anchored rule.
 *
 * @param filePath repository-relative path
 * @returns true when the path is not inside a dependency or build-output directory
 */
export function isProjectFile(filePath: string): boolean {
  const normalised = filePath.replace(/\\/g, '/');
  return !BUILD_OUTPUT.test(normalised);
}

/**
 * Split a file list into the project's files and everything excluded from them.
 *
 * The excluded half is returned rather than dropped: "18,874 files excluded" and
 * "there were 18,874 files" are the same number and opposite facts, and only one of
 * them tells the reader that the numbers they are looking at describe their code.
 *
 * @param files repository-relative paths, in scan order
 * @returns both halves, in the order they arrived
 */
export function partitionProjectFiles(files: string[]): { project: string[]; excluded: string[] } {
  const project: string[] = [];
  const excluded: string[] = [];
  for (const file of files) {
    if (isProjectFile(file)) project.push(file);
    else excluded.push(file);
  }
  return { project, excluded };
}
