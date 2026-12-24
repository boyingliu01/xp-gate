'use strict';

/**
 * Create a commit object carrying the staged content (design §4.4 incremental
 * architecture scope). `archlint diff <baseline> <ref>` then measures exactly
 * what is about to be committed, never unstaged working-tree noise.
 *
 * @test REQ-ARCH-STAGED-SNAPSHOT
 * @intent Incremental architecture check scopes archlint diff to staged content,
 *         matching legacy Gate 6 (#822 snapshot convention).
 * @returns {string|null} commit sha, or null when projectRoot is not a git repo
 */
/** Whether a `.git` entry exists on the ancestor chain (corrupt or not). */
function hasGitEntry(projectRoot) {
  const fs = require('node:fs');
  const path = require('node:path');
  let dir = path.resolve(projectRoot);
  while (true) {
    try {
      fs.lstatSync(path.join(dir, '.git'));
      return true;
    } catch (error) {
      // Absence is fine; permission/I/O failures are operational and must surface.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        // No entry at this level; continue to parent.
      } else {
        throw error;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function stagedSnapshotRef(projectRoot) {
  const { execFileSync } = require('node:child_process');
  // LC_ALL=C makes git's own diagnostics deterministic in error messages.
  const env = { ...process.env, LC_ALL: 'C' };
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env };
  // A directory with no `.git` anywhere on its ancestor chain legitimately has
  // no staged content. If a `.git` entry DOES exist and git rejects it (corrupt,
  // unreadable, broken gitdir link), fail loudly instead of skipping the check.
  // This classifies by filesystem state, not by locale-dependent git prose.
  // Explicit git discovery env vars declare a repo even without an ancestor
  // .git directory; git's own success is authoritative in that case.
  const envDeclaresRepo = Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
  const hasGit = envDeclaresRepo || hasGitEntry(projectRoot);
  try {
    execFileSync('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], opts);
  } catch (error) {
    if (!hasGit) return null;
    const stderr = String(error.stderr || error.message || '').trim();
    throw new Error(`git rev-parse failed for ${projectRoot} (present .git rejected): ${stderr}`);
  }

  let tree;
  try {
    tree = execFileSync('git', ['-C', projectRoot, 'write-tree'], opts).trim();
  } catch (error) {
    throw new Error(`git write-tree failed for ${projectRoot}: ${String(error.stderr || error.message).trim()}`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`git write-tree returned invalid tree id: ${tree}`);

  // Explicit identity: CI/containers often lack user.name/user.email, which
  // would otherwise make commit-tree fail or vary by ambient environment.
  Object.assign(env, {
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'xp-gate',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'xp-gate@localhost',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'xp-gate',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'xp-gate@localhost',
  });
  let commit;
  try {
    commit = execFileSync('git', ['-C', projectRoot, 'commit-tree', tree,
      '-m', 'xp-gate: staged snapshot for architecture check'], { ...opts, env }).trim();
  } catch (error) {
    throw new Error(`git commit-tree failed for ${projectRoot}: ${String(error.stderr || error.message).trim()}`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`git commit-tree returned invalid id: ${commit}`);
  return commit;
}

module.exports = { stagedSnapshotRef };
