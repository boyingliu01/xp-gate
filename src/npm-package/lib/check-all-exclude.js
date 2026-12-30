'use strict';

/**
 * `--exclude` support for `xp-gate check --all`.
 *
 * Tokens may be a check id (`coverage`), a gate id/alias (`5`, `MW`), or a G-*
 * id (`G-COVERAGE`). Excluding a check removes it; excluding a gate removes
 * every check bound to it. Consumers left depending on an excluded check are
 * also dropped, each with an explicit reason so an exclusion is never silent.
 */

const { GATE_MANIFEST, buildCheckToGateIdMap } = require('./gate-manifest.js');
const { DEFAULT_CHECK_CATALOG } = require('./check-catalog.js');

const CHECK_TO_GATE = { ...GATE_MANIFEST.legacy.checkToGate };
const CHECK_TO_GATE_ID = buildCheckToGateIdMap(GATE_MANIFEST);
const SCENARIO_CHECKS = [
  ...GATE_MANIFEST.scenarios['pre-commit'],
  ...GATE_MANIFEST.scenarios['pre-push'],
];

/**
 * Resolve --exclude tokens to check ids / legacy gate ids and unknown tokens.
 * @param {string[]|null|undefined} tokens
 * @returns {{checkIds: Set<string>, gateIds: Set<string>, unknown: string[]}}
 */
function resolveExcludeTokens(tokens) {
  const { resolveAlias } = require('./gate-runner.js');
  const checkIds = new Set();
  const gateIds = new Set();
  const unknown = [];
  for (const raw of tokens || []) {
    const token = String(raw).trim();
    if (!token) continue;
    if (Object.prototype.hasOwnProperty.call(CHECK_TO_GATE, token)
      || Object.prototype.hasOwnProperty.call(DEFAULT_CHECK_CATALOG, token)) {
      checkIds.add(token);
      continue;
    }
    const manifestChecks = SCENARIO_CHECKS.filter((entry) => entry.gate === token).map((entry) => entry.check);
    if (manifestChecks.length > 0) {
      for (const check of manifestChecks) checkIds.add(check);
      continue;
    }
    const gate = resolveAlias(token);
    if (gate) { gateIds.add(String(gate)); continue; }
    const row = GATE_MANIFEST.legacy.registryRows.find((r) => (r.gates || []).includes(token));
    if (row) { gateIds.add(String(row.number)); continue; }
    unknown.push(token);
  }
  return { checkIds, gateIds, unknown };
}

/**
 * Remove excluded checks from a catalog and also drop consumers that would be
 * left depending on an excluded check. Every removal is recorded with a reason.
 * @param {object} catalog - mutated in place
 * @param {{checkIds: Set<string>, gateIds: Set<string>}} exclude
 * @returns {Array<{check:string, gate:string|null, reason:string}>}
 */
function applyExclusions(catalog, exclude) {
  const excluded = [];
  for (const checkId of Object.keys(catalog)) {
    const gateId = CHECK_TO_GATE_ID[checkId] || (CHECK_TO_GATE[checkId] ? String(CHECK_TO_GATE[checkId]) : null);
    if (exclude.checkIds.has(checkId) || (gateId && exclude.gateIds.has(gateId))) {
      excluded.push({ check: checkId, gate: gateId, reason: 'excluded by --exclude' });
      delete catalog[checkId];
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const checkId of Object.keys(catalog)) {
      const deps = (catalog[checkId].consumes || []).map((dependency) => dependency.check);
      const missingDep = deps.find((dep) => !Object.prototype.hasOwnProperty.call(catalog, dep));
      if (!missingDep) continue;
      excluded.push({
        check: checkId,
        gate: CHECK_TO_GATE_ID[checkId] || (CHECK_TO_GATE[checkId] ? String(CHECK_TO_GATE[checkId]) : null),
        reason: `requires excluded check ${missingDep}`,
      });
      delete catalog[checkId];
      changed = true;
    }
  }
  return excluded;
}

module.exports = { resolveExcludeTokens, applyExclusions };
