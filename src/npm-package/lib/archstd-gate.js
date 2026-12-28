'use strict';
/**
 * archstd gate handler — runs the architecture-standard check on a
 * configuration repository and maps its exit code to a gate verdict.
 *
 *   archstd-check exit 0 = PASS       -> gate pass (0)
 *   archstd-check exit 1 = FAIL       -> gate fail (1)
 *   archstd-check exit 2 = INCOMPLETE -> gate fail (1, fail-closed: a check that
 *                                        could not complete is not a pass)
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

/** Locate archstd-check CLI: repo-local first, then the arch-standard checkout. */
function resolveArchstdCli(targetPath) {
  const candidates = [
    path.join(targetPath, 'tool', 'bin', 'archstd-check.js'),
    path.join(path.dirname(targetPath), 'arch-standard', 'tool', 'bin', 'archstd-check.js'),
    '/home/bull/projects/arch-standard/tool/bin/archstd-check.js',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function run(targetPath) {
  const cli = resolveArchstdCli(targetPath || process.cwd());
  if (!cli) {
    console.log('⏭️  SKIPPED - archstd: archstd-check CLI not found (checked repo-local tool/ and arch-standard/tool/)');
    return 'NOT_RUN';
  }
  const result = spawnSync(process.execPath, [cli, targetPath || process.cwd(), '--quiet'], {
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status === 0) return 0;
  const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-5).join('\n');
  if (detail) console.log('archstd-check output:\n' + detail);
  return 1;
}

module.exports = { run };
