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
function aggregateVerdicts(results, thresholdPercent) {
  const list = Array.isArray(results) ? results : [];
  const approved = list.filter(r => r && r.verdict === 'APPROVED' && !r.error).length;
  const errors = list.filter(r => !r || r.error || !r.verdict).length;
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

/** Build the human-readable report markdown (pure). */
function buildReviewReport(subject, aggregate, results) {
  const lines = [
    '# Delphi Review Report',
    '',
    `Subject: ${subject}`,
    `Consensus: ${aggregate.consensus ? 'REACHED' : 'NOT REACHED'}`,
    `Approval: ${aggregate.approved}/${aggregate.total} (${aggregate.percent.toFixed(1)}%, threshold ${aggregate.threshold}%)`,
    '',
    '| Seat | Role | Verdict | Resolved model |',
    '| --- | --- | --- | --- |',
  ];
  for (const r of (Array.isArray(results) ? results : [])) {
    const role = r && r.expert_role ? r.expert_role : '?';
    const verdict = r && r.error ? 'ERROR' : (r && r.verdict ? r.verdict : 'UNKNOWN');
    const model = r && r.resolved_model ? r.resolved_model : 'unverified';
    lines.push(`| ${r && r.expert_id ? r.expert_id : '?'} | ${role} | ${verdict} | ${model} |`);
  }
  lines.push('', '## Summaries', '');
  for (const r of (Array.isArray(results) ? results : [])) {
    if (r && r.summary) lines.push(`- **${r.expert_role || 'seat'}**: ${r.summary}`);
  }
  return lines.join('\n') + '\n';
}

/** Run one seat via the single-seat runner, with a watchdog timeout (AC-2). */
function defaultRunSeat(role, round, args, timeoutMs, spawn = spawnSync) {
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
  const r = spawn(process.execPath, flags, {
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (r.error || r.status === null) {
    // Watchdog fired (or the process could not start) -> error vote, not a hang.
    return { expert_role: role, expert_id: { architecture: 'A', technical: 'B', feasibility: 'C' }[role], error: true, verdict: null, message: r.error ? r.error.message : 'watchdog timeout' };
  }
  // FC-03: a nonzero exit is an error vote even when stdout holds valid JSON —
  // a failed runner must never contribute an APPROVED vote to consensus.
  if (r.status !== 0) {
    return { expert_role: role, expert_id: { architecture: 'A', technical: 'B', feasibility: 'C' }[role], error: true, verdict: null, message: `seat exited ${r.status}` };
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { expert_role: role, expert_id: { architecture: 'A', technical: 'B', feasibility: 'C' }[role], error: true, verdict: null, message: 'malformed seat output' };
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
function runRounds(args, runSeat, timeoutMs) {
  const results = [];
  let priorDir = null;
  try {
    for (let round = 1; round <= args.rounds; round += 1) {
      const roundResults = [];
      for (const role of REVIEW_ROLES) {
        roundResults.push(runSeat(role, round, args, timeoutMs));
        const distinct = checkDistinctResolvedModels(roundResults);
        if (!distinct.ok) return { results: results.concat(roundResults), error: distinct.error, priorDir };
      }
      results.push(...roundResults);
      if (round < args.rounds) {
        if (!priorDir) priorDir = createPriorDir();
        args.otherExpertsFile = writePriorRound(priorDir, roundResults, round);
      }
    }
    return { results, priorDir };
  } catch (err) {
    return { results, error: err.message, priorDir };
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

/**
 * Orchestrate a full review. `deps` allows tests to inject readConfig/runSeat.
 * Returns {exitCode, ...} rather than calling process.exit (AC-6 testability).
 */
function runDelphiReview(argv, deps = {}) {
  const parsed = parseReviewArgs(argv);
  if (!parsed.ok) return { exitCode: 1, error: parsed.error, field: parsed.field };
  const args = parsed.args;

  const config = deps.readConfig ? deps.readConfig(args) : readConfig(args.config, args.profile);
  const strict = validateConsensusStrict(config.consensus || {});
  if (!strict.ok) return { exitCode: 1, error: strict.error, field: strict.field };
  // AC-4: readConfig silently CLAMPS an invalid threshold to 90 and records a
  // warning. Strict mode must FAIL instead of accepting the clamped value.
  if (config.warnings && config.warnings.includes('threshold_percent_clamped')) {
    return { exitCode: 1, error: 'consensus.threshold_percent was clamped; must be a number in [90, 100]', field: 'consensus.threshold_percent' };
  }

  // Fail fast on a missing subject file (before spawning any seats). Injectable
  // via deps.fileExists so tests can model both a real path and a symbolic id.
  const fileExists = deps.fileExists || ((p) => fs.existsSync(p));
  if (!fileExists(args.subject)) {
    return { exitCode: 1, error: `subject file not found: ${args.subject}` };
  }
  const timeoutMs = deps.timeoutMs || DEFAULT_WATCHDOG_MS;
  const runSeat = deps.runSeat || defaultRunSeat;
  const run = runRounds(args, runSeat, timeoutMs);
  try {
    if (run.error) return { exitCode: 1, error: run.error, results: run.results };
    const aggregate = aggregateVerdicts(run.results, strict.value);
    const report = buildReviewReport(args.subject, aggregate, run.results);
    if (!deps.noWrite) {
      const writeErr = writeArtifacts(deps.outDir || process.cwd(), args.subject, aggregate, report, run.results);
      // AC-3: --gate-mw + design mode must NOT write the walkthrough evidence.
      if (writeErr) return { exitCode: 1, error: writeErr, aggregate };
    }
    // AC-2 / AC-1: unreached consensus or any error vote -> exit 2.
    return { exitCode: aggregate.consensus ? 0 : 2, aggregate, report, results: run.results };
  } finally {
    cleanupPriorDir(run.priorDir);
  }
}

module.exports = {
  DEFAULT_WATCHDOG_MS,
  aggregateVerdicts,
  buildReviewReport,
  defaultRunSeat,
  createPriorDir,
  writePriorRound,
  cleanupPriorDir,
  runDelphiReview,
};
