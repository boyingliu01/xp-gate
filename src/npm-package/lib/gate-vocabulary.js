'use strict';

/**
 * The unified gate status vocabulary — ONE implementation (design §4.2, #928).
 *
 * Six canonical states, each with one exit code, one tally bucket, one
 * check-result status and one blocking rule. Every surface (gate exit codes,
 * status files, the check-result contract, the tally/rendering arms) derives
 * from this table instead of restating the mapping:
 *
 *   PASS         executed, clean                       exit 0   bucket passed
 *   WARN         executed, warnings only               exit 3   bucket warned
 *   BLOCK        executed, blocking findings           exit 1   bucket failed
 *   SKIP         not applicable / no change            sentinel bucket skipped
 *   NOT_CHECKED  should have been checked, tool absent exit 4   bucket notChecked
 *   ERROR        tool crashed / output unparseable     exit 2   bucket failed
 *
 * SKIP and NOT_CHECKED are distinct claims: SKIP says "nothing to do here",
 * NOT_CHECKED says "there is something to check and we could not". Neither is
 * ever rendered as PASS. ERROR is fail-closed and lands in `failed`.
 *
 * The `NOT_RUN` string sentinel is the exit-code carrier for SKIP (a process
 * cannot exit with a string); it predates this module and is preserved so
 * existing consumers stay compatible.
 */

const STATUS = Object.freeze({
  PASS: 'PASS',
  WARN: 'WARN',
  BLOCK: 'BLOCK',
  SKIP: 'SKIP',
  NOT_CHECKED: 'NOT_CHECKED',
  ERROR: 'ERROR',
});

/** The string sentinel gate runners return for a SKIP verdict. */
const SKIP_SENTINEL = 'NOT_RUN';

const TABLE = Object.freeze({
  PASS: Object.freeze({ exitCode: 0, bucket: 'passed', resultStatus: 'clean', requiresReason: false, blocking: false }),
  WARN: Object.freeze({ exitCode: 3, bucket: 'warned', resultStatus: 'findings', requiresReason: false, blocking: false }),
  BLOCK: Object.freeze({ exitCode: 1, bucket: 'failed', resultStatus: 'findings', requiresReason: true, blocking: true }),
  SKIP: Object.freeze({ exitCode: SKIP_SENTINEL, bucket: 'skipped', resultStatus: 'not_applicable', requiresReason: true, blocking: false }),
  NOT_CHECKED: Object.freeze({ exitCode: 4, bucket: 'notChecked', resultStatus: 'tool_missing', requiresReason: true, blocking: false }),
  ERROR: Object.freeze({ exitCode: 2, bucket: 'failed', resultStatus: 'error', requiresReason: true, blocking: true }),
});

/** Every canonical status, in declaration order. */
const STATUSES = Object.freeze(Object.keys(TABLE));

/** The closed set of check-result statuses, derived from the table. */
const CHECK_RESULT_STATUSES = Object.freeze([
  ...new Set(STATUSES.map((status) => TABLE[status].resultStatus)),
]);

/** Exit code -> canonical status (SKIP uses the sentinel). */
const EXIT_STATUS = {
  0: STATUS.PASS,
  3: STATUS.WARN,
  1: STATUS.BLOCK,
  4: STATUS.NOT_CHECKED,
  2: STATUS.ERROR,
  [SKIP_SENTINEL]: STATUS.SKIP,
};

/**
 * Canonical status for a gate exit code (or the SKIP sentinel).
 * An unrecognised code is fail-closed ERROR, never PASS.
 * @param {number|string} code
 * @returns {string}
 */
function statusFromExitCode(code) {
  return EXIT_STATUS[code] || STATUS.ERROR;
}

/**
 * Exit code a status should report; unknown statuses fail closed as ERROR.
 * @param {string} status
 * @returns {number|string}
 */
function exitCodeFromStatus(status) {
  const entry = TABLE[status];
  return entry ? entry.exitCode : TABLE.ERROR.exitCode;
}

