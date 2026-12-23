'use strict';

/**
 * Layer contract check: normalize tool-specific violation output into ONE
 * report structure, apply severity and baseline-ratchet rules (#690 AC-4/5/6).
 *
 * Verdict/normalization logic is pure; baseline persistence (loadBaseline/
 * saveBaseline) does file I/O and belongs at the CLI boundary. Keeping them in
 * one module makes the ratchet testable without the native tools installed.
 *
 * @module layer-contract-check
 * @covers AC-690-04, AC-690-05, AC-690-06
 */

/** Stable identity for a violation: file:line:type. Used by the ratchet baseline. */
function violationKey(v) {
  return `${v.file}:${v.line}:${v.type}`;
}

/**
 * Normalize one tool's violation list into the unified shape.
 * Accepts already-normalized objects (idempotent) and dependency-cruiser's
 * `violations` rows. Unknown shapes are ignored rather than fabricated.
 * @param {string} tool tool name (e.g. 'dependency-cruiser', 'import-linter')
 * @param {Array} rows tool-specific violation rows
 * @returns {Array<{file:string,line:number,type:string,severity:string,tool:string}>}
 */
function normalizeViolations(tool, rows, defaultSeverity = 'error') {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const from = row.from;
    const file = row.file || (typeof from === 'string' ? from : (from && from.path)) || (row.source && row.source.path) || '';
    const line = Number(row.line ?? (row.source && row.source.line) ?? (from && from.line) ?? 0) || 0;
    const rule = row.rule && typeof row.rule === 'object' ? row.rule : null;
    const type = row.type || (rule && rule.name) || row.name || (typeof row.rule === 'string' ? row.rule : '') || 'violation';
    const severityRaw = row.severity || (rule && rule.severity) || defaultSeverity;
    const severity = severityRaw === 'warn' || severityRaw === 'warning' ? 'warning' : 'error';
    if (!file) continue;
    out.push({ file, line, type, severity, tool });
  }
  return out;
}

/**
 * Parse a tool's stdout into a violation rows array. Fails closed: unparseable
 * output is an error, never a silent empty pass (AC-5 forbids false-clean).
 * @param {string} tool tool name
 * @param {string} stdout tool stdout
 * @returns {Array}
 */
/** Extract violations from a dependency-cruiser JSON document, or null if none. */
function rowsFromJson(doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (Array.isArray(doc.violations)) return doc.violations;
  if (doc.summary && Array.isArray(doc.summary.violations)) return doc.summary.violations;
  if (Array.isArray(doc.modules)) {
    const rows = [];
    for (const m of doc.modules) {
      if (!m || !Array.isArray(m.violations)) continue;
      for (const v of m.violations) rows.push({ ...v, from: v.from || (m.source ? { path: m.source } : undefined) });
    }
    return rows;
  }
  return null;
}

/** Parse lint-imports text output into violation rows. */
function rowsFromText(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(\S+\.py):(\d+):\s*(.+)$/);
    if (m) {
      const [, file, lineText, name] = m;
      rows.push({ file, line: Number(lineText), name, severity: 'error' });
    }
  }
  return rows;
}

function parseToolOutput(tool, stdout, exitCode = 0) {
  const text = String(stdout);
  try {
    const rows = rowsFromJson(JSON.parse(text));
    if (rows) return rows;
  } catch (err) {
    // Not JSON — lint-imports emits text; fall through to text parsing.
  }
  const rows = rowsFromText(text);
  if (rows.length > 0) return rows;
  // A clean lint-imports run emits success text, not empty output. Recognize
  // known clean sentinels on exit 0 so a passing project is not failed closed.
  if (exitCode === 0 && /0\s+broken|KEPT|All contracts fulfilled|no violations|0\s+violations/i.test(text)) return [];
  throw new Error(`cannot parse ${tool} output as JSON or lint-imports text`);
}

/**
 * Decide which violations block. A violation blocks only when it is error-level
 * AND not already present in the baseline (ratchet: only NEW debt blocks).
 * @param {Array} violations normalized violations
 * @param {Object<string,boolean>} baseline set of known violation keys
 * @returns {{all:Array, blocking:Array, warnings:Array, report:object}}
 */
function checkVerdict(violations, baseline = {}) {
  const all = Array.isArray(violations) ? violations : [];
  const warnings = all.filter((v) => v.severity === 'warning');
  const blocking = all.filter((v) => v.severity === 'error' && !baseline[violationKey(v)]);
  return {
    all,
    blocking,
    warnings,
    report: {
      total: all.length,
      blocking: blocking.length,
      warnings: warnings.length,
      violations: all,
    },
  };
}

/**
 * Load the ratchet baseline as a {key:true} set. Missing/unreadable file → empty.
 * @param {string} file baseline JSON path
 * @returns {Object<string,boolean>}
 */
function loadBaseline(file) {
  const fs = require('fs');
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = Array.isArray(doc.violations) ? doc.violations : (Array.isArray(doc) ? doc : []);
    const set = {};
    for (const k of keys) if (typeof k === 'string') set[k] = true;
    return set;
  } catch {
    return {};
  }
}

/**
 * Persist the current violation keys as a new baseline (ratchet re-record).
 * @param {string} file baseline JSON path
 * @param {string[]} keys violation keys
 */
function saveBaseline(file, keys) {
  const fs = require('fs');
  const list = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : [];
  try {
    fs.writeFileSync(file, JSON.stringify({ violations: [...new Set(list)].sort() }, null, 2) + '\n');
  } catch (err) {
    throw new Error(`cannot write baseline ${file}: ${err.message}`);
  }
}

module.exports = { violationKey, normalizeViolations, parseToolOutput, checkVerdict, loadBaseline, saveBaseline };
