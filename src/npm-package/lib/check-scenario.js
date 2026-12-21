'use strict';

/**
 * Scenario runner: config -> plan -> execution -> gate policy.
 *
 * This is the single service layer the CLI and hooks will call:
 *   - `all` (xp-gate check --all): every catalogue check x full, no gate policy,
 *     exitCode 0, complete results. No config is required for its plan.
 *   - `pre-commit` / `pre-push`: load (or use provided) configuration, build the
 *     scenario plan, load Boy Scout baseline snapshots from the repo BEFORE
 *     running any check (a missing baseline is a policy error, not a pass),
 *     execute, then evaluate gate policy.
 *
 * A runner is injected: it executes one check in one mode and returns a result
 * object matching the check result contract. The adapter that maps existing
 * implementations onto this contract is a separate layer.
 *
 * @test REQ-CHECK-SCENARIO
 * @intent The service must not let a check write gate verdicts, must load the
 *         baseline before executing (fail fast, no partial run), and must not
 *         require a scenario config for `--all` while requiring one for hooks.
 */

const path = require('node:path');

const { DEFAULT_CHECK_CATALOG, getCheckModes } = require('./check-catalog.js');
const {
  CheckPlanError,
  buildCheckPlan,
  executeCheckPlan,
} = require('./check-orchestrator.js');
const {
  GatePolicyError,
  evaluateGatePolicy,
  loadBaselineFile,
} = require('./gate-policy.js');
const { loadCheckConfig } = require('./check-config.js');

function fail(message) {
  throw new CheckPlanError(message);
}

/**
 * @param {object} options
 * @param {'all'|'pre-commit'|'pre-push'} options.scenario
 * @param {Function} options.runner
 * @param {object} [options.catalog]
 * @param {object} [options.config] - already-loaded config; omitted -> load from repo/global/defaults
 * @param {string} [options.repoRoot]
 * @param {string} [options.homeDir]
 * @param {string} [options.globalConfigPath]
 * @param {string} [options.repoConfigPath]
 * @param {object} [options.defaults]
 * @param {Iterable<string>|string[]} [options.changedFiles]
 * @param {object} [options.baselines] - gate -> loadBaselineFile() snapshot override
 * @param {string} [options.runDir]
 * @param {boolean} [options.keepRunDir]
 * @param {Function} [options.now]
 * @returns {Promise<object>} execution + policy result
 */
/** Resolve per-gate Boy Scout baselines and validate changedFiles presence. */
function collectBoyScoutBaselines(plan, config, scenario, options, repoRoot) {
  const baselines = { ...(options.baselines || {}) };
  if (scenario === 'all' || config === undefined) return baselines;
  const gateNames = [...new Set(plan.nodes.map((node) => node.gate).filter(Boolean))];
  for (const gateName of gateNames) {
    const gate = config.gates && config.gates[gateName];
    const policy = gate && gate.policy;
    if (!policy || !policy.boyScout) continue;
    if (!(gateName in baselines)) {
      if (typeof policy.baseline !== 'string' || !policy.baseline.trim()) {
        throw new GatePolicyError(`gate "${gateName}" has boyScout but no baseline path`);
      }
      const baselinePath = path.isAbsolute(policy.baseline)
        ? policy.baseline : path.resolve(repoRoot, policy.baseline);
      baselines[gateName] = loadBaselineFile(baselinePath);
    }
    if (options.changedFiles === undefined) {
      throw new GatePolicyError(`gate "${gateName}" has boyScout but no changedFiles`);
    }
  }
  return baselines;
}

async function runCheckScenario(options = {}) {
  const { scenario, catalog = DEFAULT_CHECK_CATALOG, runner, repoRoot = process.cwd() } = options;
  if (typeof runner !== 'function') fail('runCheckScenario needs a runner function');

  let config = options.config;
  if (config === undefined && scenario !== 'all') {
    config = loadCheckConfig({
      repoRoot,
      homeDir: options.homeDir,
      globalConfigPath: options.globalConfigPath,
      repoConfigPath: options.repoConfigPath,
      defaults: options.defaults,
      knownChecks: getCheckModes(catalog),
    });
  }

  const plan = buildCheckPlan({ scenario, config, catalog });

  const baselines = collectBoyScoutBaselines(plan, config, scenario, options, repoRoot);

  const execution = await executeCheckPlan(plan, runner, {
    runDir: options.runDir,
    keepRunDir: options.keepRunDir,
    now: options.now,
  });
  const policy = evaluateGatePolicy({
    scenario,
    plan,
    results: execution.results,
    config: scenario === 'all' ? undefined : config,
    changedFiles: options.changedFiles,
    baselines,
  });

  return {
    ...execution,
    policy,
    exitCode: policy.exitCode,
    gating: policy.gating,
    gates: policy.gates,
    failures: policy.failures,
  };
}

module.exports = { runCheckScenario };
