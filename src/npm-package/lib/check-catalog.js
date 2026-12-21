'use strict';

/**
 * Check catalogue and check-result contract for the three-layer gate model.
 *
 * A check is a tool-level unit that declares and implements BOTH modes:
 * `incremental` (change-set driven, fast feedback) and `full` (whole tree,
 * complete). The catalogue is the single source for which checks exist, which
 * modes each implements and which other checks it consumes.
 *
 * @test REQ-CHECK-CATALOG
 * @intent The gate model must not let "check mode missing" become "silently
 *         skipped". Every registered check declares both modes here; the config
 *         layer validates scenario references against this catalogue; and the
 *         result contract keeps tool errors distinct from clean runs.
 */

const CHECK_MODES = Object.freeze(['incremental', 'full']);
const RESULT_STATUSES = Object.freeze([
  'clean',
  'findings',
  'tool_missing',
  'error',
  'not_applicable',
]);
const CONSUMES_MODES = Object.freeze(['same', ...CHECK_MODES]);
const REQUIRED_RESULT_KEYS = Object.freeze([
  'check',
  'mode',
  'status',
  'errors',
  'warnings',
  'findings',
  'duration_ms',
  'detail',
]);
const OPTIONAL_RESULT_KEYS = Object.freeze(['metrics']);
const RESULT_KEYS = Object.freeze([...REQUIRED_RESULT_KEYS, ...OPTIONAL_RESULT_KEYS]);
const FINDING_KEYS = Object.freeze(['file', 'line', 'column', 'severity', 'rule', 'message']);

const CHECK_CATALOG_KEYS = Object.freeze(['modes', 'consumes', 'description']);
const CONSUMES_KEYS = Object.freeze(['check', 'mode', 'options']);

class CheckCatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckCatalogError';
  }
}

class CheckResultError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckResultError';
  }
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function fail(message) {
  throw new CheckCatalogError(message);
}

function failResult(message) {
  throw new CheckResultError(message);
}

/** The built-in check catalogue. Every check declares both modes. */
const DEFAULT_CHECK_CATALOG = {
  'version-consistency': { modes: CHECK_MODES },
  'sprint-flow': { modes: CHECK_MODES },
  'file-hygiene': { modes: CHECK_MODES },
  'mirror-parity': { modes: CHECK_MODES },
  'probe-discipline': { modes: CHECK_MODES },
  'secret-scanning': { modes: CHECK_MODES },
  eslint: { modes: CHECK_MODES },
  tsc: { modes: CHECK_MODES },
  tests: { modes: CHECK_MODES },
  // Coverage derives from the test run, not from a second test invocation.
  coverage: {
    modes: CHECK_MODES,
    consumes: [{ check: 'tests', mode: 'same', options: { coverage: true } }],
  },
  mutation: { modes: CHECK_MODES },
  'duplicate-code': { modes: CHECK_MODES },
  complexity: { modes: CHECK_MODES },
  principles: { modes: CHECK_MODES },
  architecture: { modes: CHECK_MODES },
  sast: { modes: CHECK_MODES },
  'iac-security': { modes: CHECK_MODES },
  // Build integrity and compiler strictness consume the type-check result
  // instead of each spawning their own tsc (the duplicated compile defect).
  'build-integrity': { modes: CHECK_MODES, consumes: [{ check: 'tsc', mode: 'same' }] },
  'compiler-strictness': { modes: CHECK_MODES, consumes: [{ check: 'tsc', mode: 'same' }] },
  'code-walkthrough': { modes: CHECK_MODES },
  'mock-layering': { modes: CHECK_MODES },
  'ui-sprint': { modes: CHECK_MODES },
  'prepush-sprint': { modes: CHECK_MODES },
  'mirror-parity-hook': { modes: CHECK_MODES },
};

/** id -> implemented modes for any catalogue (default: the built-in one). */
function getCheckModes(catalog = DEFAULT_CHECK_CATALOG) {
  const out = {};
  for (const [id, meta] of Object.entries(catalog)) out[id] = meta.modes;
  return out;
}

