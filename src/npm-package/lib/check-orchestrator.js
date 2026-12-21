'use strict';

/**
 * Check orchestration: the single place that builds a run plan from the
 * three-layer model and executes it.
 *
 * S3 scope: scenario plans (`all` = every catalogue check x full with no gate;
 * `pre-commit`/`pre-push` = configured scenario entries + their `consumes`
 * dependencies), topological ordering, per-run de-duplication by
 * `(check, mode)`, dependency result passing, result validation and run files.
 * Gate-policy verdicts and CLI/hook wiring are separate layers.
 *
 * @test REQ-CHECK-ORCHESTRATOR
 * @intent The model's single source must drive execution: a scenario plan names
 *         which checks run in which mode and under which gate, `consumes`
 *         dependencies are scheduled once, and a dependency that could not
 *         produce a trustworthy result does not let its consumers run as if it
 *         had. Otherwise duplicate compiles and silent under-checking return.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_CHECK_CATALOG,
  CheckResultError,
  canonicalize,
  validateCheckCatalog,
  validateCheckResult,
} = require('./check-catalog.js');
const { validateCheckConfig } = require('./check-config.js');

class CheckPlanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckPlanError';
  }
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function fail(message) {
  throw new CheckPlanError(message);
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function keyOf(check, mode) {
  return `${check}/${mode}`;
}

function modesFromCatalog(catalog) {
  const modes = {};
  for (const [id, meta] of Object.entries(catalog)) modes[id] = meta.modes;
  return modes;
}

function sameValue(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function mergeOptionValue(base, incoming, label) {
  if (isPlainObject(base) && isPlainObject(incoming)) {
    const out = { ...base };
    for (const [key, value] of Object.entries(incoming)) {
      out[key] = key in out ? mergeOptionValue(out[key], value, `${label}.${key}`) : deepClone(value);
    }
    return out;
  }
  if (sameValue(base, incoming)) return base;
  fail(`options conflict for ${label}: ${JSON.stringify(base)} vs ${JSON.stringify(incoming)}`);
  return undefined;
}

function mergeOptions(target, incoming, label) {
  if (incoming === undefined) return target;
  if (!isPlainObject(incoming)) fail(`options for ${label} must be an object`);
  return mergeOptionValue(target, incoming, label);
}

/**
 * Build an ordered check-plan for a scenario.
 *
 * `all`: every catalogue check in `full` mode, gate `null`, no gate policy.
 * `pre-commit`/`pre-push`: configured scenario entries, plus every `consumes`
 * dependency (transitively). A dependency not named in the scenario is added
 * with gate `null`; if a scenario entry already names it its gate is kept.
 * Dependencies are ordered before their consumers. Option conflicts are a
 * plan error (the same rule as the catalogue's).
 *
 * @param {{scenario: string, config?: object, catalog?: object}} options
 * @returns {{scenario: string, nodes: Array<object>}}
 */
/** Mutable state shared by the plan-building helpers. */
function createPlanState(config) {
  return { nodes: new Map(), queue: [], config };
}

/** Get-or-create a (check,mode) node; enforce single-gate binding. */
function ensurePlanNode(state, check, mode, gate) {
  const { nodes, queue, config } = state;
  const key = keyOf(check, mode);
  let node = nodes.get(key);
  if (node) {
    if (gate && node.gate && gate !== node.gate) {
      fail(`plan: (check,mode) "${key}" is bound to both gate "${node.gate}" and "${gate}"`);
    }
    if (gate && !node.gate) node.gate = gate;
    return node;
  }
  const fromConfig = config && config.checks && config.checks[check] && config.checks[check].options;
  const options = fromConfig ? deepClone(fromConfig) : {};
  node = { key, check, mode, gate: gate || null, options, dependsOn: [] };
  nodes.set(key, node);
  queue.push(node);
  return node;
}

/** Expand each node's `consumes` into dependency edges. */
function expandPlanDependencies(state, catalog) {
  for (let index = 0; index < state.queue.length; index += 1) {
    const node = state.queue[index];
    const meta = catalog[node.check];
    for (const dependency of meta.consumes || []) {
      const dependencyMode = dependency.mode === undefined || dependency.mode === 'same' ? node.mode : dependency.mode;
      const target = ensurePlanNode(state, dependency.check, dependencyMode, null);
      if (!node.dependsOn.includes(target.key)) node.dependsOn.push(target.key);
      if (dependency.options !== undefined) {
        target.options = mergeOptions(target.options, deepClone(dependency.options), `${node.key} consumes ${target.key}`);
      }
    }
  }
}

