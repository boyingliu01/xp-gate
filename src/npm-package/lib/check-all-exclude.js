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

/** Resolve a non-numeric gate id/alias to its canonical G-* gate id. */
function canonicalGateIdForToken(token) {
  const lower = String(token).toLowerCase();
  for (const [gateId, gate] of Object.entries(GATE_MANIFEST.gates || {})) {
    if (gateId.toLowerCase() === lower) return gateId;
    if (Array.isArray(gate.aliases) && gate.aliases.some((alias) => String(alias).toLowerCase() === lower)) {
      return gateId;
    }
  }
  return null;
}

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
    // A canonical G-* token (or a declared alias of one gate) names exactly
    // that gate. Do this before the legacy row fallback: a row can contain
    // sibling gates (row 5 = G-COVERAGE + G-TEST), and expanding a canonical
    // token would exclude both. Pure numeric legacy row tokens still expand.
    if (!/^[0-9]+$/.test(token)) {
      const canonical = canonicalGateIdForToken(token);
      if (canonical) { gateIds.add(canonical); continue; }
    }
    const manifestChecks = SCENARIO_CHECKS.filter((entry) => entry.gate === token).map((entry) => entry.check);
    if (manifestChecks.length > 0) {
      for (const check of manifestChecks) checkIds.add(check);
      continue;
    }
    const gate = resolveAlias(token);
    if (gate) {
      const resolved = String(gate);
      const row = GATE_MANIFEST.legacy.registryRows.find(
        (r) => String(r.number) === resolved || (r.gates || []).includes(resolved),
      );
      if (row) {
        // Legacy row tokens expand to every canonical gate in that row because
        // they historically named the whole row (e.g. 5 = tests + coverage).
        for (const id of row.gates || []) if (String(id).startsWith('G-')) gateIds.add(String(id));
        gateIds.add(String(row.number));
      } else {
        gateIds.add(resolved);
      }
      continue;
    }
    const row = GATE_MANIFEST.legacy.registryRows.find((r) => (r.gates || []).includes(token));
    if (row) {
      for (const id of row.gates || []) if (String(id).startsWith('G-')) gateIds.add(String(id));
      gateIds.add(String(row.number));
      continue;
    }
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