/** id -> implemented modes, for the config validation layer. */
function getDefaultCheckModes() {
  return getCheckModes(DEFAULT_CHECK_CATALOG);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

/**
 * Validate a check catalogue and its `consumes` graph.
 *
 * - every check must declare both incremental and full;
 * - an unknown check or an unimplemented consumed mode is an error;
 * - a dependency cycle (A consumes B, B consumes A) is an error;
 * - two consumers demanding different canonical options for the same consumed
 *   (check, mode) is an error (never pick one silently).
 */
/** Validate the `consumes` dependency list of one catalogue entry. */
function validateConsumes(consumes, id, catalog) {
  if (!Array.isArray(consumes)) fail(`check "${id}": consumes must be an array`);
  for (const [index, dependency] of consumes.entries()) {
    const label = `check "${id}".consumes[${index}]`;
    if (!isPlainObject(dependency)) fail(`${label}: must be an object`);
    for (const key of Object.keys(dependency)) {
      if (!CONSUMES_KEYS.includes(key)) fail(`${label}: unknown field "${key}"`);
    }
    if (typeof dependency.check !== 'string' || !dependency.check) fail(`${label}: check is required`);
    if (!Object.prototype.hasOwnProperty.call(catalog, dependency.check)) {
      fail(`${label}: unknown consumed check "${dependency.check}"`);
    }
    if ('mode' in dependency && !CONSUMES_MODES.includes(dependency.mode)) {
      fail(`${label}: mode must be one of ${CONSUMES_MODES.join('|')}`);
    }
    if ('options' in dependency && !isPlainObject(dependency.options)) fail(`${label}: options must be an object`);
  }
}

/** Validate one catalogue entry's shape, modes and consumes. */
function validateCatalogEntry(id, meta, catalog) {
  if (!isPlainObject(meta)) fail(`check "${id}": catalogue entry must be an object`);
  for (const key of Object.keys(meta)) {
    if (!CHECK_CATALOG_KEYS.includes(key)) fail(`check "${id}": unknown field "${key}"`);
  }
  if (!Array.isArray(meta.modes)) fail(`check "${id}": modes must be an array`);
  for (const mode of meta.modes) if (!CHECK_MODES.includes(mode)) fail(`check "${id}": unknown mode "${mode}"`);
  for (const required of CHECK_MODES) {
    if (!meta.modes.includes(required)) fail(`check "${id}": must implement both incremental and full (missing "${required}")`);
  }
  if ('description' in meta && typeof meta.description !== 'string') fail(`check "${id}": description must be a string`);
  if ('consumes' in meta) validateConsumes(meta.consumes, id, catalog);
}

/** Build the dependency edges and track option-variant consumers. */
function buildCatalogEdges(catalog) {
  const edges = new Map();
  const optionSeen = new Map();
  for (const [id, meta] of Object.entries(catalog)) {
    for (const mode of meta.modes) {
      const from = `${id}\u0000${mode}`;
      const list = [];
      for (const dependency of meta.consumes || []) {
        const requested = dependency.mode === undefined || dependency.mode === 'same'
          ? mode
          : dependency.mode;
        const target = catalog[dependency.check];
        if (!target.modes.includes(requested)) {
          fail(`check "${id}" (${mode}) consumes "${dependency.check}" in "${requested}", which is not implemented`);
        }
        const targetKey = `${dependency.check}\u0000${requested}`;
        list.push(targetKey);
        const canonical = JSON.stringify(canonicalize(dependency.options || {}));
        const seen = optionSeen.get(targetKey) || new Map();
        if (!seen.has(canonical)) seen.set(canonical, []);
        seen.get(canonical).push(`${id}/${mode}`);
        optionSeen.set(targetKey, seen);
      }
      edges.set(from, list);
    }
  }

  return { edges, optionSeen };
}

function validateCheckCatalog(catalog) {
  if (!isPlainObject(catalog)) fail('check catalogue must be an object');
  for (const [id, meta] of Object.entries(catalog)) validateCatalogEntry(id, meta, catalog);

  const { edges, optionSeen } = buildCatalogEdges(catalog);

  for (const [targetKey, seen] of optionSeen) {
    if (seen.size > 1) {
      const [targetCheck, targetMode] = targetKey.split('\u0000');
      const detail = [...seen.entries()]
        .map(([options, consumers]) => `${JSON.stringify(JSON.parse(options))} from ${consumers.join(', ')}`)
        .join(' vs ');
      fail(`consumes options conflict for "${targetCheck}/${targetMode}": ${detail}`);
    }
  }

  const visiting = new Set();
  const done = new Set();
  function visit(node, stack) {
    if (done.has(node)) return;
    if (visiting.has(node)) {
      const cycleStart = stack.indexOf(node);
      const cycle = [...stack.slice(cycleStart), node]
        .map((item) => item.replace('\u0000', '/'))
        .join(' -> ');
      fail(`check dependency cycle: ${cycle}`);
    }
    visiting.add(node);
    stack.push(node);
    for (const next of edges.get(node) || []) visit(next, stack);
    stack.pop();
    visiting.delete(node);
    done.add(node);
  }
  for (const node of edges.keys()) visit(node, []);
  return catalog;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) failResult(`${label} must be a non-negative integer`);
}

