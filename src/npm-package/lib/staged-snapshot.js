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
  try {
    const tree = execFileSync('git', ['-C', projectRoot, 'write-tree'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!tree) return null;
    const commit = execFileSync('git', ['-C', projectRoot, 'commit-tree', tree,
      '-m', 'xp-gate: staged snapshot for architecture check'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return commit || null;
  } catch {
    return null;
  }
}

module.exports = { stagedSnapshotRef };
