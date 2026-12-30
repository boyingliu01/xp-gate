'use strict';

/**
 * Gate policy evaluation: the layer that turns check results into verdicts.
 *
 * Checks only report results (clean/findings/tool_missing/error/not_applicable
 * plus findings and optional metrics). Gate policies decide what those results
 * mean for a scenario: blocking vs warning vs report, Boy Scout warning
 * baselines, and numeric thresholds over a check's metrics.
 *
 * `all` (check --all) never applies gate policy: gating is false and exitCode 0.
 *
 * @test REQ-CHECK-GATE-POLICY
 * @intent A verdict layer must never mistake "not checked" for "clean" or let
 *         one check's warnings be measured against another check's baseline.
 *         Baseline comparison runs per check on the new schema (changed files
 *         only), legacy flat baselines are explicitly gate-aggregate, and a
 *         missing baseline/metric is a policy error rather than a pass.
 */

const fs = require('node:fs');

class GatePolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GatePolicyError';
  }
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function fail(message) {
  throw new GatePolicyError(message);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Load and normalize a baseline file.
 *
 * New schema: `{ "version": 1, "checks": { "<check>": { "<file>": <warnings> } } }`
 * -> per-check comparison (deterministic across scenarios).
 * Legacy flat schema: `{ "<file>": <warnings> | { "totalWarnings": <warnings> } }`
 * -> gate-aggregate comparison (sum of warnings across the gate's checks);
 * this is the shape existing lint-baseline.json files have.
 *
 * A missing/unreadable/invalid baseline is a GatePolicyError, never an implicit
 * empty baseline.
 *
 * @param {string} file
 * @returns {{kind: 'per-check'|'legacy', checks?: object, files?: object}}
 */
/** Validate and normalize a per-check `checks` object. */
function validatePerCheckChecks(checksObj, file) {
  if (!isPlainObject(checksObj)) fail(`baseline ${file}: checks must be an object`);
  const checks = {};
  for (const [checkId, counts] of Object.entries(checksObj)) {
    if (!isPlainObject(counts)) fail(`baseline ${file}: checks.${checkId} must be an object`);
    checks[checkId] = {};
    for (const [sourcePath, count] of Object.entries(counts)) {
      if (!isNonNegativeInteger(count)) {
        fail(`baseline ${file}: checks.${checkId}.${sourcePath} must be a non-negative integer`);
      }
      checks[checkId][sourcePath] = count;
    }
  }
  return checks;
}

function loadBaselineFile(file) {
  if (typeof file !== 'string' || !file.trim()) fail('baseline path must be a non-empty string');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fail(
        `cannot read baseline file ${file}: ${error.message}. `
        + 'Boy Scout policy needs a baseline snapshot; create one with `xp-gate baseline create` '
        + 'or point the gate policy at an existing baseline.',
      );
    }
    fail(`cannot read baseline file ${file}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON in baseline ${file}: ${error.message}`);
  }
  if (!isPlainObject(parsed)) fail(`baseline ${file} must contain a JSON object`);

  if ('version' in parsed) {
    if (parsed.version !== 1) fail(`baseline ${file}: version must be 1`);
    return { kind: 'per-check', checks: validatePerCheckChecks(parsed.checks, file) };
  }

  const files = {};
  for (const [sourcePath, value] of Object.entries(parsed)) {
    const count = typeof value === 'number'
      ? value
      : (isPlainObject(value) && typeof value.totalWarnings === 'number' ? value.totalWarnings : undefined);
    if (!isNonNegativeInteger(count)) {
      fail(`baseline ${file}: file entry ${sourcePath} must be a non-negative number or { totalWarnings }`);
    }
    files[sourcePath] = count;
  }
  return { kind: 'legacy', files };
}

function warningCountsByFile(result) {
  const counts = {};
  for (const finding of result.findings || []) {
    if (finding.severity !== 'warning') continue;
    counts[finding.file] = (counts[finding.file] || 0) + 1;
  }
  return counts;
}