/** Topologically order plan nodes (DFS post-order), detecting cycles. */
function topoSortPlan(state) {
  const { nodes, queue } = state;
  const ordered = [];
  const seen = new Map();
  function visit(node) {
    const status = seen.get(node.key);
    if (status === 2) return;
    if (status === 1) fail(`plan dependency cycle involving "${node.key}"`);
    seen.set(node.key, 1);
    for (const dependencyKey of node.dependsOn) {
      const dependency = nodes.get(dependencyKey);
      if (!dependency) fail(`plan: missing dependency node "${dependencyKey}" for "${node.key}"`);
      visit(dependency);
    }
    seen.set(node.key, 2);
    ordered.push(node);
  }
  for (const node of queue) visit(node);
  return ordered;
}

function buildCheckPlan(options = {}) {
  const { scenario, config, catalog = DEFAULT_CHECK_CATALOG } = options;
  validateCheckCatalog(catalog);
  if (config !== undefined) validateCheckConfig(config, { knownChecks: modesFromCatalog(catalog) });

  let entries;
  if (scenario === 'all') {
    entries = Object.keys(catalog).map((id) => ({ check: id, mode: 'full', gate: null }));
  } else if (scenario === 'pre-commit' || scenario === 'pre-push') {
    if (config === undefined) fail(`scenario "${scenario}" requires a config`);
    entries = config.scenarios[scenario];
  } else {
    fail(`unknown scenario "${scenario}" (expected all, pre-commit, pre-push)`);
  }

  const state = createPlanState(config);
  for (const entry of entries) ensurePlanNode(state, entry.check, entry.mode, entry.gate || null);
  expandPlanDependencies(state, catalog);
  return { scenario, nodes: topoSortPlan(state) };
}

