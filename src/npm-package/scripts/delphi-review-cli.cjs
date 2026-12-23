'use strict';
/**
 * Three-seat Delphi review orchestration (#796 AC-1/2/3).
 *
 * The single-seat runner (`delphi-external-review.cjs`) already calls one
 * expert and emits one JSON verdict. This module is the missing ORCHESTRATOR:
 * it loops seats × rounds, aggregates verdicts against the consensus threshold,
 * checks resolved-model distinctness, and writes the two output artifacts.
 *
 * The pure functions (aggregateVerdicts, buildReviewReport) are importable
 * without triggering main() (AC-6). The I/O is isolated in runDelphiReview with
 * an injectable seat runner so tests never call a real model.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  parseReviewArgs,
  validateConsensusStrict,
  checkDistinctResolvedModels,
  REVIEW_ROLES,
} = require('./delphi-review-args.cjs');
const { readConfig, globalConfigPath } = require('./delphi-config-read.cjs');

const DEFAULT_WATCHDOG_MS = 120000;
const RUNNER = path.join(__dirname, 'delphi-external-review.cjs');

/**
 * Aggregate seat verdicts into a consensus verdict (pure).
 * A seat with an error / no verdict is NOT counted as APPROVED — it is an
 * error vote (AC-2), which can only lower the approval ratio.
 */
function isApprovedVote(r, mode = 'design') {
  return isApprovedVoteForMode(r, mode);
}

/**
 * Whether one seat counts as approving in this mode.
 *
 * A REQUEST_CHANGES with only non-blocking findings is a request for
 * improvement, not a denial. Design/requirements block only on Critical;
 * code-walkthrough blocks on Major and Critical. A refusal naming no findings
 * at all stays blocking.
 */
function hasItem(r, field) {
  return Array.isArray(r[field]) && r[field].length > 0;
}

function isVotingVerdict(r) {
  return Boolean(r && !r.error && r.verdict && r.verdict !== 'REJECTED');
}

function hasBlockingConcerns(r, mode) {
  if (hasItem(r, 'critical_issues')) return true;
  return mode === 'code-walkthrough' && hasItem(r, 'major_concerns');
}

function isApprovedVoteForMode(r, mode) {
  if (!isVotingVerdict(r)) return false;
  if (r.verdict === 'APPROVED') return true;
  if (r.verdict !== 'REQUEST_CHANGES') return false;
  const fields = ['critical_issues', 'major_concerns', 'minor_concerns'];
  return fields.some((field) => hasItem(r, field)) && !hasBlockingConcerns(r, mode);
}

function isErrorVote(r) {
  return !r || Boolean(r.error) || !r.verdict;
}

function aggregateVerdicts(results, thresholdPercent, mode = 'design') {
  const list = Array.isArray(results) ? results : [];
  const approved = list.filter((r) => isApprovedVote(r, mode)).length;
  const errors = list.filter(isErrorVote).length;
  const total = list.length;
  const percent = total === 0 ? 0 : (approved / total) * 100;
  return {
    total,
    approved,
    errors,
    percent,
    threshold: thresholdPercent,
    consensus: total > 0 && errors === 0 && percent >= thresholdPercent,
  };
}

/** Safe field read with a default (pure). */
function field(r, key, fallback) {
  return (r && r[key]) || fallback;
}

/** One seat's verdict label (pure). */
function verdictLabel(r) {
  return r && r.error ? 'ERROR' : field(r, 'verdict', 'UNKNOWN');
}

/** One seat's report row (pure). */
function reportRow(r) {
  return `| ${field(r, 'expert_id', '?')} | ${field(r, 'expert_role', '?')} | ${verdictLabel(r)} | ${field(r, 'resolved_model', 'unverified')} |`;
}

/** One seat's summary bullet, or null when absent (pure). */
function summaryBullet(r) {
  return r && r.summary ? `- **${field(r, 'expert_role', 'seat')}**: ${r.summary}` : null;
}