/** Tally bucket field name for a status. */
function bucketFromStatus(status) {
  const entry = TABLE[status];
  return entry ? entry.bucket : 'failed';
}

/** Tally bucket field name for an exit code. */
function bucketFromExitCode(code) {
  return bucketFromStatus(statusFromExitCode(code));
}

/**
 * Check-result status for an exit code. Callers still distinguish WARN from
 * BLOCK (`findings` is shared) using `statusFromExitCode`.
 */
function resultStatusFromExitCode(code) {
  const entry = TABLE[statusFromExitCode(code)];
  return entry ? entry.resultStatus : 'error';
}

/** Only PASS is a pass: SKIP, NOT_CHECKED and ERROR never read as clean. */
function isPass(status) {
  return status === STATUS.PASS;
}

/** Whether this status must carry a reason in the report. */
function requiresReason(status) {
  return TABLE[status] ? TABLE[status].requiresReason : true;
}

/** Whether this status blocks under default policy. */
function isBlocking(status) {
  return TABLE[status] ? TABLE[status].blocking : true;
}

/**
 * Map a TS gate's status-file string to the exit code the tally consumes.
 *
 * PASS and absent status fall through to the process exit code (0); SKIP
 * carries the sentinel; NOT_CHECKED maps to its own exit code so the tally
 * counts it separately instead of folding it into skipped.
 *
 * @param {string|undefined} status
 * @returns {number|string}
 */
function verdictFromStatusFile(status) {
  if (status === undefined || status === null || status === '') return 0;
  const normalized = String(status).trim().toUpperCase();
  if (normalized === 'PASS') return 0;
  if (!TABLE[normalized]) return 0; // unknown text falls back to the exit code
  return TABLE[normalized].exitCode;
}

/**
 * Install hint for a missing tool, reusing the existing tool registry in
 * detect-deps (single source of install commands) with a generic fallback.
 * @param {string} tool
 * @returns {string}
 */
function installHintFor(tool) {
  if (!tool) return 'install the required tool';
  try {
    const { GATE_CLI_TOOLS, getToolInstallCmd } = require('./detect-deps.js');
    const entry = GATE_CLI_TOOLS.find(
      (candidate) => String(candidate.tool).toLowerCase() === String(tool).toLowerCase(),
    );
    if (entry) return getToolInstallCmd(entry, process.platform);
  } catch {
    // Tool registry unavailable: fall through to the generic hint.
  }
  return `install "${tool}" with your package manager`;
}

/**
 * A user-facing NOT_CHECKED detail naming the missing tool and how to install it.
 * @param {string} tool
 * @param {string} [reason]
 * @returns {string}
 */
function formatToolMissing(tool, reason) {
  const name = tool || 'unknown tool';
  // Not every NOT_CHECKED consumer is a missing binary: a check id such as
  // "architecture" has no install command, so do not invent one. Known tools
  // keep the actionable install hint.
  try {
    const { GATE_CLI_TOOLS } = require('./detect-deps.js');
    const knownTool = GATE_CLI_TOOLS.some(
      (candidate) => String(candidate.tool).toLowerCase() === String(name).toLowerCase(),
    );
    if (!knownTool && reason) {
      return `gate reported NOT_CHECKED (${name} could not be checked; see the gate output)`;
    }
  } catch {
    // Tool registry unavailable: keep the generic install hint below.
  }
  const base = `missing tool: ${name}; install: ${installHintFor(name)}`;
  return reason ? `${base} (${reason})` : base;
}

module.exports = {
  STATUS,
  STATUSES,
  TABLE,
  SKIP_SENTINEL,
  CHECK_RESULT_STATUSES,
  statusFromExitCode,
  exitCodeFromStatus,
  bucketFromStatus,
  bucketFromExitCode,
  resultStatusFromExitCode,
  isPass,
  isBlocking,
  requiresReason,
  verdictFromStatusFile,
  installHintFor,
  formatToolMissing,
};