function safeFileName(key) {
  return `${key.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

/**
 * Marker prefix a runner uses when incremental mode falls back to the full
 * implementation in the same execution: `detail` starts with `fallback=full`
 * (e.g. `fallback=full: no incremental cache`). This is the contract the
 * scenario runner's adapter reads when it turns gate results into check
 * results, and what the audit trail keeps; a fallback result is NEVER a silent
 * pass and never silently narrows scope.
 */
const FALLBACK_FULL_PREFIX = 'fallback=full';

function isFallbackToFull(result) {
  return Boolean(result && typeof result.detail === 'string' && result.detail.startsWith(FALLBACK_FULL_PREFIX));
}

function synthesized(check, mode, status, detail, durationMs) {
  return {
    check,
    mode,
    status,
    errors: 0,
    warnings: 0,
    findings: [],
    duration_ms: Math.max(0, durationMs),
    detail,
  };
}

/**
 * Execute a check plan sequentially in dependency order.
 *
 * Runner contract: `runner({check, mode, options, dependencies, runDir})`
 * resolves to a check-result object (validated by the result contract).
 * `dependencies` maps `(check/mode)` to already-executed results. A dependency
 * whose status is `error`/`tool_missing` stops its consumer from running and
 * records the consumer as `error`; `not_applicable` stops it and records
 * `not_applicable`; `findings` is a completed result and the consumer runs.
 * Every `(check, mode)` is invoked at most once in one run; a new run never
 * reuses a previous run's results.
 *
 * @param {{scenario: string, nodes: Array<object>}} plan
 * @param {Function} runner
 * @param {{runDir?: string, keepRunDir?: boolean, now?: Function}} [options]
 * @returns {Promise<{scenario: string, results: object, invocations: object, runDir: string|null}>}
 */
/**
 * Environment contract for shared results: consumers of `tsc` receive the
 * completed tsc result file so downstream gates never spawn the compiler a
 * second time in the same run. Non-consumers get no shared env.
 */
function sharedEnvFor(node, runDir) {
  const keyFile = (depKey) => path.join(runDir, `${String(depKey).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  // Derived from the declared dependency graph, NOT from a hardcoded check
  // name: the consumer reads the result of every dependency it declares.
  // `tsc` keeps the XP_GATE_TSC_RESULT name the shell gates already read; any
  // other dependency (tests -> coverage, ...) gets its own env variable plus a
  // generic XP_GATE_SHARED_RESULTS map for future consumers.
  const deps = Array.isArray(node.dependsOn) ? node.dependsOn.filter((d) => typeof d === 'string') : [];
  const envMap = {};
  for (const dep of deps) envMap[dep] = keyFile(dep);
  if (node.check === 'tsc') {
    const own = node.key || `${node.check}/${node.mode}`;
    return { sharedResultEnv: { name: 'XP_GATE_TSC_RESULT', file: keyFile(own), map: envMap, self: own } };
  }
  const tscDep = deps.find((dep) => dep.startsWith('tsc/'));
  if (tscDep) {
    return { sharedResultEnv: { name: 'XP_GATE_TSC_RESULT', file: keyFile(tscDep), map: envMap } };
  }
  if (deps.length > 0) {
    return { sharedResultEnv: { name: null, file: null, map: envMap } };
  }
  return {};
}

/** Collect dependency results and detect any that block the consumer. */
function collectDependencies(node, results, key) {
  const dependencies = {};
  let dependencyFailure = null;
  for (const dependencyKey of node.dependsOn || []) {
    const dependencyResult = results[dependencyKey];
    if (!dependencyResult) fail(`plan order error: dependency "${dependencyKey}" missing for "${key}"`);
    dependencies[dependencyKey] = dependencyResult;
    if (dependencyResult.status === 'error' || dependencyResult.status === 'tool_missing') {
      dependencyFailure = { status: 'error', detail: `dependency ${dependencyKey} returned ${dependencyResult.status}; consumer not executed` };
    } else if (!dependencyFailure && dependencyResult.status === 'not_applicable') {
      dependencyFailure = { status: 'not_applicable', detail: `dependency ${dependencyKey} was not applicable; consumer not executed` };
    }
  }
  return { dependencies, dependencyFailure };
}

/** Invoke a check runner and validate/synthesize its result. */
async function invokeRunner(node, runner, dependencies, runDir, now, start) {
  try {
    const raw = await runner({
      check: node.check, mode: node.mode,
      options: deepClone(node.options || {}), dependencies, runDir,
      // Shared-result contract: downstream gates read XP_GATE_TSC_RESULT via env.
      ...sharedEnvFor(node, runDir),
    });
    return validateCheckResult(raw, { check: node.check, mode: node.mode });
  } catch (error) {
    const invalid = error instanceof CheckResultError;
    const message = error && error.message ? error.message : String(error);
    const result = synthesized(node.check, node.mode, 'error',
      `${invalid ? 'invalid check result: ' : 'check runner failed: '}${message}`, now() - start);
    validateCheckResult(result, { check: node.check, mode: node.mode });
    return result;
  }
}

async function executeCheckPlan(plan, runner, options = {}) {
  if (!isPlainObject(plan) || !Array.isArray(plan.nodes)) fail('executeCheckPlan needs a plan object');
  if (typeof runner !== 'function') fail('executeCheckPlan needs a runner function');

  const ownsRunDir = !options.runDir;
  const runDir = options.runDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-run-'));
  fs.mkdirSync(runDir, { recursive: true });
  const keepRunDir = options.keepRunDir === true;
  const now = options.now || (() => performance.now());

  const results = {};
  const invocations = {};

  try {
    for (const node of plan.nodes) {
      const key = node.key || keyOf(node.check, node.mode);
      const start = now();
      const { dependencies, dependencyFailure } = collectDependencies(node, results, key);

      let result;
      if (dependencyFailure) {
        invocations[key] = 0;
        result = synthesized(node.check, node.mode, dependencyFailure.status, dependencyFailure.detail, now() - start);
        validateCheckResult(result, { check: node.check, mode: node.mode });
      } else {
        invocations[key] = 1;
        result = await invokeRunner(node, runner, dependencies, runDir, now, start);
      }

      results[key] = result;
      fs.writeFileSync(path.join(runDir, safeFileName(key)), `${JSON.stringify(result, null, 2)}\n`);
    }

    return {
      scenario: plan.scenario,
      results,
      invocations,
      runDir: ownsRunDir && !keepRunDir ? null : runDir,
    };
  } finally {
    if (ownsRunDir && !keepRunDir) fs.rmSync(runDir, { recursive: true, force: true });
  }
}

module.exports = {
  FALLBACK_FULL_PREFIX,
  isFallbackToFull,
  CheckPlanError,
  buildCheckPlan,
  executeCheckPlan,
};
