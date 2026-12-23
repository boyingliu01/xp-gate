'use strict';

/**
 * Check / gate-policy / scenario configuration for the three-layer gate model.
 *
 * The model has three independent concepts:
 *   - checks (incremental/full tool-level operations),
 *   - gate policies (blocking / boyScout / baseline / thresholds),
 *   - scenarios (which check+mode feeds which gate policy).
 *
 * This module owns loading, merging (built-in < global < repo) and validation.
 * Validation is fail-closed: an unknown field, an unknown check/mode, an empty
 * scenario or an out-of-scope threshold is an error rather than a silent skip.
 *
 * @test REQ-CHECK-MODEL
 * @intent The three-layer gate model needs one config source shared by hooks and
 *         CLI. Silent defaults here would turn "checked" into "checked nothing":
 *         a missing scenario, an unknown mode or a threshold bound to a check
 *         that does not run in that scenario must all be load errors.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CHECK_MODES, getDefaultCheckModes } = require('./check-catalog.js');

const CONFIG_VERSION = 1;
const DEFAULT_COVERAGE_MIN_PERCENT = 80;
const SCENARIO_NAMES = Object.freeze(['pre-commit', 'pre-push']);
const BOOLEAN_POLICY_KEYS = Object.freeze(['boyScout']);
const POLICY_KEYS = Object.freeze(['blocking', 'boyScout', 'baseline', 'thresholds']);
const BLOCKING_VALUES = Object.freeze(['block', 'warn', 'report']);
const SCENARIO_ENTRY_KEYS = Object.freeze(['check', 'mode', 'gate']);
const TOP_LEVEL_KEYS = Object.freeze(['version', 'checks', 'gates', 'scenarios']);

class CheckConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckConfigError';
  }
}

const DEFAULT_CHECK_MODES = getDefaultCheckModes();

/**
 * Default scenario assignment (measured-cost driven, fully overridable).
 *
 * pre-commit: fast incremental checks (eslint only here; tsc incremental;
 * tests incremental with no coverage; mutation is not triggered).
 * pre-push: tsc full, tests full + coverage full, mutation incremental, and the
 * remaining heavier checks per the design's default table.
 */
const DEFAULT_CHECK_CONFIG = {
  version: CONFIG_VERSION,
  gates: {
    'version-consistency': { policy: { blocking: 'block' } },
    'sprint-flow': { policy: { blocking: 'block' } },
    'file-hygiene': { policy: { blocking: 'block' } },
    'mirror-parity': { policy: { blocking: 'block' } },
    'probe-discipline': { policy: { blocking: 'block' } },
    'secret-scanning': { policy: { blocking: 'block' } },
    'code-quality': {
      policy: { blocking: 'block', boyScout: true, baseline: '.xp-gate/lint-baseline.json' },
    },
    tests: { policy: { blocking: 'block' } },
    'tests-coverage': {
      policy: { blocking: 'block', thresholds: { coverage: { min: DEFAULT_COVERAGE_MIN_PERCENT } } },
    },
    mutation: { policy: { blocking: 'block' } },
    'duplicate-code': { policy: { blocking: 'block' } },
    complexity: { policy: { blocking: 'block' } },
    principles: { policy: { blocking: 'block' } },
    architecture: { policy: { blocking: 'block' } },
    sast: { policy: { blocking: 'block' } },
    'iac-security': { policy: { blocking: 'block' } },
    'build-integrity': { policy: { blocking: 'block' } },
    'compiler-strictness': { policy: { blocking: 'block' } },
    'code-walkthrough': { policy: { blocking: 'block' } },
    'mock-layering': { policy: { blocking: 'block' } },
    'ui-sprint': { policy: { blocking: 'block' } },
    'prepush-sprint': { policy: { blocking: 'block' } },
    'mirror-parity-hook': { policy: { blocking: 'block' } },
  },
  scenarios: {
    'pre-commit': [
      { check: 'version-consistency', mode: 'incremental', gate: 'version-consistency' },
      { check: 'sprint-flow', mode: 'incremental', gate: 'sprint-flow' },
      { check: 'file-hygiene', mode: 'incremental', gate: 'file-hygiene' },
      { check: 'mirror-parity', mode: 'incremental', gate: 'mirror-parity' },
      { check: 'probe-discipline', mode: 'incremental', gate: 'probe-discipline' },
      { check: 'secret-scanning', mode: 'incremental', gate: 'secret-scanning' },
      { check: 'eslint', mode: 'incremental', gate: 'code-quality' },
      { check: 'tsc', mode: 'incremental', gate: 'code-quality' },
      { check: 'tests', mode: 'incremental', gate: 'tests' },
      { check: 'duplicate-code', mode: 'incremental', gate: 'duplicate-code' },
      { check: 'complexity', mode: 'incremental', gate: 'complexity' },
    ],
    'pre-push': [
      { check: 'tsc', mode: 'full', gate: 'code-quality' },
      { check: 'tests', mode: 'full', gate: 'tests-coverage' },
      { check: 'coverage', mode: 'full', gate: 'tests-coverage' },
      { check: 'mutation', mode: 'incremental', gate: 'mutation' },
      { check: 'duplicate-code', mode: 'full', gate: 'duplicate-code' },
      { check: 'complexity', mode: 'full', gate: 'complexity' },
      { check: 'principles', mode: 'full', gate: 'principles' },
      { check: 'architecture', mode: 'full', gate: 'architecture' },
      { check: 'sast', mode: 'full', gate: 'sast' },
      { check: 'iac-security', mode: 'full', gate: 'iac-security' },
      { check: 'build-integrity', mode: 'full', gate: 'build-integrity' },
      { check: 'compiler-strictness', mode: 'full', gate: 'compiler-strictness' },
      { check: 'code-walkthrough', mode: 'full', gate: 'code-walkthrough' },
      { check: 'mock-layering', mode: 'full', gate: 'mock-layering' },
      { check: 'ui-sprint', mode: 'full', gate: 'ui-sprint' },
      { check: 'prepush-sprint', mode: 'full', gate: 'prepush-sprint' },
      { check: 'mirror-parity-hook', mode: 'full', gate: 'mirror-parity-hook' },
    ],
  },
};

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function fail(message) {
  throw new CheckConfigError(message);
}