function evaluateThreshold(threshold, result, checkId) {
  if (!isPlainObject(threshold)) fail(`threshold for "${checkId}" must be an object`);
  const allowed = ['min', 'max', 'metric'];
  for (const key of Object.keys(threshold)) {
    if (!allowed.includes(key)) fail(`threshold for "${checkId}": unknown field "${key}"`);
  }
  if (threshold.min === undefined && threshold.max === undefined) {
    fail(`threshold for "${checkId}" needs min and/or max`);
  }
  for (const key of ['min', 'max']) {
    if (key in threshold && (typeof threshold[key] !== 'number' || !Number.isFinite(threshold[key]))) {
      fail(`threshold for "${checkId}": ${key} must be a finite number`);
    }
  }
  const metricName = threshold.metric === undefined ? 'value' : threshold.metric;
  if (typeof metricName !== 'string' || !metricName) fail(`threshold for "${checkId}": metric must be a non-empty string`);

  const value = result.metrics ? result.metrics[metricName] : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { code: 'threshold_metric_missing', detail: `check "${checkId}" result has no numeric metrics.${metricName}` };
  }
  if (threshold.min !== undefined && value < threshold.min) {
    return { code: 'threshold_below_min', detail: `check "${checkId}" metrics.${metricName}=${value} < min ${threshold.min}` };
  }
  if (threshold.max !== undefined && value > threshold.max) {
    return { code: 'threshold_above_max', detail: `check "${checkId}" metrics.${metricName}=${value} > max ${threshold.max}` };
  }
  return null;
}

/**
 * Evaluate gate policy for a scenario plan and its check results.
 *
 * @param {object} input
 * @param {'all'|'pre-commit'|'pre-push'} input.scenario
 * @param {{nodes: Array<object>}} input.plan
 * @param {object} input.results - keyed by node.key
 * @param {object} [input.config]
 * @param {Iterable<string>|string[]} [input.changedFiles] - required for Boy Scout
 * @param {object} [input.baselines] - gate name -> loadBaselineFile() result
 * @returns {{scenario: string, gating: boolean, exitCode: number, gates: object, failures: Array<object>}}
 */
/** Push a failure for each changed file whose warning count rose above baseline. */
function collectBoyScoutFailures(result, gateName, baselines, changedSet, gateFailures) {
  const counts = warningCountsByFile(result);
  const baselineCounts = (baselines[gateName].checks[result.check] || {});
  for (const [sourcePath, count] of Object.entries(counts)) {
    if (!changedSet.has(sourcePath)) continue;
    const baselineCount = baselineCounts[sourcePath] || 0;
    if (count > baselineCount) {
      gateFailures.push({
        code: 'boyscout_warning_increase',
        check: result.check,
        file: sourcePath,
        warnings: count,
        baseline: baselineCount,
        detail: `check "${result.check}" warnings on ${sourcePath} rose to ${count} (baseline ${baselineCount})`,
      });
    }
  }
}

/** Evaluate each node of one gate; return whether all nodes were not-applicable. */
function evaluateGateNodes(input) {
  const { nodes, results, policy, gateName, baselines, changedSet, legacyBaseline, gateFailures } = input
  let allNotApplicable = nodes.length > 0;
  for (const node of nodes) {
    const result = results[node.key];
    if (result.status !== 'not_applicable') allNotApplicable = false;
    if (result.status === 'error' || result.status === 'tool_missing') {
      gateFailures.push({ code: result.status, check: result.check, detail: result.detail });
      continue;
    }
    if (result.status === 'not_applicable') continue;
    if (result.errors > 0) gateFailures.push({ code: 'errors', check: result.check, detail: `check "${result.check}" reported ${result.errors} error(s)` });
    if (policy.boyScout && !legacyBaseline && result.status !== 'error' && result.status !== 'tool_missing') {
      collectBoyScoutFailures(result, gateName, baselines, changedSet, gateFailures);
    }
    for (const [thresholdCheck, threshold] of Object.entries(policy.thresholds || {})) {
      if (thresholdCheck !== result.check) continue;
      const outcome = evaluateThreshold(threshold, result, result.check);
      if (outcome) gateFailures.push({ code: outcome.code, check: result.check, detail: outcome.detail });
    }
  }
  return allNotApplicable;
}

/** Compare a gate-aggregate legacy baseline against summed warnings on changed files. */
function collectLegacyBaselineFailures(nodes, results, changedSet, legacyBaseline, gateFailures) {
  const aggregate = {};
  for (const node of nodes) {
    const result = results[node.key];
    if (['error', 'tool_missing', 'not_applicable'].includes(result.status)) continue;
    for (const [sourcePath, count] of Object.entries(warningCountsByFile(result))) {
      aggregate[sourcePath] = (aggregate[sourcePath] || 0) + count;
    }
  }
  for (const [sourcePath, count] of Object.entries(aggregate)) {
    if (!changedSet.has(sourcePath)) continue;
    const baselineCount = legacyBaseline[sourcePath] || 0;
    if (count > baselineCount) {
      gateFailures.push({
        code: 'boyscout_warning_increase', check: 'gate-aggregate', file: sourcePath,
        warnings: count, baseline: baselineCount,
        detail: `gate warnings on ${sourcePath} rose to ${count} (baseline ${baselineCount})`,
      });
    }
  }
}

