'use strict';
/**
 * File enumeration for the AC-reference guard corpus oracle (#983 R4).
 *
 * The oracle normally asks git for the tracked-file list. Under Stryker's
 * mutation sandbox the test runs from a copy with no `.git`, so `git ls-files`
 * returns empty --- and the oracle's "expected > 100" assertion fails with a
 * number that describes the sandbox, not the repository. Fall back to walking
 * the filesystem so the oracle stays substantive in both contexts.
 */
const fs = require('fs');
const path = require('path');

const SKIP = new Set(['node_modules', '.git', '.sprint-history', '.sprint-state', 'coverage', 'dist', 'lib']);
const EXTS = new Set(['.ts', '.js', '.cjs', '.mjs', '.bats']);

function handleWalkEntry(entry, dir, root, out) {
  if (SKIP.has(entry.name)) return;
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) {
    walk(full, root, out);
  } else if (EXTS.has(path.extname(entry.name))) {
    out.push(path.relative(root, full).split(path.sep).join('/'));
  }
}

function walk(dir, root, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable directory — the oracle falls back to what it can see
  }
  for (const entry of entries) {
    handleWalkEntry(entry, dir, root, out);
  }
}

/**
 * Return the tracked-file list from git, or a filesystem walk when git yields
 * nothing (mutation sandbox). `gitRun` is injectable for testing.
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
  walk(root, root, out);
  return out;
}

module.exports = { filesFromGitOrWalk };
