'use strict';

/**
 * Create a commit object carrying the staged content (design §4.4 incremental
 * architecture scope). `archlint diff <baseline> <ref>` then measures exactly
 * what is about to be committed, never unstaged working-tree noise.
 *
 * @test REQ-ARCH-STAGED-SNAPSHOT
 * @intent Incremental architecture check scopes archlint diff to staged content,
 *         matching legacy Gate 6 (#822 snapshot convention).
 * @returns {string|null} commit sha, or null when git cannot create the snapshot
 */
function stagedSnapshotRef(projectRoot) {
  const { execFileSync } = require('node:child_process');
  // A non-git directory legitimately has no staged content; a git plumbing
  // failure (missing author/committer, corrupt index) is NOT the same thing and
  // must surface rather than masquerade as "nothing to check".
  let isGit = true;
  try {
    execFileSync('git', ['-C', projectRoot, 'rev-parse', '--git-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    isGit = false;
  }
  if (!isGit) return null;
  const tree = execFileSync('git', ['-C', projectRoot, 'write-tree'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!tree) throw new Error('git write-tree returned no tree id');
  const commit = execFileSync('git', ['-C', projectRoot, 'commit-tree', tree,
    '-m', 'xp-gate: staged snapshot for architecture check'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`git commit-tree returned invalid id: ${commit}`);
  return commit;
}

module.exports = { stagedSnapshotRef };