function deepMerge(base, override) {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = key in base ? deepMerge(base[key], value) : value;
  }
  return out;
}

function assertObject(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object`);
}

function validatePolicy(policy, label) {
  assertObject(policy, label);
  for (const key of Object.keys(policy)) {
    if (!POLICY_KEYS.includes(key)) fail(`${label}: unknown policy field "${key}"`);
  }
  if (!('blocking' in policy)) fail(`${label}.blocking is required`);
  if (!BLOCKING_VALUES.includes(policy.blocking)) {
    fail(`${label}.blocking must be one of ${BLOCKING_VALUES.join('|')}`);
  }
  for (const key of BOOLEAN_POLICY_KEYS) {
    if (key in policy && typeof policy[key] !== 'boolean') fail(`${label}.${key} must be a boolean`);
  }
  if ('baseline' in policy && (typeof policy.baseline !== 'string' || !policy.baseline.trim())) {
    fail(`${label}.baseline must be a non-empty string`);
  }
  if ('thresholds' in policy) {
    assertObject(policy.thresholds, `${label}.thresholds`);
    for (const [key, value] of Object.entries(policy.thresholds)) {
      assertObject(value, `${label}.thresholds.${key}`);
    }
  }
}

/**
 * Validate a merged check configuration.
 *
 * @param {object} config - merged configuration
 * @param {{knownChecks?: object}} [options] - check id -> implemented modes
 * @returns {object} the same config (for chaining)
 */
/** Validate one scenario entry and record its (check,mode)->gate binding. */
function validateScenarioEntry(entry, index, scenarioName, knownChecks, gates, seenPair, gateChecks) {
  const label = `config.scenarios.${scenarioName}[${index}]`;
    assertObject(entry, label);
    for (const key of Object.keys(entry)) {
      if (!SCENARIO_ENTRY_KEYS.includes(key)) fail(`${label}: unknown field "${key}"`);
    }
    for (const key of SCENARIO_ENTRY_KEYS) {
      if (typeof entry[key] !== 'string' || !entry[key]) fail(`${label}.${key} is required`);
    }
    if (!Object.prototype.hasOwnProperty.call(knownChecks, entry.check)) {
      fail(`${label}.check: unknown check "${entry.check}"`);
    }
    const modes = knownChecks[entry.check];
    if (!Array.isArray(modes)) fail(`knownChecks["${entry.check}"] must list modes`);
    if (!modes.includes(entry.mode)) {
      fail(`${label}.mode: check "${entry.check}" does not implement "${entry.mode}"`);
    }
    if (!gates || !Object.prototype.hasOwnProperty.call(gates, entry.gate)) {
      fail(`${label}.gate: unknown gate "${entry.gate}"`);
    }
    const pair = `${entry.check}\u0000${entry.mode}`;
    if (seenPair.has(pair) && seenPair.get(pair) !== entry.gate) {
      fail(`${label}: (check,mode) "${entry.check}/${entry.mode}" is bound to both "${seenPair.get(pair)}" and "${entry.gate}"`);
    }
    seenPair.set(pair, entry.gate);
    if (!gateChecks.has(entry.gate)) gateChecks.set(entry.gate, new Set());
    gateChecks.get(entry.gate).add(entry.check);
}

/** Validate the config.checks section. */
function validateChecksSection(checks, knownChecks) {
  assertObject(checks, 'config.checks');
  for (const [id, entry] of Object.entries(checks)) {
    if (!Object.prototype.hasOwnProperty.call(knownChecks, id)) fail(`config.checks: unknown check "${id}"`);
    assertObject(entry, `config.checks.${id}`);
    for (const key of Object.keys(entry)) if (key !== 'options') fail(`config.checks.${id}: unknown field "${key}"`);
    if ('options' in entry) assertObject(entry.options, `config.checks.${id}.options`);
  }
}

/** Validate the config.gates section. */
function validateGatesSection(gates) {
  assertObject(gates, 'config.gates');
  for (const [name, gate] of Object.entries(gates)) {
    assertObject(gate, `config.gates.${name}`);
    for (const key of Object.keys(gate)) if (key !== 'policy') fail(`config.gates.${name}: unknown field "${key}"`);
    if (!('policy' in gate)) fail(`config.gates.${name}.policy is required`);
    validatePolicy(gate.policy, `config.gates.${name}.policy`);
  }
}

function validateCheckConfig(config, options = {}) {
  const knownChecks = options.knownChecks || DEFAULT_CHECK_MODES;
  assertObject(config, 'check config');
  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_KEYS.includes(key)) fail(`unknown top-level key "${key}"`);
  }
  if (config.version !== CONFIG_VERSION) {
    fail(`config.version must be ${CONFIG_VERSION}, got ${JSON.stringify(config.version)}`);
  }

  if ('checks' in config) validateChecksSection(config.checks, knownChecks);
  const gates = config.gates;
  if (gates !== undefined) validateGatesSection(gates);

  if (!isPlainObject(config.scenarios)) fail('config.scenarios must be an object');
  for (const name of Object.keys(config.scenarios)) {
    if (!SCENARIO_NAMES.includes(name)) {
      fail(`config.scenarios: scenario "${name}" is not allowed (only ${SCENARIO_NAMES.join(', ')}; "all" is reserved)`);
    }
  }

  for (const scenarioName of SCENARIO_NAMES) {
    const list = config.scenarios[scenarioName];
    if (!Array.isArray(list)) fail(`config.scenarios.${scenarioName} must be an array`);
    if (list.length === 0) fail(`config.scenarios.${scenarioName} must not be empty`);

    const gateChecks = new Map();
    const seenPair = new Map();
    list.forEach((entry, index) => validateScenarioEntry(entry, index, scenarioName, knownChecks, gates, seenPair, gateChecks));

    for (const [gateName, checkSet] of gateChecks) {
      const thresholds = gates[gateName].policy.thresholds;
      if (!thresholds) continue;
      for (const key of Object.keys(thresholds)) {
        if (!checkSet.has(key)) {
          fail(`config.gates.${gateName}.policy.thresholds.${key} references a check not bound to that gate in scenario "${scenarioName}"`);
        }
      }
    }
  }

  return config;
}

function readJsonObject(file, label) {
  if (!fs.existsSync(file)) return undefined;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`${label}: cannot read ${file}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`${label}: invalid JSON in ${file}: ${error.message}`);
  }
  if (!isPlainObject(parsed)) fail(`${label} in ${file} must be a JSON object`);
  return parsed;
}

