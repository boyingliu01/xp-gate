'use strict';

/**
 * Structured report for `xp-gate check --all`.
 *
 * `check --all` is a report, never a gate: it runs every check in full mode,
 * applies no gate policy, and exits 0. This module turns the scenario
 * execution results into one stable JSON inventory (finding id / file / line /
 * column / rule / message) and the human-readable tally, both derived from
 * the unified status vocabulary.
 */

const vocabulary = require('./gate-vocabulary.js');
const { formatGateTally } = require('./check-tally.js');
const { sanitizeReport } = require('./report-sanitizer.js');

const REPORT_SCHEMA_VERSION = 2;
const BUCKET_FIELDS = Object.freeze({
  passed: 'passed',
  warned: 'warned',
  failed: 'failed',
  notChecked: 'notChecked',
  skipped: 'skipped',
});

/** Exit code for one check result, per the unified vocabulary. */
function codeForResult(result) {
  if (!result) return vocabulary.TABLE.ERROR.exitCode;
  if (result.status === 'clean') return 0;
  if (result.status === 'not_applicable') return vocabulary.TABLE.SKIP.exitCode;
  if (result.status === 'tool_missing') return vocabulary.TABLE.NOT_CHECKED.exitCode;
  if (result.status === 'findings') {
    return result.errors > 0
      ? vocabulary.TABLE.BLOCK.exitCode
      : vocabulary.TABLE.WARN.exitCode;
  }
  return vocabulary.TABLE.ERROR.exitCode;
}

/** Deterministic id for a finding, so debt inventory can diff across runs. */
function findingId(check, finding) {
  const line = Number.isInteger(finding.line) ? finding.line : 0;
  const column = Number.isInteger(finding.column) ? finding.column : 0;
  const rule = typeof finding.rule === 'string' && finding.rule ? finding.rule : 'gate';
  return `${check}:${finding.file}:${line}:${column}:${rule}:${finding.severity}`;
}

/** Serialize one finding with its stable id. */
function serializeFinding(check, finding) {
  return {
    id: findingId(check, finding),
    file: finding.file,
    line: Number.isInteger(finding.line) ? finding.line : null,
    column: Number.isInteger(finding.column) ? finding.column : null,
    rule: typeof finding.rule === 'string' && finding.rule ? finding.rule : 'gate',
    severity: finding.severity,
    message: typeof finding.message === 'string' ? finding.message : '',
  };
}

/** Gate id from either a gate object or a plain id. */
function gateIdOf(gate) {
  if (gate && typeof gate === 'object') return String(gate.id);
  return String(gate);
}

function serializeCheckEntry(check, result, gate) {
  if (!result) {
    return {
      check,
      mode: 'full',
      gate: gate || null,
      status: 'error',
      missing: true,
      errors: 0,
      warnings: 0,
      findings: [],
      detail: 'no result recorded for this check',
      duration_ms: null,
    };
  }
  return {
    check,
    mode: result.mode || 'full',
    gate: gate || null,
    status: result.status,
    missing: false,
    errors: result.errors,
    warnings: result.warnings,
    findings: (result.findings || []).map((f) => serializeFinding(check, f)),
    metrics: result.metrics ?? null,
    detail: result.detail,
    duration_ms: result.duration_ms,
  };
}

/** Bucket exit codes into the tally using the unified vocabulary. */
function tallyFromCodes(codes, notApplicableCount) {
  const tally = {
    passed: 0, failed: 0, warned: 0, notChecked: 0, skipped: 0,
    notApplicable: notApplicableCount, total: codes.length + notApplicableCount,
  };
  for (const code of codes) {
    const bucket = vocabulary.bucketFromStatus(vocabulary.statusFromExitCode(code));
    const field = BUCKET_FIELDS[bucket] || 'failed';
    tally[field] += 1;
  }
  return tally;
}

/**
 * Build the normalized `--all` report from a scenario execution.
 *
 * @param {object} input
 * @param {object} input.execution - result of runCheckScenario
 * @param {object} input.catalog - check id -> meta
 * @param {Record<string,string>} input.checkToGate - check id -> gate id
 * @param {Array<{gate:string, why:string}>} input.notApplicable
 * @param {Array<{gate:string, why:string}>} input.skipped
 * @param {Array<{check:string, gate:string|null, reason:string}>} input.excluded
 * @param {string} input.target
 * @returns {object}
 */
function buildAllReport(input) {
  const { execution, catalog, checkToGate, notApplicable, skipped, excluded, target } = input;
  const codes = [];
  const missingResults = [];
  const incompleteChecks = [];
  const checks = [];
  for (const check of Object.keys(catalog)) {
    const result = execution.results[`${check}/full`];
    if (!result) {
      missingResults.push(check);
      incompleteChecks.push({ check, status: 'missing' });
    } else if (result.status === 'error' || result.status === 'tool_missing') {
      incompleteChecks.push({ check, status: result.status });
    }
    codes.push(codeForResult(result));
    checks.push(serializeCheckEntry(check, result, checkToGate[check]));
  }
  const tally = tallyFromCodes(codes, notApplicable.length);
  // Gates that declare `full: none` never enter the catalogue. They are still
  // part of the inventory, so count them as skipped rather than dropping them
  // from the denominator.
  tally.skipped += skipped.length;
  tally.total += skipped.length;
  return sanitizeReport({
    schemaVersion: REPORT_SCHEMA_VERSION,
    scenario: 'all',
    target,
    gating: false,
    exitCode: 0,
    complete: incompleteChecks.length === 0,
    incompleteChecks,
    summary: tally,
    checks,
    notApplicable: notApplicable.map((n) => ({ gate: gateIdOf(n.gate), why: n.why })),
    skipped: skipped.map((s) => ({ gate: gateIdOf(s.gate), why: s.why })),
    excluded,
    missingResults,
  });
}

/** Print the human-readable `--all` report. */
function printAllReport(report) {
  if (report.missingResults.length > 0) {
    console.log(`[xp-gate check --all] no result recorded for: ${report.missingResults.join(', ')} (counted as errors)`);
  }
  if (report.complete === false) {
    console.log(`[xp-gate check --all] INCOMPLETE inventory: ${report.incompleteChecks.map((c) => `${c.check} (${c.status})`).join(', ')}`);
  }
  console.log(`[xp-gate check --all] ${formatGateTally(report.summary)}`);
  if (report.notApplicable.length > 0) {
    console.log(`[xp-gate check --all] not applicable here: ${report.notApplicable.map((n) => n.gate).join(', ')} (no staged diff in the full scenario)`);
  }
  if (report.summary.skipped > 0) {
    console.log(`[xp-gate check --all] did not run: ${report.skipped.map((s) => `${s.gate} (${s.why})`).join(', ') || report.summary.skipped} (see the reasons above)`);
  }
  if (report.excluded.length > 0) {
    console.log(`[xp-gate check --all] excluded by --exclude: ${report.excluded.map((e) => `${e.check} (${e.reason})`).join(', ')}`);
  }
}

module.exports = {
  REPORT_SCHEMA_VERSION,
  codeForResult,
  findingId,
  serializeFinding,
  buildAllReport,
  printAllReport,
};
