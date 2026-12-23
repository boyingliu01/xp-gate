/**
 * Structured exception registry (指南 §16, issue #608).
 *
 * XP-Gate's escape valves (`SKIP_GATE_5A_BLOCK`, `--skip-evidence --reason`)
 * carry a reason and an audit line but have no expiry, no approver, and no
 * cross-project isolation — they can quietly become permanent backdoors. This
 * module defines a registry with the required fields and a fail-closed set of
 * red lines that can never be self-exempted.
 *
 * Pure functions; no CLI side effects except in handleExceptions.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const EXCEPTIONS_FILE = '.xp-gate/exceptions.yaml';
const DEFAULT_EXPIRING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALIDATOR_ERROR_EXIT_CODE = 3;

/**
 * Core red lines: these must never be self-exempted. Kept as a closed set so a
 * registry entry can be checked mechanically, not by reading prose (#608).
 */
const RED_LINES = Object.freeze([
  'data-egress',
  'unapproved-model',
  'ai-sole-approval',
  'audit-missing',
  'branch-protection-bypass',
]);

/** Required fields on every registered exception (指南 §16). */
const REQUIRED_FIELDS = Object.freeze([
  'id', 'rule', 'reason', 'scope', 'risk', 'approver', 'effective', 'expires',
]);

/**
 * Validate one exception entry.
 * @returns {string[]} list of problems (empty means valid)
 */
function validateException(entry) {
  const problems = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return ['entry is not an object'];
  }
  for (const field of REQUIRED_FIELDS) {
    const value = entry[field];
    if (value === undefined || value === null || value === '') problems.push(`missing ${field}`);
  }
  if (typeof entry.rule === 'string' && RED_LINES.includes(entry.rule)) {
    problems.push(`rule '${entry.rule}' is a core red line and cannot be self-exempted`);
  }
  if (entry.effective && entry.expires) {
    const from = Date.parse(entry.effective);
    const to = Date.parse(entry.expires);
    if (!Number.isFinite(from)) problems.push('effective is not a valid date');
    if (!Number.isFinite(to)) problems.push('expires is not a valid date');
    if (Number.isFinite(from) && Number.isFinite(to) && to < from) {
      problems.push('expires is before effective');
    }
  }
  return problems;
}

/**
 * Load and validate the registry at `root`.
 * @returns {{ exceptions: object[], problems: string[] }}
 */
function loadExceptions(root) {
  const file = path.join(root, EXCEPTIONS_FILE);
  let doc;
  try {
    const yaml = require('js-yaml');
    doc = yaml.load(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exceptions: [], problems: [], present: false };
    return { exceptions: [], problems: [`cannot read ${EXCEPTIONS_FILE}: ${err.message}`], present: true };
  }
  if (doc === undefined || doc === null) return { exceptions: [], problems: [], present: true };
  const list = Array.isArray(doc) ? doc : (Array.isArray(doc.exceptions) ? doc.exceptions : null);
  if (!list) return { exceptions: [], problems: [`${EXCEPTIONS_FILE} has no exception list`], present: true };
  const exceptions = [];
  const problems = [];
  const seenIds = new Set();
  list.forEach((entry, i) => {
    const entryProblems = validateException(entry);
    if (entry && typeof entry.id === 'string') {
      if (seenIds.has(entry.id)) entryProblems.push(`duplicate id '${entry.id}'`);
      seenIds.add(entry.id);
    }
    entryProblems.forEach((p) => problems.push(`exceptions[${i}]: ${p}`));
    if (entryProblems.length === 0) exceptions.push(entry);
  });
  return { exceptions, problems, present: true };
}

/**
 * Split exceptions into expired / expiring-soon / active relative to `now`.
 */
function expiryReport(exceptions, now = new Date(), expiringDays = DEFAULT_EXPIRING_DAYS) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const expired = [];
  const expiring = [];
  const active = [];
  for (const entry of exceptions) {
    const to = Date.parse(entry.expires);
    if (!Number.isFinite(to)) continue;
    if (to < nowMs) expired.push(entry);
    else if (to - nowMs <= expiringDays * DAY_MS) expiring.push(entry);
    else active.push(entry);
  }
  return { expired, expiring, active };
}

/**
 * CLI entry: report registry health.
 *
 * Exits 1 when the registry is invalid (parse error, validation problem) or
 * has EXPIRED entries — a registry with a lapsed exemption must fail CI, not
 * report success. Exits 0 for a clean/absent registry (no exceptions is a
 * valid state; `present` in the output distinguishes it from a missing file).
 */
function handleExceptions(argv = []) {
  const args = argv.slice();
  const json = args.includes('--json');
  const idx = args.indexOf('--dir');
  const root = idx >= 0 ? path.resolve(args[idx + 1] || '.') : process.cwd();
  const { exceptions, problems, present } = loadExceptions(root);
  const { expired, expiring, active } = expiryReport(exceptions);
  // --check <id>: machine check for a single registered, unexpired exception.
  // Used by the gate-5 escape-valve validator via the xp-gate CLI, avoiding
  // any githooks -> npm-package path coupling (#608 review AR-01).
  const checkIdx = args.indexOf('--check');
  if (checkIdx >= 0) {
    const id = args[checkIdx + 1];
    // Exit-code contract for the gate bridge (see exception-validator.sh):
    //   0 = registered & unexpired; 1 = not registered/expired;
    //   3 = validator error (registry unreadable/malformed).
    if (problems.length > 0) { process.exit(VALIDATOR_ERROR_EXIT_CODE); return VALIDATOR_ERROR_EXIT_CODE; }
    const entry = exceptions.find((e) => e.id === id);
    const lapsed = expired.some((e) => e.id === id);
    const verdict = entry && !lapsed ? 0 : 1;
    process.exit(verdict);
    return verdict;
  }
  if (json) {
    console.log(JSON.stringify({
      registry: EXCEPTIONS_FILE,
      present,
      count: exceptions.length,
      active: active.length,
      expiring: expiring.map((e) => e.id),
      expired: expired.map((e) => e.id),
      problems,
    }, null, 2));
  } else {
    console.log(`Exception registry (${present ? 'present' : 'absent'}): ${exceptions.length} valid entry(ies)`);
    if (expired.length) console.log(`  EXPIRED: ${expired.map((e) => e.id).join(', ')}`);
    if (expiring.length) console.log(`  EXPIRING SOON (<=${DEFAULT_EXPIRING_DAYS}d): ${expiring.map((e) => e.id).join(', ')}`);
    if (problems.length) problems.forEach((p) => console.log(`  PROBLEM: ${p}`));
  }
  // Fail closed on an invalid registry or a lapsed exemption — these are the
  // states that turn an exception into a permanent backdoor (#608).
  return (problems.length > 0 || expired.length > 0) ? 1 : 0;
}

module.exports = {
  EXCEPTIONS_FILE, RED_LINES, REQUIRED_FIELDS,
  validateException, loadExceptions, expiryReport, handleExceptions,
};