/**
 * Load and merge check configuration.
 *
 * Precedence: built-in defaults < global (~/.config/xp-gate/checks.json) < repo
 * (<repo>/.xp-gate/checks.json). Missing files are normal (defaults apply);
 * an existing but unreadable/invalid file is a load error.
 *
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {string} [options.homeDir]
 * @param {string} [options.globalConfigPath]
 * @param {string} [options.repoConfigPath]
 * @param {object} [options.defaults]
 * @param {object} [options.knownChecks]
 * @returns {object} merged, validated config
 */
function loadCheckConfig(options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const homeDir = options.homeDir || os.homedir();
  const defaults = options.defaults || DEFAULT_CHECK_CONFIG;
  const knownChecks = options.knownChecks || DEFAULT_CHECK_MODES;
  const globalConfigPath = options.globalConfigPath || path.join(homeDir, '.config', 'xp-gate', 'checks.json');
  const repoConfigPath = options.repoConfigPath || path.join(repoRoot, '.xp-gate', 'checks.json');

  let merged = deepClone(defaults);
  const globalConfig = readJsonObject(globalConfigPath, 'global check config');
  if (globalConfig !== undefined) merged = deepMerge(merged, globalConfig);
  const repoConfig = readJsonObject(repoConfigPath, 'repo check config');
  if (repoConfig !== undefined) merged = deepMerge(merged, repoConfig);

  validateCheckConfig(merged, { knownChecks });
  return merged;
}

module.exports = {
  CheckConfigError,
  CHECK_MODES,
  CONFIG_VERSION,
  DEFAULT_CHECK_CONFIG,
  DEFAULT_CHECK_MODES,
  deepMerge,
  loadCheckConfig,
  validateCheckConfig,
};
