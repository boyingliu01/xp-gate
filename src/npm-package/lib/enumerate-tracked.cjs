/**
 * Every tracked path in the repository — the CommonJS half of the pair with
 * `src/gates/enumerate-tracked.ts`, in `lib/` so the published package carries it
 * (`gate-runner.js` lives here and is shipped).
 *
 * ## Why two files rather than one
 *
 * The TypeScript gates are ESM and the CLI/scripts are CommonJS; neither can
 * import the other without a build step in the middle. That is the same
 * constraint `gate-status.sh` and `gate-scope.ts` live with, and the answer here
 * is the same as there: ONE implementation per module system, asserted equal by
 * `enumerate-tracked-parity.test.cjs`.
 *
 * ## Why this exists at all
 *
 * Six modules used to run `git ls-files` themselves. Five were missing
 * `maxBuffer`, and two carried exactly the option the other lacked. The results
 * were filed as #909, #926 and #937 — three issues, one cause: nobody owned the
 * question "how do we ask git for the tree".
 *
 * A test that enumerates the call sites (`issue-937-listing-buffer.test.cjs`)
 * catches the next omission. This module means there is less to omit: the
 * options, the NUL separator and the null-on-failure contract are decided once.
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');

/**
 * The buffer a listing is allowed to need.
 *
 * `execFileSync` defaults to 1 MiB, which a monorepo exceeds easily — the #937
 * fixture lists 1,430,000 bytes for 110,000 paths. The throw is `ENOBUFS`, and
 * every caller's catch used to turn it into "no files".
 */
const MEBIBYTE = 1024 * 1024;
const MAX_BUFFER_MIB = 64;
const MAX_BUFFER_BYTES = MAX_BUFFER_MIB * MEBIBYTE;

/** How long git gets before the listing is treated as unavailable. */
const TIMEOUT_MS = 30_000;

/**
 * Tracked paths, or null when the repository cannot be read.
 *
 * `null` rather than `[]`: an empty list means "this repository tracks nothing",
 * which is a fact, while an unreadable one is not. Callers that collapse the two
 * are how #937 reported a whole-tree scan over zero files.
 *
 * `-z` is not optional: only the NUL-separated form survives a filename with a
 * newline in it. The three independent `split('\n')` variants each turned such a
 * file into two entries, one of which does not exist.
 *
 * @param {string} cwd repository root (or any directory inside it)
 * @param {'relative'|'absolute'} [form] relative (default) or absolute paths
 * @param {readonly string[]} [pathspecs] optional git pathspecs
 * @returns {string[]|null}
 */
function enumerateTracked(cwd, form = 'relative', pathspecs = []) {
  let raw;
  try {
    raw = execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: MAX_BUFFER_BYTES,
      timeout: TIMEOUT_MS,
    });
  } catch {
    // An overflow, a timeout and "not a git repository" are all "I cannot tell
    // you what is tracked". The caller decides whether that is a skip or a
    // failure; this module does not guess on its behalf.
    return null;
  }
  const paths = raw.split('\0').filter(Boolean);
  if (form === 'absolute') return paths.map((rel) => path.resolve(cwd, rel));
  return paths;
}

module.exports = { enumerateTracked, MAX_BUFFER_BYTES, TIMEOUT_MS };