/**
 * Validate one check result object against the result contract.
 *
 * Only `clean` means "executed and found nothing"; `tool_missing` and `error`
 * are never a pass. Findings counts must match the listed findings so a gate
 * cannot judge a summary that disagrees with the evidence.
 */
/** Validate the findings array and count severities. */
function validateFindings(findings) {
  let errorCount = 0;
  let warningCount = 0;
  for (const [index, finding] of findings.entries()) {
    const label = `check result: findings[${index}]`;
    if (!isPlainObject(finding)) failResult(`${label} must be an object`);
    for (const key of Object.keys(finding)) {
      if (!FINDING_KEYS.includes(key)) failResult(`${label}: unknown field "${key}"`);
    }
    if (typeof finding.file !== 'string' || !finding.file) failResult(`${label}.file must be a non-empty string`);
    if (finding.severity !== 'error' && finding.severity !== 'warning') {
      failResult(`${label}.severity must be error or warning`);
    }
    if (typeof finding.message !== 'string') failResult(`${label}.message must be a string`);
    for (const key of ['line', 'column']) {
      if (key in finding && (!Number.isInteger(finding[key]) || finding[key] < 1)) {
        failResult(`${label}.${key} must be a positive integer`);
      }
    }
    if ('rule' in finding && typeof finding.rule !== 'string') failResult(`${label}.rule must be a string`);
    if (finding.severity === 'error') errorCount += 1;
    else warningCount += 1;
  }
  return { errorCount, warningCount };
}

function validateCheckResult(result, options = {}) {
  if (!isPlainObject(result)) failResult('check result must be an object');
  for (const key of Object.keys(result)) {
    if (!RESULT_KEYS.includes(key)) failResult(`check result: unknown field "${key}"`);
  }
  for (const key of REQUIRED_RESULT_KEYS) {
    if (!(key in result)) failResult(`check result: missing field "${key}"`);
  }
  if (typeof result.check !== 'string' || !result.check) failResult('check result: check must be a non-empty string');
  if (!CHECK_MODES.includes(result.mode)) failResult(`check result: mode must be ${CHECK_MODES.join(' or ')}`);
  if (!RESULT_STATUSES.includes(result.status)) {
    failResult(`check result: status must be one of ${RESULT_STATUSES.join('|')}`);
  }
  if (options.check !== undefined && result.check !== options.check) {
    failResult(`check result: check "${result.check}" does not match expected "${options.check}"`);
  }
  if (options.mode !== undefined && result.mode !== options.mode) {
    failResult(`check result: mode "${result.mode}" does not match expected "${options.mode}"`);
  }
  assertNonNegativeInteger(result.errors, 'check result: errors');
  assertNonNegativeInteger(result.warnings, 'check result: warnings');
  if (!Array.isArray(result.findings)) failResult('check result: findings must be an array');
  const { errorCount, warningCount } = validateFindings(result.findings);
  if (result.errors !== errorCount) failResult('check result: errors does not match error findings');
  if (result.warnings !== warningCount) failResult('check result: warnings does not match warning findings');
  if (result.status === 'clean' && errorCount + warningCount > 0) {
    failResult('check result: clean status cannot carry findings');
  }
  if (result.status === 'findings' && errorCount + warningCount === 0) {
    failResult('check result: findings status requires at least one finding');
  }
  if (typeof result.duration_ms !== 'number' || !Number.isFinite(result.duration_ms) || result.duration_ms < 0) {
    failResult('check result: duration_ms must be a non-negative finite number');
  }
  if (typeof result.detail !== 'string') failResult('check result: detail must be a string');
  if ('metrics' in result) {
    if (!isPlainObject(result.metrics)) failResult('check result: metrics must be an object');
    for (const [name, value] of Object.entries(result.metrics)) {
      if (typeof name !== 'string' || !name) failResult('check result: metrics metric names must be non-empty strings');
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        failResult(`check result: metrics.${name} must be a finite number`);
      }
    }
  }
  return result;
}

module.exports = {
  CHECK_MODES,
  CONSUMES_MODES,
  DEFAULT_CHECK_CATALOG,
  RESULT_STATUSES,
  CheckCatalogError,
  CheckResultError,
  canonicalize,
  getCheckModes,
  getDefaultCheckModes,
  validateCheckCatalog,
  validateCheckResult,
};
