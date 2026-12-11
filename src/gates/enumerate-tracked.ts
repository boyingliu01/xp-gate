/**
 * Every tracked path in the repository, in one place.
 *
 * ## Why this module exists
 *
 * Six modules ran `git ls-files` themselves. They had drifted: five were missing
 * `maxBuffer`, and two — `gate-scope.ts` and `gate-runner.js` — each carried
 * exactly the option the other lacked. The consequences were filed as #909, #926
 * and #937, and each was fixed in its own file, which is the pattern that keeps
 * producing them.
 *
 * A guard that enumerates the call sites (`issue-937-listing-buffer.test.cjs`)
 * catches the next omission, but it is still a check that something did NOT
 * happen. This module is the other half: there is one place that knows how to ask
 * git for the tree, so a seventh caller has nothing to re-derive.
 *
 * ## Why it delegates to the CommonJS file
 *
 * `lib/enumerate-tracked.cjs` is the implementation; this is a typed face over it.
 * The gates are ESM and the CLI/scripts are CommonJS, and a package that ships
 * both cannot import across that line without a build step. Writing the logic
 * twice is precisely the defect this change removes, so the second copy here is
 * only the signature — `enumerate-tracked-parity.test.cjs` asserts the two agree.
 *
 * ## Why `-z`
 *
 * Only the NUL-separated form survives a filename containing a newline. Every
 * `split('\n')` variant silently turned such a file into two entries, one of which
 * does not exist. That was nobody's deliberate choice; it is what three
 * independent implementations each arrived at.
 */

import { createRequire } from 'node:module';

/** Load a CommonJS module from ESM without a build step. */
const requireCjs = createRequire(import.meta.url);

/**
 * The CommonJS implementation.
 *
 * Two relative spellings, because this file exists at two depths: the source tree
 * has it at `src/gates/` beside `src/npm-package/lib/`, while the published
 * mirror has it at `gates/` beside `lib/`. Hard-coding either one broke the other
 * -- measured as `Cannot find module '../npm-package/lib/enumerate-tracked.cjs'`
 * from inside the package mirror. Trying both is cheaper than a build step and
 * cannot silently resolve to the wrong file: each candidate is an exact path.
 */
interface EnumerateModule {
  enumerateTracked: (cwd: string, form?: PathForm, pathspecs?: readonly string[]) => string[] | null;
}

function loadImpl(): EnumerateModule {
  for (const candidate of ['../npm-package/lib/enumerate-tracked.cjs', '../lib/enumerate-tracked.cjs']) {
    try {
      return requireCjs(candidate);
    } catch {
      // Try the next spelling; the loop's last failure is reported below.
    }
  }
  throw new Error(
    'enumerate-tracked.cjs not found from ' + __dirname
      + ' (looked beside gates/ as ../npm-package/lib/ and ../lib/)',
  );
}

/** The CommonJS implementation, typed at this boundary. */
const impl: EnumerateModule = loadImpl();

/**
 * How to post-process the paths.
 *
 *  - `relative` — repo-relative, POSIX separators, as `git ls-files` prints them.
 *  - `absolute` — resolved against the repository root.
 */
export type PathForm = 'relative' | 'absolute';

/**
 * Tracked paths, or null when the repository cannot be read.
 *
 * `null` rather than `[]`: an empty list means "this repository tracks nothing",
 * which is a fact, while an unreadable one is not. Callers that collapse the two
 * are how #937 reported a whole-tree scan over zero files.
 *
 * @param cwd repository root (or any directory inside it)
 * @param form relative (default) or absolute paths
 * @param pathspecs optional git pathspecs to narrow the listing
 * @returns the paths, or null when git could not be consulted
 */
export function enumerateTracked(
  cwd: string,
  form: PathForm = 'relative',
  pathspecs: readonly string[] = [],
): string[] | null {
  return impl.enumerateTracked(cwd, form, pathspecs);
}
