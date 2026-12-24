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
function stagedSnapshotRef(projectRoot) {
  const { execFileSync } = require('node:child_process');
  // LC_ALL=C makes git's diagnostic deterministic regardless of the user's
  // locale, so the non-repository classification is locale-independent.
  const env = { ...process.env, LC_ALL: 'C' };
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env };
  // Only "not a git repository" legitimately yields null; any operational git
  // failure (corrupt .git, missing binary, permission error) must surface with
  // git's own stderr instead of masquerading as "nothing to check".
  let isGit = true;
  try {
    execFileSync('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], opts);
  } catch (error) {
    const stderr = String(error.stderr || error.message || '');
    if (error.status === 128 && /not a git repository/i.test(stderr)) isGit = false;
    else throw new Error(`git rev-parse failed for ${projectRoot}: ${stderr.trim()}`);
  }
  if (!isGit) return null;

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
