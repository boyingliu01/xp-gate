'use strict';

/**
 * Policy mode for one check execution.
 *
 * `raw` (`XP_GATE_POLICY_MODE=off`) is used by `xp-gate check --all`: checks
 * disable baseline suppression and gate classification so the inventory is
 * complete. `gated` (default, `on`) is used by pre-commit/pre-push scenarios
 * where check results feed the gate policy.
 *
 * The mode is passed explicitly through the orchestrator so shell and TS checks
 * read the same environment variable and cannot guess their mode.
 *
 * @test REQ-REF-01
 * @intent Raw full inventory and gated scenarios must be distinguishable at the
 *         check boundary; default is gated for direct CLI calls.
 */
const ENV_NAME = 'XP_GATE_POLICY_MODE';

function getPolicyMode(env = process.env) {
  const value = String(env[ENV_NAME] || '').trim().toLowerCase();
  return value === 'off' ? 'off' : 'on';
}

function isPolicyOff(env = process.env) {
  return getPolicyMode(env) === 'off';
}

async function withPolicyMode(mode, fn, env = process.env) {
  const previous = env[ENV_NAME];
  env[ENV_NAME] = mode === 'off' ? 'off' : 'on';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete env[ENV_NAME];
    else env[ENV_NAME] = previous;
  }
}

module.exports = { ENV_NAME, getPolicyMode, isPolicyOff, withPolicyMode };
