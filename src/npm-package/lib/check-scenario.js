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

/** Split a comma-separated XP_GATE_ONLY_GATE value into trimmed tokens. */
function parseOnlyGateSelector(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const tokens = value.map((v) => String(v).trim()).filter(Boolean);
    return tokens.length > 0 ? tokens : null;
  }
  const tokens = String(value).split(',').map((v) => v.trim()).filter(Boolean);
  return tokens.length > 0 ? tokens : null;
}

/** Normalize a plan gate name for selector comparison (G-* ids are case-insensitive). */
function normalizeGateToken(token) {
  return String(token).trim().toLowerCase();
}

/** Legacy row number for one compiled scenario gate id (G-* or a row number/alias). */
function legacyRowForScenarioGate(gateId) {
  const raw = String(gateId || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9]+$/.test(raw) && raw.toUpperCase() === raw) return raw; // already MW/S/MP/6...
  try {
    const { resolveAlias } = require('./gate-runner.js');
    const resolved = resolveAlias(raw);
    if (resolved) return String(resolved);
  } catch {
    // Alias map unavailable (partial install): fall back to the raw token.
  }
  return raw;
}

/**
 * Does a scenario node's compiled gate binding (G-ARCH, G-CCN, ...) match one
 * of the selected legacy tokens (6, MW, ...)? The scenario config is compiled
 * from manifest G-* ids while XP_GATE_ONLY_GATE historically accepts legacy
 * ids; both spellings resolve to the same manifest row.
 */
function gateBindingMatches(nodeGate, wanted) {
  const candidates = new Set([normalizeGateToken(nodeGate)]);
  const row = legacyRowForScenarioGate(nodeGate);
  if (row) candidates.add(normalizeGateToken(row));
  for (const token of wanted) if (candidates.has(token)) return true;
  return false;
}

/**
 * Narrow a built scenario plan to the gates named by XP_GATE_ONLY_GATE.
 *
 * A selected gate keeps its own nodes plus every node they depend on (the
 * orchestrator already expanded `consumes`), so a selected consumer never runs
 * without its prerequisites. When the selector names no gate in this plan the
 * unchanged plan is returned — the caller reports the unknown selection rather
 * than silently running nothing.
 *
 * @param {{scenario: string, nodes: Array<object>}} plan
 * @param {string|string[]|null} selector
 * @returns {{scenario: string, nodes: Array<object>}}
 */
function selectScenarioPlan(plan, selector) {
  const tokens = parseOnlyGateSelector(selector);
  if (!tokens || !plan || !Array.isArray(plan.nodes)) return plan;
  const wanted = new Set(tokens.map(normalizeGateToken));
  const selected = new Set();
  for (const node of plan.nodes) {
    if (node.gate && gateBindingMatches(node.gate, wanted)) selected.add(node.key);
  }
  // A selector that names a CHECK (eslint/tsc both map to gate 1) matches the
  // node whose check id is named. Keep the same noise: gate ids are matched
  // against node.gate, check ids against node.check.
  for (const node of plan.nodes) {
    if (wanted.has(normalizeGateToken(node.check))) selected.add(node.key);
  }
  if (selected.size === 0) return plan;
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of plan.nodes) {
      if (!selected.has(node.key)) continue;
      for (const dep of node.dependsOn || []) {
        if (!selected.has(dep)) {
          selected.add(dep);
          changed = true;
        }
      }
    }
  }
  return { ...plan, nodes: plan.nodes.filter((node) => selected.has(node.key)) };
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
  const effectivePlan = selectScenarioPlan(plan, options.onlyGate);
  // A selector that matches nothing is a caller error, not a licence to run
  // the whole scenario: report it fail-closed rather than silently ignoring it.
  if (options.onlyGate !== undefined && options.onlyGate !== null && options.onlyGate.length > 0
    && Array.isArray(options.onlyGate) && effectivePlan.nodes.length === plan.nodes.length
    && effectivePlan === plan && scenario !== 'all') {
    const tokens = parseOnlyGateSelector(options.onlyGate) || [];
    if (tokens.length > 0) fail(`XP_GATE_ONLY_GATE selected no gate in scenario "${scenario}": ${tokens.join(',')}`);
  }

  const baselines = collectBoyScoutBaselines(effectivePlan, config, scenario, options, repoRoot);

  const execution = await executeCheckPlan(effectivePlan, runner, {
    runDir: options.runDir,
    keepRunDir: options.keepRunDir,
    now: options.now,
  });
  const policy = evaluateGatePolicy({
    scenario,
    plan: effectivePlan,
    results: execution.results,
    config: scenario === 'all' ? undefined : config,
    changedFiles: options.changedFiles,
    baselines,
  });

  return {
    ...execution,
    selected: effectivePlan.nodes.length !== plan.nodes.length,
    policy,
    exitCode: policy.exitCode,
    gating: policy.gating,
    gates: policy.gates,
    failures: policy.failures,
  };
}

module.exports = { runCheckScenario, selectScenarioPlan, parseOnlyGateSelector };
