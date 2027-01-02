'use strict';

/**
 * Gate-system Single Manifest loader, validator and derived-surface builders.
 *
 * `gate-manifest.json` is the single data source for gate ids, check modes and
 * dependencies, scenario bindings, policies and legacy compatibility mappings.
 * The check catalogue and default check config are projections of this file;
 * the legacy shell registry is drift-checked against its compatibility table.
 *
 * @test REQ-GATE-MANIFEST
 * @intent A second handwritten registry silently diverges until the hook runs a
 *         different set than the CLI. Every surface must derive from or be
 *         checked against this manifest, and malformed metadata must fail closed.
 */

const manifestJson = require('./gate-manifest.json');

const CHECK_MODES = Object.freeze(['incremental', 'full']);
const SCENARIO_NAMES = Object.freeze(['pre-commit', 'pre-push']);
const SCHEMA_VERSION = 1;
const CONFIG_VERSION = 1;
const GATE_ID_PATTERN = /^G-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const HOOK_VALUES = Object.freeze(['pre-commit', 'pre-push', 'cli']);
const BLOCKING_VALUES = Object.freeze(['block', 'warn', 'report']);
const POLICY_KEYS = Object.freeze(['blocking', 'boyScout', 'baseline', 'thresholds']);
const SCOPE_VALUES = Object.freeze(['diff', 'all', 'n/a', 'none']);
const SCOPE_COUNT = 3;
const CONSUMES_MODES = Object.freeze(['same', ...CHECK_MODES]);

class GateManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GateManifestError';
  }
}

