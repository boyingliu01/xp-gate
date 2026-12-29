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

/**
 * Write a gate's captured child stdout without contaminating a JSON document.
 * In JSON mode the text goes to stderr (kept visible, never mixed into stdout).
 * @param {string|undefined} text
 */
function gateReplayStdout(text) {
  if (!text) return;
  if (process.env.XP_GATE_JSON_OUT === '1') process.stderr.write(text);
  else process.stdout.write(text);
}

module.exports = { gateSpawnStdio, gateReplayStdout };