/** Build the human-readable report markdown (pure). */
function buildReviewReport(subject, aggregate, results) {
  const list = Array.isArray(results) ? results : [];
  const lines = [
    '# Delphi Review Report',
    '',
    `Subject: ${subject}`,
    `Consensus: ${aggregate.consensus ? 'REACHED' : 'NOT REACHED'}`,
    `Approval: ${aggregate.approved}/${aggregate.total} (${aggregate.percent.toFixed(1)}%, threshold ${aggregate.threshold}%)`,
    '',
    '| Seat | Role | Verdict | Resolved model |',
    '| --- | --- | --- | --- |',
    ...list.map(reportRow),
    '',
    '## Summaries',
    '',
    ...list.map(summaryBullet).filter(Boolean),
  ];
  return lines.join('\n') + '\n';
}

/** Run one seat via the single-seat runner, with a watchdog timeout (AC-2). */
function seatError(role, message) {
  return { expert_role: role, expert_id: { architecture: 'A', technical: 'B', security: 'C' }[role], error: true, verdict: null, message };
}

function buildSeatFlags(role, round, args) {
  const flags = [
    RUNNER,
    '--expert', role,
    '--round', String(round),
    // --subject is a FILE PATH (#796 AC-1): use --input-file so the runner reads
    // the file's CONTENT, not the literal path string.
    '--input-file', args.subject,
    '--mode', args.mode,
  ];
  if (args.otherExpertsFile) flags.push('--other-experts-file', args.otherExpertsFile);
  // The runner REQUIRES --config (REQUIRED_ARGS). Resolve the global config path
  // when the caller did not pass one, so a plain `delphi review` works.
  flags.push('--config', args.config || globalConfigPath(process.env));
  if (args.profile) flags.push('--profile', args.profile);
  return flags;
}

function seatFailure(r) {
  if (r.error) return { message: r.error.message };
  if (r.status === null) return { message: 'watchdog timeout' };
  // FC-03: a nonzero exit is an error vote even when stdout holds valid JSON —
  // a failed runner must never contribute an APPROVED vote to consensus.
  if (r.status !== 0) return { message: `seat exited ${r.status}` };
  return null;
}

function defaultRunSeat(role, round, args, timeoutMs, spawn = spawnSync) {
  const flags = buildSeatFlags(role, round, args);
  const r = spawn(process.execPath, flags, { encoding: 'utf8', timeout: timeoutMs });
  const failure = seatFailure(r);
  if (failure) return seatError(role, failure.message);
  try {
    return JSON.parse(r.stdout);
  } catch {
    return seatError(role, 'malformed seat output');
  }
}

/**
 * Create a PRIVATE temp dir (0700) for inter-round verdict files. Review content
 * is sensitive: a predictable path in the shared /tmp with default mode could be
 * read by other users or collide with a pre-existing symlink. mkdtempSync uses
 * exclusive creation with mode 0700 (FC-02).
 */
function createPriorDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-prior-'));
}

/** Persist one round's verdicts into the private dir for the next round. */
function writePriorRound(dir, roundResults, round) {
  const prior = path.join(dir, `round-${round}.json`);
  try {
    fs.writeFileSync(prior, JSON.stringify(roundResults, null, 2), { mode: 0o600 });
  } catch (err) {
    throw new Error(`failed to persist prior-round verdicts: ${err.message}`);
  }
  return prior;
}

/** Best-effort cleanup of the private inter-round dir (FC-02). */
function cleanupPriorDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/** Run all seats across all rounds; returns {results, priorDir}. */
function runOneRound(args, runSeat, timeoutMs, round) {
  const roundResults = [];
  for (const role of REVIEW_ROLES) {
    roundResults.push(runSeat(role, round, args, timeoutMs));
    const distinct = checkDistinctResolvedModels(roundResults);
    if (!distinct.ok) return { roundResults, failed: true, error: distinct.error };
  }
  return { roundResults, failed: false };
}

function persistPriorRound(state, roundResults, round) {
  // Assign before the write so cleanup owns the dir even if writePriorRound throws.
  if (!state.priorDir) state.priorDir = createPriorDir();
  state.args.otherExpertsFile = writePriorRound(state.priorDir, roundResults, round);
}