function fail(message) {
  throw new GateManifestError(`gate manifest: ${message}`);
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function assertObject(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be an object`);
}

function assertKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label}: unknown field "${key}"`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty string`);
}

function validatePolicy(policy, label) {
  assertObject(policy, label);
  assertKeys(policy, POLICY_KEYS, label);
  if (!BLOCKING_VALUES.includes(policy.blocking)) {
    fail(`${label}.blocking must be one of ${BLOCKING_VALUES.join('|')}`);
  }
  if ('boyScout' in policy && typeof policy.boyScout !== 'boolean') fail(`${label}.boyScout must be a boolean`);
  if ('baseline' in policy) assertNonEmptyString(policy.baseline, `${label}.baseline`);
  if ('thresholds' in policy) {
    assertObject(policy.thresholds, `${label}.thresholds`);
    for (const [checkId, rule] of Object.entries(policy.thresholds)) {
      const ruleLabel = `${label}.thresholds.${checkId}`;
      assertObject(rule, ruleLabel);
      assertKeys(rule, ['metric', 'min', 'max'], ruleLabel);
      if ('metric' in rule) assertNonEmptyString(rule.metric, `${ruleLabel}.metric`);
      let hasBound = false;
      let hasMin = false;
      let hasMax = false;
      let minVal = 0;
      let maxVal = 0;
      for (const bound of ['min', 'max']) {
        if (!(bound in rule)) continue;
        const value = rule[bound];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          fail(`${ruleLabel}.${bound} must be a finite non-negative number`);
        }
        if (bound === 'min') { hasMin = true; minVal = value; }
        else { hasMax = true; maxVal = value; }
        hasBound = true;
      }
      if (!hasBound) fail(`${ruleLabel} must declare min and/or max`);
      if (hasMin && hasMax && minVal > maxVal) {
        fail(`${ruleLabel}: min must be <= max`);
      }
    }
  }
}

function validateGate(id, gate) {
  if (!GATE_ID_PATTERN.test(id)) fail(`gate id "${id}" must match G-*`);
  assertObject(gate, `gates.${id}`);
  assertKeys(gate, ['displayName', 'evidence', 'policy', 'description', 'aliases'], `gates.${id}`);
  assertNonEmptyString(gate.displayName, `gates.${id}.displayName`);
  assertNonEmptyString(gate.evidence, `gates.${id}.evidence`);
  if ('description' in gate) assertNonEmptyString(gate.description, `gates.${id}.description`);
  if ('aliases' in gate) {
    if (!Array.isArray(gate.aliases)) fail(`gates.${id}.aliases must be an array`);
    const seenAliases = new Set();
    for (const alias of gate.aliases) {
      assertNonEmptyString(alias, `gates.${id}.aliases[]`);
      if (seenAliases.has(alias)) fail(`gates.${id}.aliases: duplicate "${alias}"`);
      seenAliases.add(alias);
    }
  }
  validatePolicy(gate.policy, `gates.${id}.policy`);
}

function validateModes(modes, id) {
  if (!Array.isArray(modes) || modes.length === 0) fail(`check "${id}": modes must be a non-empty array`);
  const seen = new Set();
  for (const mode of modes) {
    if (!CHECK_MODES.includes(mode)) fail(`check "${id}": unknown mode "${mode}"`);
    if (seen.has(mode)) fail(`check "${id}": duplicate mode "${mode}"`);
    seen.add(mode);
  }
  if (!modes.includes('full')) fail(`check "${id}": must declare full mode`);
}

function validateConsume(id, dependency, checks) {
  const label = `check "${id}".consumes`;
  assertObject(dependency, label);
  assertKeys(dependency, ['check', 'mode', 'options'], label);
  assertNonEmptyString(dependency.check, `${label}.check`);
  if (!Object.prototype.hasOwnProperty.call(checks, dependency.check)) {
    fail(`${label}: unknown consumed check "${dependency.check}"`);
  }
  if ('mode' in dependency && !CONSUMES_MODES.includes(dependency.mode)) {
    fail(`${label}.mode must be one of ${CONSUMES_MODES.join('|')}`);
  }
  const target = checks[dependency.check];
  for (const mode of checks[id].modes) {
    const wanted = dependency.mode === undefined || dependency.mode === 'same' ? mode : dependency.mode;
    if (!target.modes.includes(wanted)) {
      fail(`${label}: "${dependency.check}" does not implement "${wanted}"`);
    }
  }
  if ('options' in dependency) assertObject(dependency.options, `${label}.options`);
}

function validateConsumeCycles(checks) {
  const visiting = new Set();
  const done = new Set();
  const visit = (id) => {
    if (done.has(id)) return;
    if (visiting.has(id)) fail(`check dependency cycle at "${id}"`);
    visiting.add(id);
    for (const dependency of checks[id].consumes || []) visit(dependency.check);
    visiting.delete(id);
    done.add(id);
  };
  for (const id of Object.keys(checks)) visit(id);
}

function validateChecks(checks) {
  assertObject(checks, 'checks');
  if (Object.keys(checks).length === 0) fail('checks must not be empty');
  for (const [id, meta] of Object.entries(checks)) {
    assertObject(meta, `checks.${id}`);
    assertKeys(meta, ['modes', 'consumes', 'description'], `checks.${id}`);
    validateModes(meta.modes, id);
    if ('description' in meta) assertNonEmptyString(meta.description, `checks.${id}.description`);
    if ('consumes' in meta) {
      if (!Array.isArray(meta.consumes)) fail(`check "${id}": consumes must be an array`);
      for (const dependency of meta.consumes) validateConsume(id, dependency, checks);
    }
  }
  validateConsumeCycles(checks);
}

function validateScenarioEntry(entry, label, manifest, bound) {
  assertObject(entry, label);
  assertKeys(entry, ['check', 'mode', 'gate'], label);
  assertNonEmptyString(entry.check, `${label}.check`);
  assertNonEmptyString(entry.mode, `${label}.mode`);
  assertNonEmptyString(entry.gate, `${label}.gate`);
  if (!Object.prototype.hasOwnProperty.call(manifest.checks, entry.check)) {
    fail(`${label}: unknown check "${entry.check}"`);
  }
  if (!manifest.checks[entry.check].modes.includes(entry.mode)) {
    fail(`${label}: check "${entry.check}" does not implement "${entry.mode}"`);
  }
  if (!Object.prototype.hasOwnProperty.call(manifest.gates, entry.gate)) {
    fail(`${label}: unknown gate "${entry.gate}"`);
  }
  const pair = `${entry.check}\u0000${entry.mode}`;
  if (bound.pairs.has(pair)) fail(`${label}: (${entry.check},${entry.mode}) is bound more than once`);
  bound.pairs.add(pair);
  bound.checks.add(entry.check);
  bound.gates.add(entry.gate);
}

function bindCheckDependencies(checks, id, bound, visiting) {
  if (visiting.has(id)) return;
  visiting.add(id);
  for (const dependency of checks[id].consumes || []) {
    bound.add(dependency.check);
    bindCheckDependencies(checks, dependency.check, bound, visiting);
  }
  visiting.delete(id);
}

function validateScenarios(manifest) {
  assertObject(manifest.scenarios, 'scenarios');
  assertKeys(manifest.scenarios, SCENARIO_NAMES, 'scenarios');
  const bound = { pairs: new Set(), checks: new Set(), gates: new Set() };
  for (const name of SCENARIO_NAMES) {
    const entries = manifest.scenarios[name];
    if (!Array.isArray(entries) || entries.length === 0) fail(`scenarios.${name} must be a non-empty array`);
    entries.forEach((entry, index) => validateScenarioEntry(entry, `scenarios.${name}[${index}]`, manifest, bound));
  }
  for (const id of [...bound.checks]) bindCheckDependencies(manifest.checks, id, bound.checks, new Set());
  for (const id of Object.keys(manifest.checks)) {
    if (!bound.checks.has(id)) fail(`check "${id}" is not bound to any scenario`);
  }
  for (const id of Object.keys(manifest.gates)) {
    if (!bound.gates.has(id)) fail(`gate "${id}" is not bound to any scenario`);
  }
}

function validateCliRowIdentity(row, label) {
  if (row.hook === 'cli') {
    assertNonEmptyString(row.displayName, `${label}.displayName`);
    assertNonEmptyString(row.description, `${label}.description`);
    if (!Array.isArray(row.aliases) || row.aliases.length === 0) {
      fail(`${label}.aliases must be a non-empty array for a cli row`);
    }
    const seenRowAliases = new Set();
    for (const alias of row.aliases) {
      assertNonEmptyString(alias, `${label}.aliases[]`);
      if (seenRowAliases.has(alias)) fail(`${label}.aliases: duplicate "${alias}"`);
      seenRowAliases.add(alias);
    }
    return;
  }
  if ('displayName' in row || 'description' in row || 'aliases' in row) {
    fail(`${label}: identity fields belong to the manifest gate, not a non-cli row`);
  }
}

function validateRegistryRows(rows, gates) {
  if (!Array.isArray(rows) || rows.length === 0) fail('legacy.registryRows must be a non-empty array');
  const seenNames = new Set();
  const seenNumbers = new Set();
  const referenced = new Set();
  rows.forEach((row, index) => {
    const label = `legacy.registryRows[${index}]`;
    assertObject(row, label);
    assertKeys(row, [
      'name', 'number', 'impl', 'blocks', 'hook', 'gates', 'scopes', 'role', 'absorbed',
      // CLI-only analysers have no G-* gate to carry a display name or aliases, so
      // their identity lives on the row. Every other row gets identity from its gate.
      'displayName', 'description', 'aliases',
    ], label);
    for (const field of ['name', 'number', 'impl', 'blocks']) assertNonEmptyString(row[field], `${label}.${field}`);
    if (!HOOK_VALUES.includes(row.hook)) fail(`${label}.hook must be one of ${HOOK_VALUES.join('|')}`);
    if (!Array.isArray(row.gates)) fail(`${label}.gates must be an array`);
    if (!Array.isArray(row.scopes) || row.scopes.length !== SCOPE_COUNT) {
      fail(`${label}.scopes must contain ${SCOPE_COUNT} values`);
    }
    for (const scope of row.scopes) {
      if (!SCOPE_VALUES.includes(scope)) fail(`${label}.scopes: unknown scope "${scope}"`);
    }
    for (const gate of row.gates) {
      if (!Object.prototype.hasOwnProperty.call(gates, gate)) fail(`${label}: unknown gate "${gate}"`);
      referenced.add(gate);
    }
    if (row.hook === 'cli' && row.gates.length > 0) fail(`${label}: cli row must not name a gate`);
    if (row.hook !== 'cli' && row.gates.length === 0) fail(`${label}: non-cli row must name a gate`);
    validateCliRowIdentity(row, label);
    if (seenNames.has(row.name)) fail(`${label}: duplicate registry name "${row.name}"`);
    if (seenNumbers.has(row.number)) fail(`${label}: duplicate registry number "${row.number}"`);
    seenNames.add(row.name);
    seenNumbers.add(row.number);
  });
  for (const id of Object.keys(gates)) {
    if (!referenced.has(id)) fail(`legacy.registryRows: gate "${id}" has no legacy registry row`);
  }
  return seenNames;
}

function validateReportOverrides(overrides, rowNames) {
  assertObject(overrides, 'legacy.reportKeyOverrides');
  for (const [name, key] of Object.entries(overrides)) {
    if (!rowNames.has(name)) fail(`legacy.reportKeyOverrides: unknown registry row "${name}"`);
    assertNonEmptyString(key, `legacy.reportKeyOverrides.${name}`);
  }
}

function validateConfigGateNames(names, gates) {
  assertObject(names, 'legacy.configGateNames');
  const mapped = new Set();
  for (const [name, id] of Object.entries(names)) {
    assertNonEmptyString(name, 'legacy.configGateNames key');
    if (!Object.prototype.hasOwnProperty.call(gates, id)) {
      fail(`legacy.configGateNames.${name}: unknown gate "${id}"`);
    }
    mapped.add(id);
  }
  for (const id of Object.keys(gates)) {
    if (!mapped.has(id)) fail(`legacy.configGateNames: gate "${id}" has no legacy config name`);
  }
}

function validateCheckToGate(mapping, checks, rows) {
  assertObject(mapping, 'legacy.checkToGate');
  const rowNumbers = new Set(rows.map((row) => row.number));
  const mapped = new Set();
  for (const [check, target] of Object.entries(mapping)) {
    if (!Object.prototype.hasOwnProperty.call(checks, check)) {
      fail(`legacy.checkToGate: unknown check "${check}"`);
    }
    assertNonEmptyString(target, `legacy.checkToGate.${check}`);
    if (!rowNumbers.has(target)) {
      fail(`legacy.checkToGate.${check}: unknown legacy gate "${target}"`);
    }
    mapped.add(check);
  }
  for (const id of Object.keys(checks)) {
    if (!mapped.has(id)) fail(`legacy.checkToGate: check "${id}" has no legacy gate mapping`);
  }
}

/**
 * Aliases must be unambiguous: an alias cannot repeat across gates, cannot be
 * another gate's G-* id, and cannot itself look like a G-* id.
 */
function validateGateAliases(manifest) {
  const gateIds = new Map(Object.keys(manifest.gates).map((id) => [id.toLowerCase(), id]));
  const seen = new Map();
  for (const [id, gate] of Object.entries(manifest.gates)) {
    for (const alias of gate.aliases || []) {
      const key = String(alias).toLowerCase();
      if (GATE_ID_PATTERN.test(alias)) fail(`gates.${id}.aliases: alias "${alias}" must not be a G-* id`);
      if (gateIds.has(key)) fail(`gates.${id}.aliases: alias "${alias}" conflicts with gate id "${gateIds.get(key)}"`);
      if (seen.has(key)) fail(`gates.${id}.aliases: alias "${alias}" already used by gate "${seen.get(key)}"`);
      seen.set(key, id);
    }
  }
}

function validateLegacy(legacy, gates, checks) {
  assertObject(legacy, 'legacy');
  assertKeys(legacy, ['registryRows', 'reportKeyOverrides', 'configGateNames', 'checkToGate'], 'legacy');
  const rowNames = validateRegistryRows(legacy.registryRows, gates);
  validateReportOverrides(legacy.reportKeyOverrides, rowNames);
  validateConfigGateNames(legacy.configGateNames, gates);
  validateCheckToGate(legacy.checkToGate, checks, legacy.registryRows);
}

function validateGateManifest(manifest) {
  assertObject(manifest, 'manifest');
  assertKeys(manifest, ['schemaVersion', 'configVersion', 'gates', 'checks', 'scenarios', 'legacy'], 'manifest');
  if (manifest.schemaVersion !== SCHEMA_VERSION) fail(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (manifest.configVersion !== CONFIG_VERSION) fail(`configVersion must be ${CONFIG_VERSION}`);
  assertObject(manifest.gates, 'gates');
  if (Object.keys(manifest.gates).length === 0) fail('gates must not be empty');
  for (const [id, gate] of Object.entries(manifest.gates)) validateGate(id, gate);
  validateGateAliases(manifest);
  validateChecks(manifest.checks);
  validateScenarios(manifest);
  validateLegacy(manifest.legacy, manifest.gates, manifest.checks);
  return manifest;
}

const GATE_MANIFEST = validateGateManifest(manifestJson);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Derive the check catalogue from the manifest (the catalogue has no policy). */
function buildCheckCatalog(manifest = GATE_MANIFEST) {
  validateGateManifest(manifest);
  const catalog = {};
  for (const [id, meta] of Object.entries(manifest.checks)) {
    const entry = { modes: [...meta.modes] };
    if ('consumes' in meta) entry.consumes = clone(meta.consumes);
    if ('description' in meta) entry.description = meta.description;
    catalog[id] = entry;
  }
  return catalog;
}

/** Derive the default check/gate-policy/scenario config from the manifest. */
function buildDefaultCheckConfig(manifest = GATE_MANIFEST) {
  validateGateManifest(manifest);
  const gates = {};
  for (const [id, gate] of Object.entries(manifest.gates)) {
    gates[id] = { policy: clone(gate.policy) };
  }
  const scenarios = {};
  for (const name of SCENARIO_NAMES) {
    scenarios[name] = manifest.scenarios[name].map((entry) => ({
      check: entry.check,
      mode: entry.mode,
      gate: entry.gate,
    }));
  }
  return { version: manifest.configVersion, gates, scenarios };
}

/**
 * G-* gate id -> legacy gate id, derived from the manifest registry rows.
 * First row wins for a gate shared by two rows (G-COVERAGE is owned by the
 * tests-coverage row; the absorbed T row must not capture it).
 * @param {object} [manifest]
 * @returns {Record<string,string>} lowercase G-* id -> legacy number/id
 */
function buildGateAliasMap(manifest = GATE_MANIFEST) {
  const map = {};
  for (const row of manifest.legacy.registryRows) {
    for (const gateId of row.gates || []) {
      if (typeof gateId !== 'string' || !gateId.startsWith('G-')) continue;
      const key = gateId.toLowerCase();
      if (!(key in map)) map[key] = String(row.number);
    }
  }
  return map;
}

/** Legacy row id -> G-* gate ids bound to that row. */
function buildLegacyToGateIds(manifest = GATE_MANIFEST) {
  const map = {};
  for (const row of manifest.legacy.registryRows) {
    map[String(row.number)] = Array.isArray(row.gates) ? [...row.gates] : [];
  }
  return map;
}

/**
 * Check id -> canonical G-* gate id, derived from the scenario bindings; checks
 * that are only consumed dependencies (tsc) fall back to their legacy row's
 * primary gate. This is the display/report identity, not the internal handler key.
 */
function buildCheckToGateIdMap(manifest = GATE_MANIFEST) {
  const map = {};
  for (const name of SCENARIO_NAMES) {
    for (const entry of manifest.scenarios[name]) {
      if (!(entry.check in map)) map[entry.check] = entry.gate;
    }
  }
  for (const [check, legacy] of Object.entries(manifest.legacy.checkToGate)) {
    if (check in map) continue;
    const row = manifest.legacy.registryRows.find((candidate) => String(candidate.number) === String(legacy));
    if (row && Array.isArray(row.gates) && row.gates.length > 0) map[check] = row.gates[0];
  }
  return map;
}

/**
 * Resolve a gate token (G-* id, row number, registry name or legacy alias) to
 * the canonical semantic G-* id(s) bound to it.
 *
 * A row can bind more than one gate (the tests/coverage row maps to both
 * G-COVERAGE and G-TEST); display uses every bound id rather than silently
 * picking one. Unknown tokens fall through unchanged so callers never lose a
 * value while printing it.
 *
 * @param {string|number} token gate id, registry row id, row name or alias
 * @param {object} [manifest]
 * @returns {string[]} canonical G-* ids
 */
function gateIdsForToken(token, manifest = GATE_MANIFEST) {
  const raw = String(token);
  if (Object.prototype.hasOwnProperty.call(manifest.gates, raw)) return [raw];
  const key = raw.toLowerCase();
  for (const id of Object.keys(manifest.gates)) {
    if (id.toLowerCase() === key) return [id];
  }
  const moduleMatch = /^gate-(.+)$/.exec(raw);
  if (moduleMatch) return gateIdsForToken(moduleMatch[1], manifest);
  const row = manifest.legacy.registryRows.find(
    (candidate) => String(candidate.number) === raw || String(candidate.number).toLowerCase() === key
      || candidate.name === raw || candidate.name.toLowerCase() === key,
  );
  if (row && Array.isArray(row.gates) && row.gates.length > 0) return [...row.gates];
  for (const [id, gate] of Object.entries(manifest.gates)) {
    if ((gate.aliases || []).some((alias) => String(alias).toLowerCase() === key)) return [id];
  }
  return [raw];
}

/**
 * User-visible gate label for any gate token: the semantic G-* id(s), never a
 * numeric ordinal.
 *
 * @param {string|number} token
 * @returns {string}
 */
function gateDisplayLabel(token) {
  return gateIdsForToken(token).join('/');
}

/**
 * User-visible heading: semantic G-* label plus an optional display name.
 *
 * @param {string|number} token
 * @param {string} [name]
 * @returns {string}
 */
function gateDisplayHeading(token, name) {
  const label = gateDisplayLabel(token);
  return name ? `${label}: ${name}` : label;
}

module.exports = {
  CHECK_MODES,
  SCENARIO_NAMES,
  SCHEMA_VERSION,
  CONFIG_VERSION,
  GateManifestError,
  GATE_MANIFEST,
  validateGateManifest,
  buildCheckCatalog,
  buildDefaultCheckConfig,
  buildGateAliasMap,
  buildLegacyToGateIds,
  buildCheckToGateIdMap,
  gateIdsForToken,
  gateDisplayLabel,
  gateDisplayHeading,
};
