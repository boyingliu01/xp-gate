'use strict';

/**
 * Baseline lifecycle for Boy Scout policy (explicit command only).
 *
 * The gate policy layer reads a baseline snapshot once per run and never writes.
 * This module is the explicit update path: `xp-gate baseline ...` (wired later)
 * calls it to rewrite the baseline from a result set.
 *
 * @test REQ-CHECK-BASELINE
 * @intent Baselines must be updated deliberately, not by a check run, and the
 *         schema must record per-check counts so a gate combining several checks
 *         compares each check against its own baseline rather than mixing them.
 */

const fs = require('node:fs');
const { contextualError } = require('./io-error');

class CheckBaselineError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckBaselineError';
  }
}

function fail(message) {
  throw new CheckBaselineError(message);
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * Count warnings per check and per file from check results.
 *
 * @param {Record<string, {check: string, findings: Array<{file: string, severity: string}>}>} results
 * @returns {{version: 1, checks: Record<string, Record<string, number>>}}
 */
function buildBaselineFromResults(results) {
  if (!isPlainObject(results)) fail('results must be an object keyed by check/mode');
  const checks = {};
  for (const [key, result] of Object.entries(results)) {
    if (!isPlainObject(result)) fail(`result for ${key} must be an object`);
    const checkId = result.check;
    if (typeof checkId !== 'string' || !checkId) fail(`result for ${key} has no check id`);
    if (!Array.isArray(result.findings)) fail(`result for ${key} has no findings array`);
    const counts = checks[checkId] || {};
    for (const finding of result.findings) {
      if (!finding || finding.severity !== 'warning') continue;
      if (typeof finding.file !== 'string' || !finding.file) fail(`warning in ${key} has no file`);
      counts[finding.file] = (counts[finding.file] || 0) + 1;
    }
    checks[checkId] = counts;
  }
  return { version: 1, checks };
}

/**
 * Write the baseline atomically (same-directory temp file + rename).
 */
function writeBaselineFile(file, baseline) {
  if (typeof file !== 'string' || !file.trim()) fail('baseline path must be a non-empty string');
  if (!isPlainObject(baseline) || baseline.version !== 1 || !isPlainObject(baseline.checks)) {
    fail('baseline must be {version: 1, checks: {...}}');
  }
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(baseline, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) { throw contextualError(`cannot write baseline ${file}`, err); }
  return baseline;
}

/**
 * Update one check's entries in an existing baseline (or start a new one).
 * Warnings recorded at 0 are removed so fixed entries disappear.
 */
function updateBaselineForCheck(baseline, checkId, countsByFile) {
  if (typeof checkId !== 'string' || !checkId) fail('check id must be a non-empty string');
  if (!isPlainObject(countsByFile)) fail('countsByFile must be an object');
  const next = isPlainObject(baseline) && baseline.version === 1 && isPlainObject(baseline.checks)
    ? JSON.parse(JSON.stringify(baseline))
    : { version: 1, checks: {} };
  const filtered = {};
  for (const [file, count] of Object.entries(countsByFile)) {
    if (!Number.isInteger(count) || count < 0) fail(`count for ${file} must be a non-negative integer`);
    if (count > 0) filtered[file] = count;
  }
  if (Object.keys(filtered).length === 0) delete next.checks[checkId];
  else next.checks[checkId] = filtered;
  return next;
}

module.exports = {
  CheckBaselineError,
  buildBaselineFromResults,
  updateBaselineForCheck,
  writeBaselineFile,
};
