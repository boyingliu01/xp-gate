'use strict';

/**
 * Stdio configuration for gate child processes.
 *
 * In machine-readable mode (`xp-gate check --all --json`) a gate's own stdout
 * must not contaminate the JSON document on our stdout, so child stdout is
 * dropped while stderr stays visible. Every other mode inherits stdio as before.
 *
 * @returns {'inherit'|string[]}
 */
function gateSpawnStdio() {
  return process.env.XP_GATE_JSON_OUT === '1'
    ? ['inherit', 'ignore', 'inherit']
    : 'inherit';
}

module.exports = { gateSpawnStdio };
