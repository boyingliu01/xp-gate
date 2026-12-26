'use strict';
/**
 * Tracked-path enumeration that still works inside Stryker's mutation sandbox.
 *
 * Stryker copies the working tree into `.stryker-tmp/sandbox-*` WITHOUT `.git`
 * and runs the whole vitest suite there as its dry run. Inside that copy
 * `git ls-files` resolves against the enclosing real repository (it walks up
 * out of the sandbox), so it lists files of the parent repo — a path like
 * `src/mutation/...` therefore yields NOTHING, and every test whose oracle is
 * "list the tracked tree" fails the dry run before a single mutant is
 * evaluated. See the #951/#937/#925/#920 sandbox failures.
 *
 * Fallback: when git yields no paths, walk the requested root. It is only a
 * fallback — a real repository always keeps git's answer (the authoritative
 * tracked set), and `git` errors still surface through the caller.
 */
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.stryker-tmp', 'coverage', 'dist']);

function walkRel(root, dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRel(root, full, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
}

/**
 * The tracked files of `root`, or a filesystem walk when git yields none
 * (Stryker sandbox). `gitRun` is injected (returns the newline-separated
 * listing; may throw) so callers keep their own git error policy.
 *
 * @param {string} root directory to enumerate (paths returned are root-relative)
 * @param {() => string} gitRun runs the git listing for `root`
 * @returns {string[]}
 */
function filesFromGitOrWalk(root, gitRun) {
  let files = [];
  try {
    files = gitRun().split('\n').filter(Boolean);
  } catch {
    files = [];
  }
  if (files.length > 0) return files;
  const out = [];
  walkRel(root, root, out);
  return out;
}

/**
 * `git ls-files` for one pathspec-prefixed tree, falling back to a walk of
 * `root/<prefix>` when the git listing is empty (Stryker sandbox).
 *
 * @param {string} root repository root
 * @param {string} prefix repo-relative prefix (e.g. `src/mutation`)
 * @param {() => string} gitRun git listing call
 * @returns {string[]} repo-relative paths under `prefix` (root-relative, no trailing slash)
 */
function filesUnderPrefix(root, prefix, gitRun) {
  const listed = filesFromGitOrWalk(root, gitRun).filter((f) => f === prefix || f.startsWith(`${prefix}/`));
  if (listed.length > 0) return listed;
  const dir = path.join(root, prefix);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  walkRel(dir, dir, out);
  return out.map((rel) => path.posix.join(prefix, rel));
}

module.exports = { filesFromGitOrWalk, filesUnderPrefix };