/** Validate policy input; return the changedFiles Set (or null). */
function validatePolicyInput(scenario, config, changedFiles) {
  if (scenario !== 'pre-commit' && scenario !== 'pre-push') fail(`unknown scenario "${scenario}"`);
  if (!isPlainObject(config)) fail('gate policy requires config');
  if (changedFiles !== undefined && typeof changedFiles === 'string') fail('changedFiles must be a collection of paths, not a string');
  if (changedFiles === undefined) {
    const hasBoyScout = Object.values(config.gates || {}).some((gate) => gate && gate.policy && gate.policy.boyScout);
    if (hasBoyScout) fail('Boy Scout policy requires changedFiles');
  }
  return changedFiles === undefined ? null : new Set(changedFiles);
}

/** Evaluate one gate's policy; return status + policy + failures. */
function evaluateOneGate(gateName, config, plan, results, baselines, changedSet) {
  const gateConfig = config.gates && config.gates[gateName];
  if (!gateConfig || !gateConfig.policy) fail(`unknown gate "${gateName}"`);
  const policy = gateConfig.policy;
  if (!['block', 'warn', 'report'].includes(policy.blocking)) fail(`gate "${gateName}" policy.blocking must be block|warn|report`);
  const nodes = plan.nodes.filter((node) => node.gate === gateName);
  const gateFailures = [];
  let allNotApplicable = nodes.length > 0;
  let legacyBaseline = null;
  if (policy.boyScout) {
    if (changedSet === null) fail(`gate "${gateName}" has boyScout but no changedFiles`);
    const snapshot = baselines[gateName];
    if (!snapshot) fail(`gate "${gateName}" has boyScout but no baseline snapshot`);
    if (snapshot.kind === 'legacy') legacyBaseline = snapshot.files;
    else if (snapshot.kind === 'per-check') legacyBaseline = null;
    else fail(`gate "${gateName}" baseline snapshot has unknown kind`);
  }
  allNotApplicable = evaluateGateNodes({ nodes, results, policy, gateName, baselines, changedSet, legacyBaseline, gateFailures });
  if (policy.boyScout && legacyBaseline) collectLegacyBaselineFailures(nodes, results, changedSet, legacyBaseline, gateFailures);
  let status = 'PASS';
  if (gateFailures.length > 0) {
    if (policy.blocking === 'block') status = 'FAIL';
    else if (policy.blocking === 'warn') status = 'WARN';
    else status = 'REPORT';
  } else if (allNotApplicable) {
    status = 'SKIP';
  } else if (!policy.boyScout && gateHasWarningsOnly(nodes, results)) {
    // A warning-only result is not a clean pass. Boy Scout gates keep their
    // baseline semantics (unchanged warnings remain PASS); every other gate
    // preserves the WARN its check reported (e.g. a tool that could not run).
    status = 'WARN';
  }
  return { status, policy, gateFailures };
}

/** Whether any check in a gate produced warnings without errors. */
function gateHasWarningsOnly(nodes, results) {
  return nodes.some((node) => {
    const result = results[node.key];
    return result && result.status === 'findings'
      && !(result.errors > 0) && (result.warnings || 0) > 0;
  });
}

function evaluateGatePolicy(input = {}) {
  const { scenario, plan, results = {}, config, changedFiles, baselines = {} } = input;
  if (!isPlainObject(plan) || !Array.isArray(plan.nodes)) fail('evaluateGatePolicy needs a plan object');
  if (scenario === 'all') return { scenario, gating: false, exitCode: 0, gates: {}, failures: [] };
  const changedSet = validatePolicyInput(scenario, config, changedFiles);

  for (const node of plan.nodes) {
    if (!(node.key in results)) fail(`missing check result for "${node.key}"`);
  }

  const gates = {};
  const failures = [];
  const gateNames = [...new Set(plan.nodes.map((node) => node.gate).filter(Boolean))];

  for (const gateName of gateNames) {
    const { status, policy, gateFailures } = evaluateOneGate(gateName, config, plan, results, baselines, changedSet);
    gates[gateName] = { status, blocking: policy.blocking, failures: gateFailures };
    for (const failure of gateFailures) failures.push({ gate: gateName, ...failure });
    if (status === 'FAIL') failures.push({ gate: gateName, code: 'gate_blocked' });
  }

  const blocked = Object.values(gates).some((gate) => gate.status === 'FAIL');
  return {
    scenario,
    gating: true,
    exitCode: blocked ? 1 : 0,
    gates,
    failures,
  };
}

module.exports = {
  GatePolicyError,
  evaluateGatePolicy,
  loadBaselineFile,
};