function runRounds(args, runSeat, timeoutMs) {
  const state = { results: [], priorDir: null, args };
  try {
    for (let round = 1; round <= args.rounds; round += 1) {
      const { roundResults, failed, error } = runOneRound(args, runSeat, timeoutMs, round);
      if (failed) return { results: state.results.concat(roundResults), error, priorDir: state.priorDir };
      state.results.push(...roundResults);
      if (round < args.rounds) persistPriorRound(state, roundResults, round);
    }
    return { results: state.results, priorDir: state.priorDir };
  } catch (err) {
    return { results: state.results, error: err.message, priorDir: state.priorDir };
  }
}

/** Write the two output artifacts. */
function writeArtifacts(outDir, subject, aggregate, report, results) {
  try {
    fs.writeFileSync(path.join(outDir, 'delphi-reviewed.json'), JSON.stringify({ subject, aggregate, results }, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.md'), report);
    return null;
  } catch (err) {
    return `failed to write review artifacts: ${err.message}`;
  }
}

/** Validate config + subject before any seat runs; returns an error or null (pure). */
function isClamped(config) {
  return Boolean(config.warnings && config.warnings.includes('threshold_percent_clamped'));
}

function preflight(args, config, fileExists) {
  const strict = validateConsensusStrict(config.consensus || {});
  if (!strict.ok) return { error: strict.error, field: strict.field };
  if (isClamped(config)) return { error: 'consensus.threshold_percent was clamped; must be a number in [90, 100]', field: 'consensus.threshold_percent' };
  if (!fileExists(args.subject)) return { error: `subject file not found: ${args.subject}` };
  return { threshold: strict.value };
}

/** Finalize a completed run: persist artifacts and compute the exit verdict. */
function writeIfRequested(run, args, deps, aggregate, report) {
  if (deps.noWrite) return null;
  // AC-3: --gate-mw + design mode must NOT write the walkthrough evidence.
  return writeArtifacts(deps.outDir || process.cwd(), args.subject, aggregate, report, run.results);
}

function finalizeRun(run, args, deps, threshold) {
  if (run.error) return { exitCode: 1, error: run.error, results: run.results };
  const aggregate = aggregateVerdicts(run.results, threshold, args.mode);
  const report = buildReviewReport(args.subject, aggregate, run.results);
  const writeErr = writeIfRequested(run, args, deps, aggregate, report);
  if (writeErr) return { exitCode: 1, error: writeErr, aggregate };
  // AC-2 / AC-1: unreached consensus or any error vote -> exit 2.
  return { exitCode: aggregate.consensus ? 0 : 2, aggregate, report, results: run.results };
}

/**
 * Orchestrate a full review. `deps` allows tests to inject readConfig/runSeat.
 * Returns {exitCode, ...} rather than calling process.exit (AC-6 testability).
 */
function defaultFileExists(p) {
  return fs.existsSync(p);
}

function resolveDeps(deps, args) {
  return {
    config: deps.readConfig ? deps.readConfig(args) : readConfig(args.config, args.profile),
    fileExists: deps.fileExists || defaultFileExists,
    timeoutMs: deps.timeoutMs || DEFAULT_WATCHDOG_MS,
    runSeat: deps.runSeat || defaultRunSeat,
  };
}

function runDelphiReview(argv, deps = {}) {
  const parsed = parseReviewArgs(argv);
  if (!parsed.ok) return { exitCode: 1, error: parsed.error, field: parsed.field };
  const args = parsed.args;
  const resolved = resolveDeps(deps, args);
  const pre = preflight(args, resolved.config, resolved.fileExists);
  if (pre.error) return { exitCode: 1, error: pre.error, field: pre.field };
  const run = runRounds(args, resolved.runSeat, resolved.timeoutMs);
  try {
    return finalizeRun(run, args, deps, pre.threshold);
  } finally {
    cleanupPriorDir(run.priorDir);
  }
}

module.exports = {
  DEFAULT_WATCHDOG_MS,
  isApprovedVote,
  isApprovedVoteForMode,
  isErrorVote,
  seatFailure,
  aggregateVerdicts,
  buildReviewReport,
  defaultRunSeat,
  createPriorDir,
  writePriorRound,
  cleanupPriorDir,
  runDelphiReview,
};
