'use strict';

const { spawnSync } = require('node:child_process');

/**
 * Run one external tool for a mirror-validation test.
 *
 * spawnSync reports spawn failures through `result.error` instead of throwing,
 * so both the spawn-failure path and any unexpected throw funnel through the
 * same contextual error here.
 */
function runMirrorTool(program, args, { cwd, env, label }) {
  try {
    const result = spawnSync(program, args, { cwd, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  } catch (err) {
    throw new Error(`cannot run ${label}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

module.exports = { runMirrorTool };
