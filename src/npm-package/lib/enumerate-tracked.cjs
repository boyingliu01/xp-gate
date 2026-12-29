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

/** True when `cwd` is a Stryker mutation sandbox copy (no `.git` of its own). */
const SANDBOX_PATH = /[\\/]\.stryker-tmp[\\/]sandbox-/;

/**
 * Whether the directory is still `cwd` inside a real git work tree, i.e. git
 * DOES answer for it -- then an empty listing is a fact, not a sandbox.
 */
function isInsideParentRepo(cwd) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: TIMEOUT_MS,
    }).trim();
    return path.resolve(top) === path.resolve(cwd);
  } catch {
    return false;
  }
}

/** Walk the sandbox copy (git unavailable / listing belongs to the parent). */
function sandboxWalk(cwd, pathspecs) {
  if (!SANDBOX_PATH.test(path.resolve(cwd))) return null;
  const fs = require('node:fs');
  const SKIP = new Set(['.git', 'node_modules', '.stryker-tmp', 'coverage', 'dist']);
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(path.relative(cwd, full).split(path.sep).join('/'));
    }
  };
  walk(cwd);
  if (pathspecs.length === 0) return out;
  // Pathspecs are simple git pathspecs (`*.ts`, `src/x`) -- match by prefix/glob.
  return out.filter((rel) => pathspecs.some((spec) => {
    if (spec.includes('*')) {
      const re = new RegExp('^' + spec.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return re.test(rel);
    }
    return rel === spec || rel.startsWith(spec.replace(/\/+$/, '') + '/');
  }));
}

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
    const fallback = sandboxWalk(cwd, pathspecs);
    if (fallback !== null) return form === 'absolute' ? fallback.map((rel) => path.resolve(cwd, rel)) : fallback;
    return null;
  }
  let paths = raw.split('\0').filter(Boolean);
  // Stryker's mutation sandbox (`.stryker-tmp/sandbox-*`) copies the tree
  // WITHOUT `.git`, so git walks up and answers the parent repository. Its
  // tracked paths (e.g. `src/mutation/...`) do not exist in this copy and
  // querying a prefix yields nothing. A sandbox with no shared path is not
  // "an empty tree": walk the copy so test oracles and preflight stay
  // substantive while the dry run runs.
  if (paths.length === 0 && SANDBOX_PATH.test(path.resolve(cwd)) && !isInsideParentRepo(cwd)) {
    const fallback = sandboxWalk(cwd, pathspecs);
    if (fallback !== null) paths = fallback;
  }
  if (form === 'absolute') return paths.map((rel) => path.resolve(cwd, rel));
  return paths;
}

module.exports = { enumerateTracked, MAX_BUFFER_BYTES, TIMEOUT_MS };
