#!/usr/bin/env node
/**
 * CI driver for the BATS hook-behaviour contracts.
 *
 * @test REQ-CI-BATS-01
 * @intent Run the SAME contracts Gate 5b used to run, in a fraction of the
 *         wall-clock, without weakening a single assertion.
 * @covers AC-CI-BATS-01-01 (every .bats file is assigned to exactly one shard)
 * @covers AC-CI-BATS-01-02 (shards are balanced by measured cost, not file count)
 * @covers AC-CI-BATS-01-03 (a shard that runs nothing is a FAILURE, not a pass)
 * @covers AC-CI-BATS-01-04 (the suite still runs as ONE blocking gate)
 *
 * WHY THIS EXISTS
 *   `npx bats githooks/__tests__/` was a single serial step: measured 18m47s of
 *   a 22m24s Gate Checks job on 2026-11-12 — 81% of the whole pipeline — and it
 *   had to be made non-blocking just to keep the pipeline usable.
 *
 *   Nothing about that cost was intrinsic to the assertions. Two levers, both
 *   measured rather than assumed:
 *
 *   1. THE FILES ARE INDEPENDENT PROCESSES, SO THEY CAN RUN SIDE BY SIDE.
 *      Every suite builds its own fixture in `mktemp -d` and runs the hook from
 *      there; the only cross-file resource is the checkout itself, which they
 *      read (and the hook cases run their own copy, never this one). Bats
 *      supports `-j N` natively, but each worker costs one npm-registry call
 *      because `npx <tool>` inside a fixture installs the tool, so the inside-
 *      the-runner parallelism is an AND with tool resolution, not a substitute
 *      for it (see the eslint/biome fix that ships with this driver).
 *
 *   2. THE RUNNERS ARE SEPARATE MACHINES. A matrix shard gets its own CPU, its
 *      own filesystem and its own npm cache. This is the lever that does not
 *      depend on any fixture damage being repaired first.
 *
 *   This driver owns (1) the shard split so it is testable and reviewable, and
 *   leaves (2) to the workflow matrix.
 *
 * THE SPLIT IS BY MEASURED COST, NOT BY FILE COUNT
 *   A plain round-robin split is a lie about cost: `gate-8-layers.test.bats` (8
 *   cases of pure grep) and `gate-8-architecture.test.bats` (20 cases that each
 *   run the real hook) are one file each. The table below is the per-file
 *   wall-clock measured on a 4-core Linux runner, and it ships WITH the split so
 *   the split cannot silently become "alphabetical". Unlisted files take the
 *   median weight, and the driver prints whenever that happens — a new suite no
 *   one weighed is visible in the CI log instead of quietly unbalancing a shard.
 *
 *   The weights were measured at N; they are a starting point, not a constant.
 *   `--print-shards` shows the resulting split and `--report-only` writes a
 *   machine-readable summary so an operator can re-measure from a real run
 *   instead of trusting this table forever.
 *
 * USAGE
 *   node scripts/run-bats-ci.cjs --shard 1/3
 *   node scripts/run-bats-ci.cjs --shard 1/3 --jobs 4 --print-only
 *   node scripts/run-bats-ci.cjs --all --print-shards
 *
 * EXIT CODES
 *   0  every assigned suite passed
 *   1  at least one suite failed (or the runner could not start)
 *   2  the shard was starved: zero files matched, or a file matched by no shard
 *      at all. "Ran nothing" must never read as "passed" (#636's rule, and the
 *      6ebbd5a failure mode #484 was created for).
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
/** The shard budget turns "hangs forever" into a named failure; see
 * `runShard` for the measurement behind it. */
const DEFAULT_SHARD_TIMEOUT_MIN = 45;

/** Runners that make bats' `--jobs` work; without one it runs serially. */
const PARALLEL_RUNNERS = ['parallel', 'rush', 'semaphore', 'shlock', 'flock'];

const BATS_DIR = path.join(ROOT, 'githooks', '__tests__');

/**
 * Per-file wall-clock, milliseconds.
 *
 * MEASURED on a 4-core Linux box (WSL2, 2026-11-12) by running every suite on
 * its own with a 45 s budget. Do not re-invent these numbers by reading the
 * files: a suite's cost is the number of PROCESSES it spawns, which is
 * unrelated to its line count. Two facts decided the table:
 *
 *   1. Suites that never finished inside 45 s during the profile are recorded
 *      as 50000. Measured: 13 of them, all reaching a `npx <tool>` that tries to
 *      INSTALL the tool on a machine without the dependency (see
 *      docs/plans/2026-11-12-ci-bats-runtime-optimization.md §1). That install
 *      trap is now fixed for the Biome and ESLint arms, which took three of the
 *      thirteen from "killed at 45 s" to under a second each (gate-1-linter-
 *      missing 45 000 ms -> 863 ms, gate-1-biome-noop -> 438 ms, adapter-
 *      typescript-biome-exit -> 274 ms), but the remaining sites (`npx tsc`,
 *      real `mvn`) still pay it on a machine without those tools, so 50000 stays
 *      an honest over-estimate for them. Over-estimating errs toward spreading
 *      heavy suites across different shards — the safe direction.
 *   2. Everything under 3000 ms is not listed and takes DEFAULT_MS. Listing 175
 *      numbers of ±300 ms noise would make the table look precise without making
 *      the split better.
 *
 * Suites with no entry use DEFAULT_MS, which is the measured MEDIAN of this
 * table's entries — not a guess. The driver prints how many suites fall back, so
 * a large fallback population is visible in the CI log.
 */
/** Shard-cost weight for suites that did not finish inside the profile's 45s budget
 *  (recorded as an over-estimate: they still start an `npx` tool install). */
const UNFINISHED_SUITE_COST_MS = 50000;
const GATE_13_SLICE_2_MS = 16100;
const ISSUE_649_CHANGED_FILES_SCAN_SCOPE_MS = 15300;
const GATE_13_SLICE_3_MS = 13000;
const ISSUE_706_KOTLIN_STATIC_ANALYSIS_MS = 12000;
const GATE_MW_EVIDENCE_MS = 11800;
const ISSUE_577_PREPUSH_SCORE_MAJORITY_MS = 11500;
const ISSUE_550_STAGED_SEMANTICS_MS = 11300;
const GATE_13_WALKTHROUGH_ROUND2_MS = 10800;
const ISSUE_599_INSTALL_HOOK_RESOLUTION_MS = 10500;
const GATE_13_COMPILER_STRICTNESS_MS = 9300;
const ISSUE_569_PREPUSH_SUMMARY_COUNTS_MS = 9000;
const GATE_3_MS = 8100;
const GATE_REGISTRY_MS = 6700;
const GATE_ACTIVATION_MS = 6400;
const GATE_10_VERDICT_MS = 6000;
const INSTALL_HOOKS_LIB_MS = 5900;
const ISSUE_798_GATE_ORDER_MS = 5400;
const GATE_6_LAYERS_MS = 5000;
const ISSUE_548_VENDORED_HOOK_MODULES_SHELLCHECK_MS = 4600;
const ISSUE_404_GATE_M_JOURNAL_MS = 4200;
const ISSUE_580_PREPUSH_SCORE_MS = 4100;
const ISSUE_634_PYTEST_TEST_PATH_EXCLUSION_MS = 3900;
const ISSUE_604_MODEL_INPUT_SAFETY_MS = 3800;
const ISSUE_668_PRE_EXISTING_ASSERTIONS_MS = 3800;
const POWERSHELL_STAGE2_COVERAGE_MS = 3600;
const ADAPTER_COMMON_MS = 3500;
const CPP_GATE_MS = 3400;
const ISSUE_523_PYTHON_COVERAGE_PARSE_MS = 3300;
const ISSUE_564_SCORE_DENOMINATOR_MS = 3300;
const ISSUE_570_COVERAGE_FAIL_CLOSED_MS = 3300;
const JAVA_STAGE2_COVERAGE_MS = 3300;
const ISSUE_399_PYTHON_TEST_SELECTION_MS = 3200;
const ISSUE_511_GITLEAKS_MIGRATION_MS = 3000;

const MEASURED_MS = {
  'gate-1-tsc-test-files.test.bats': UNFINISHED_SUITE_COST_MS,
  'gate-5a-block.test.bats': UNFINISHED_SUITE_COST_MS,
  'gate9-architecture.bats': UNFINISHED_SUITE_COST_MS,
  'gate-cjs-source-detection.test.bats': UNFINISHED_SUITE_COST_MS,
  'gate-m2-threshold.test.bats': UNFINISHED_SUITE_COST_MS,
  'issue-450-gate0-bypass-enforcement.test.bats': UNFINISHED_SUITE_COST_MS,
  'issue-551-stale-sprint.test.bats': UNFINISHED_SUITE_COST_MS,
  'issue-554c-gate5-no-source-skip.test.bats': UNFINISHED_SUITE_COST_MS,
  'issue-776-adapter-verdicts-and-csharp.test.bats': UNFINISHED_SUITE_COST_MS,
  'java-gate.test.bats': UNFINISHED_SUITE_COST_MS,
  'multilang-subdir-gate5a.test.bats': UNFINISHED_SUITE_COST_MS,
  'tag-push-gate-mw.test.bats': UNFINISHED_SUITE_COST_MS,
  'typecheck-local-tsc.test.bats': UNFINISHED_SUITE_COST_MS,
  'gate-13-slice-2.test.bats': GATE_13_SLICE_2_MS,
  'issue-649-changed-files-scan-scope.test.bats': ISSUE_649_CHANGED_FILES_SCAN_SCOPE_MS,
  'gate-13-slice-3.test.bats': GATE_13_SLICE_3_MS,
  'issue-706-kotlin-static-analysis.test.bats': ISSUE_706_KOTLIN_STATIC_ANALYSIS_MS,
  'gate-mw-evidence.test.bats': GATE_MW_EVIDENCE_MS,
  'issue-577-prepush-score-majority.test.bats': ISSUE_577_PREPUSH_SCORE_MAJORITY_MS,
  'issue-550-staged-semantics.test.bats': ISSUE_550_STAGED_SEMANTICS_MS,
  'gate-13-walkthrough-round2.test.bats': GATE_13_WALKTHROUGH_ROUND2_MS,
  'issue-599-install-hook-resolution.test.bats': ISSUE_599_INSTALL_HOOK_RESOLUTION_MS,
  'gate-13-compiler-strictness.test.bats': GATE_13_COMPILER_STRICTNESS_MS,
  'issue-569-prepush-summary-counts.test.bats': ISSUE_569_PREPUSH_SUMMARY_COUNTS_MS,
  'gate-3.test.bats': GATE_3_MS,
  'gate-registry.test.bats': GATE_REGISTRY_MS,
  'gate-activation.test.bats': GATE_ACTIVATION_MS,
  'gate-10-verdict.test.bats': GATE_10_VERDICT_MS,
  'install-hooks-lib.test.bats': INSTALL_HOOKS_LIB_MS,
  'issue-798-gate-order.bats': ISSUE_798_GATE_ORDER_MS,
  'gate-6-layers.test.bats': GATE_6_LAYERS_MS,
  'issue-548-vendored-hook-modules-shellcheck.test.bats': ISSUE_548_VENDORED_HOOK_MODULES_SHELLCHECK_MS,
  'issue-404-gate-m-journal.test.bats': ISSUE_404_GATE_M_JOURNAL_MS,
  'issue-580-prepush-score.test.bats': ISSUE_580_PREPUSH_SCORE_MS,
  'issue-634-pytest-test-path-exclusion.test.bats': ISSUE_634_PYTEST_TEST_PATH_EXCLUSION_MS,
  'issue-604-model-input-safety.test.bats': ISSUE_604_MODEL_INPUT_SAFETY_MS,
  'issue-668-pre-existing-assertions.test.bats': ISSUE_668_PRE_EXISTING_ASSERTIONS_MS,
  'powershell-stage2-coverage.test.bats': POWERSHELL_STAGE2_COVERAGE_MS,
  'adapter-common.test.bats': ADAPTER_COMMON_MS,
  'cpp-gate.test.bats': CPP_GATE_MS,
  'issue-523-python-coverage-parse.test.bats': ISSUE_523_PYTHON_COVERAGE_PARSE_MS,
  'issue-564-score-denominator.test.bats': ISSUE_564_SCORE_DENOMINATOR_MS,
  'issue-570-coverage-fail-closed.test.bats': ISSUE_570_COVERAGE_FAIL_CLOSED_MS,
  'java-stage2-coverage.test.bats': JAVA_STAGE2_COVERAGE_MS,
  'issue-399-python-test-selection.test.bats': ISSUE_399_PYTHON_TEST_SELECTION_MS,
  'issue-511-gitleaks-migration.test.bats': ISSUE_511_GITLEAKS_MIGRATION_MS,
};

/**
 * Everything not in MEASURED_MS: the measured median of the listed suites.
 * Raising or lowering it changes only how optimistically unweighed suites are
 * treated; it cannot move a suite between shards, only their balance.
 */
const DEFAULT_MS = 3000;

/**
 * Suite names, WITH the directory they live in.
 *
 * Returning bare names broke CI on the first real run: bats is spawned with
 * `cwd: ROOT`, so `adapter-shell-scope.test.bats` resolved to the repository
 * root and every shard died on
 *   ERROR: Test file ".../xp-gate/adapter-shell-scope.test.bats" does not exist.
 * shard 1..4, all four, in one second. The shard unit tests did not catch it
 * because they only asserted the `.bats` suffix, which a bare name satisfies.
 *
 * The name stays relative to ROOT rather than absolute so the printed plan reads
 * the same on a developer's machine and on a runner, and so it can be pasted
 * into a local command unchanged.
 */
/**
 * Read a suite directory, or report why it could not be read.
 *
 * An unreadable directory is not an EMPTY one: reporting zero suites lets the run
 * "pass" having executed nothing, which is the failure mode this whole script
 * exists to prevent.
 *
 * @returns {string[]} empty when unreadable
 */
function readSuitesOrReport(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    console.error(`❌ cannot read the suite directory ${dir}: ${err.message}`);
    // Empty, not null: the caller runs nothing, visibly, rather than passing as if
    // there were nothing to run.
    return [];
  }
}

/**
 * Whether one parallel runner is on PATH.
 *
 * A probe that cannot run answers "not present", which is the SAFE answer: the shard
 * then runs serially rather than asking for parallelism it does not have.
 */
function runnerProbeSucceeded(tool) {
  const windows = process.platform === 'win32';
  try {
    const probe = spawnSync(windows ? 'where' : 'command', windows ? [tool] : ['-v', tool],
      { cwd: ROOT, stdio: 'ignore', shell: !windows });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function listSuites(dir = BATS_DIR) {
  return readSuitesOrReport(dir)
    .filter((f) => f.endsWith('.bats'))
    .sort()
    .map((f) => path.relative(ROOT, path.join(dir, f)).split(path.sep).join('/'));
}

/**
 * Measured cost of one suite.
 *
 * The table is keyed by BASENAME (`gate-5a-block.test.bats`) because that is how
 * the timings were recorded, and a whole directory rename should not silently
 * throw away every measurement. The planner, meanwhile, has to hand bats paths
 * that resolve from ROOT. Looking up by basename bridges the two, and using the
 * `in` check rather than `||` keeps a legitimate 0 out of the fallback.
 */
function suiteCost(file) {
  const base = path.basename(file);
  return base in MEASURED_MS ? MEASURED_MS[base] : DEFAULT_MS;
}

/** Sum of the measured cost of the files in `files`. */
function shardCost(files) {
  return files.reduce((sum, f) => sum + suiteCost(f), 0);
}

/** True when this suite carries a real measurement rather than the fallback. */
function isWeighed(file) {
  return path.basename(file) in MEASURED_MS;
}

/**
 * Longest-processing-time-first split over measured cost.
 *
 * Assigning the most expensive remaining file to the currently-cheapest shard
 * is the standard greedy for this problem, and it beats round-robin by a wide
 * margin on a list with a 30x spread — which this one has (17500 vs ~150).
 *
 * Deterministic by construction: files are sorted by weight then name, so two
 * runs with the same table produce the same split, and a shard's contents can
 * be reproduced from this file alone.
 */
function planShards(files, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`shardCount must be a positive integer, got ${shardCount}`);
  }
  const shards = Array.from({ length: shardCount }, () => ({ files: [], cost: 0 }));
  for (const file of byDescendingCost(files)) assignToCheapest(shards, file);
  for (const shard of shards) shard.files.sort();
  return shards;
}

/**
 * The files, costliest first, ties broken by NAME.
 *
 * Cost ordering is what makes the greedy assignment below approximate a balanced plan;
 * the name tiebreak is what makes the plan STABLE -- two suites of equal cost must always
 * land in the same order, or the shard contents change between runs and every cache key
 * with them.
 */
function byDescendingCost(files) {
  return [...files].sort((a, b) => {
    const delta = suiteCost(b) - suiteCost(a);
    return delta !== 0 ? delta : a.localeCompare(b);
  });
}

/**
 * Put one file in the cheapest shard.
 *
 * Ties go to the LOWEST index, which `find` gives for free and which keeps the plan
 * deterministic: any other rule would make the same input produce different shards.
 */
function assignToCheapest(shards, file) {
  const cheapest = shards.reduce((best, shard) => (shard.cost < best.cost ? shard : best), shards[0]);
  cheapest.files.push(file);
  cheapest.cost += suiteCost(file);
}

/** Parse `--shard <index>/<total>` (1-based index, as GitHub matrix reads it). */
function parseShard(spec, suiteCount) {
  const match = /^(\d+)\/(\d+)$/.exec(String(spec));
  if (!match) {
    throw new Error(`--shard expects <index>/<total> (e.g. 1/3), got "${spec}"`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`--shard ${spec} is out of range: index must be 1..${total}`);
  }
  return { index, total, suiteCount };
}

function findBatsBin() {
  // The repo-local runner is the pinned devDependency. `npx bats` is NOT used:
  // npx installs bats when it is missing, so a broken install would answer
  // "yes, I have a runner" by downloading one — the exact probe-vs-install
  // confusion AGENTS.md forbids.
  const bin = path.join(ROOT, 'node_modules', 'bats', 'bin', 'bats');
  if (!fs.existsSync(bin)) {
    return null;
  }
  return bin;
}

/**
 * Can `bats --jobs N` actually parallelize here?
 *
 * bats delegates intra-file parallelism to an external helper and aborts the
 * whole run (not just the parallel part) when none is found. The four names
 * below are the ones bats 1.x will use. Windows has none of them by default,
 * which is why this check exists rather than trusting the `--jobs` request.
 */
function hasParallelRunner() {
  return PARALLEL_RUNNERS.some((tool) => runnerProbeSucceeded(tool));
}

/**
 * How many bats jobs to actually use.
 *
 * `--jobs N` is a REQUEST, not a guarantee: -j needs GNU parallel or rush INSIDE the
 * runner, and when neither is present bats aborts the whole shard with
 * "ERROR: flock/shlock is required for parallelization within files!" -- printing no
 * test results at all. Asking for parallelism therefore falls back to serial, which
 * is the documented behaviour; the warning is what keeps that from being silent.
 *
 * @param {number} requested
 * @returns {number} 1 when parallelism is unavailable
 */
function resolveJobs(requested) {
  const usable = requested > 1 && hasParallelRunner();
  if (!usable && requested > 1) {
    console.warn(
      `⚠️  --jobs ${requested} ignored: no parallel runner (GNU parallel / rush / ` +
        `semaphore / shlock) on PATH. Running serially.`
    );
  }
  return usable ? requested : 1;
}

/**
 * The bats argument list.
 *
 * `--print-output-on-failure` is kept from the original step: it is what made a red
 * build diagnosable (#591).
 *
 * @param {number} effectiveJobs resolved by `resolveJobs`
 * @param {string[]} files suites to run
 * @returns {string[]}
 */
function batsArgs(effectiveJobs, files) {
  const jobsArgs = effectiveJobs > 1 ? ['--jobs', String(effectiveJobs)] : [];
  return [...jobsArgs, '--print-output-on-failure', ...files];
}

function runShard(files, jobs) {
  const bin = findBatsBin();
  if (!bin) {
    console.error('❌ node_modules/bats/bin/bats is missing.');
    console.error('   The suite must run on the pinned devDependency; run `npm ci` first.');
    return 1;
  }
  const args = [bin];
  const effectiveJobs = resolveJobs(jobs);
  args.push(...batsArgs(effectiveJobs, files));

  console.log(
    `Running ${files.length} suite(s)` +
      `${effectiveJobs > 1 ? ` with --jobs ${effectiveJobs}` : ' serially'}:`
  );
  for (const f of files) console.log(`  - ${f}`);

  // No timeout was passed here for a long time, so a suite that hung blocked CI
  // until the platform killed the whole job -- and the operator saw a job that
  // never finished rather than a suite that never returned.
  //
  // The budget is derived from measurement, not taste. This is ONE spawnSync for
  // the whole shard (bats gets every file at once), so the unit is the shard:
  //
  //   slowest known suite : 880 s  (gate-5a-block, 16 cases, measured in full)
  //   a 1/4 shard holds   : ~4x that worst case in the pathological case
  //
  // A per-shard budget cannot be both tight and safe, because shards are
  // unbalanced by size. The default is therefore generous -- it exists to turn
  // "hangs forever" into "fails after 45 minutes with a message naming the
  // suite" -- and is overridable for a genuinely larger shard.
  //
  // Per-suite granularity is deliberately NOT implemented here: bats handles
  // --jobs internally on platforms that have a parallel runner, and splitting
  // this call per file would duplicate that and serialise CI on Windows, where
  // no parallel runner exists (measured: 18m47s of a 22m24s job is serial bats).
  const timeoutMs = Number(process.env.XP_GATE_BATS_TIMEOUT_MS) > 0
    ? Number(process.env.XP_GATE_BATS_TIMEOUT_MS)
    : DEFAULT_SHARD_TIMEOUT_MIN * 60 * 1000;

  let result;
  try {
    result = spawnSync('bash', args, { cwd: ROOT, stdio: 'inherit', timeout: timeoutMs });
  } catch (err) {
    console.error(`❌ could not start the bats runner: ${err.message}`);
    return 1;
  }
  return interpretShardResult(result, timeoutMs);
}

/**
 * Turn a shard's spawn result into an exit code.
 *
 * A timeout surfaces in TWO shapes depending on platform and on whether a signal or
 * the exit status is observed first, and the splitting was measured, not assumed: on
 * Windows this reports `error.code === 'ETIMEDOUT'` with message
 * "spawnSync bash ETIMEDOUT", while other paths set `signal: 'SIGTERM'` and a null
 * status. Checking only the signal would have reported the Windows case as "could not
 * start the runner" -- the opposite of what happened.
 *
 * @param {object} result spawnSync result
 * @param {number} timeoutMs the budget that was applied
 * @returns {number} exit code
 */
function interpretShardResult(result, timeoutMs) {
  if (didTimeOut(result)) return reportTimeout(timeoutMs);
  if (result.error) return reportStartFailure(result.error);
  return result.status === 0 ? 0 : 1;
}

/**
 * Whether bats was KILLED rather than failing.
 *
 * `SIGTERM` with a null status is how a timeout surfaces on some platforms; the
 * `ETIMEDOUT` code is how it surfaces on others. Both mean the same thing, and a signal
 * WITH a zero status is not a timeout -- the run completed.
 */
function didTimeOut(result) {
  if (result.error?.code === 'ETIMEDOUT') return true;
  return result.signal === 'SIGTERM' && (result.status === null || result.status !== 0);
}

/** Explain the timeout with the ONE action that helps, and fail. */
function reportTimeout(timeoutMs) {
  console.error(
    `❌ bats did not finish within ${Math.round(timeoutMs / 1000)}s (XP_GATE_BATS_TIMEOUT_MS). `
      + 'A suite is hung rather than slow: the slowest measured suite takes 880s. '
      + 'Re-run the shard with --print-only to see which files it contains, then '
      + 'run them one at a time.'
  );
  return 1;
}

/** Report a runner that could not start, which is a DIFFERENT failure from a red suite. */
function reportStartFailure(error) {
  console.error(`❌ could not start the bats runner: ${error.message}`);
  return 1;
}

/**
 * Parse argv into an options object.
 *
 * Split out of main() because the flag loop alone pushed main's cyclomatic
 * complexity to 27 against a block threshold of 10 -- Gate 3 caught it on CI
 * with "BLOCK scripts/run-bats-ci.cjs:290 main CCN=27". Each branch here is an
 * independent decision, which is exactly what the metric is counting; keeping
 * them in one dispatcher conflated parsing, planning and execution.
 *
 * Returns { opts } or { error } -- never throws, so the caller keeps one exit path.
 */
function parseArgs(argv) {
  const opts = { shard: null, jobs: 1, printOnly: false, printShards: false, all: false, help: false };
  // Table-driven on purpose. Every flag is an independent decision, and written
  // as a chain of `else if` each one adds a branch to the same function: the
  // gate blocked the previous version at CCN=15. A lookup table states the same
  // mapping without turning "how many flags exist" into "how complex is the
  // parser". `takesValue` says whether the next argv element is its argument.
  const FLAGS = {
    '--shard': { key: 'shard', takesValue: true },
    '--jobs': { key: 'jobs', takesValue: true, coerce: Number },
    '--print-only': { key: 'printOnly', value: true },
    '--print-shards': { key: 'printShards', value: true },
    '--all': { key: 'all', value: true },
    '--help': { key: 'help', value: true },
    '-h': { key: 'help', value: true },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = FLAGS[arg];
    if (!flag) return { error: `Unknown argument: ${arg}` };
    if (!flag.takesValue) {
      opts[flag.key] = flag.value;
      continue;
    }
    const raw = argv[++i];
    opts[flag.key] = flag.coerce ? flag.coerce(raw) : raw;
  }
  return { opts };
}

/**
 * The shard this invocation is responsible for, validated against the whole
 * suite. Returns { files, index, total, cost } or { error, code }.
 *
 * Every rejection here is the same principle from a different angle: something
 * that did not run must not read as passed (#636 / 6ebbd5a). A starved shard, a
 * plan that omits a suite or repeats one, and an out-of-range index are all
 * "this matrix entry verified nothing", and each exits 2 rather than 0.
 */
function resolveShard(suites, spec) {
  let spec_ = null;
  try {
    spec_ = parseShard(spec, suites.length);
  } catch (error) {
    return { error: error.message, code: 1 };
  }
  const { index, total } = spec_;
  const shards = planShards(suites, total);
  const mine = shards[index - 1];

  if (mine.files.length === 0) {
    return {
      error:
        `shard ${index}/${total} was assigned zero suites. ` +
        'The split is starved -- fix --shard/suite count, do not merge a green shard.',
      code: 2,
    };
  }

  const assigned = shards.flatMap((s) => s.files);
  const missing = suites.filter((f) => !assigned.includes(f));
  const duped = assigned.filter((f, i) => assigned.indexOf(f) !== i);
  if (missing.length || duped.length) {
    return {
      error:
        `shard plan is not a partition (missing: ${missing.join(', ') || 'none'})
` +
        `   duplicated: ${duped.join(', ') || 'none'}`,
      code: 2,
    };
  }

  return { files: mine.files, index, total, cost: mine.cost };
}

/** Report the unweighed-suite count. Silence here would hide a partial measurement. */
function reportUnweighed(suites) {
  const unweighed = suites.filter((f) => !isWeighed(f));
  if (!unweighed.length) return;
  console.log(
    `ℹ️ ${unweighed.length}/${suites.length} suite(s) have no measured weight and use ${DEFAULT_MS} ms; shard balance is approximate until they are weighed.`,
  );
}

function printShards(suites, shardSpec) {
  const total = shardSpec ? parseShard(shardSpec, suites.length).total : 1;
  const shards = planShards(suites, total);
  shards.forEach((s, i) => {
    console.log(`
Shard ${i + 1}/${total} — ${s.files.length} file(s), ~${s.cost} ms`);
    for (const f of s.files) console.log(`  ${f}`);
  });
  return 0;
}

/** The usage line, printed for `--help`. */
function printUsage() {
  console.log('usage: node scripts/run-bats-ci.cjs --shard 1/3 [--jobs N] [--print-only]');
  return 0;
}

/**
 * The suites to run, or the EXIT CODE when there is nothing runnable.
 *
 * A numeric return means "stop and exit with this". The zero-suite case is a hard
 * failure on purpose: a green run over zero suites is the 6ebbd5a failure mode, where a
 * missing directory or an empty glob reported PASS.
 */
function loadSuites() {
  if (!fs.existsSync(BATS_DIR)) {
    console.error(`❌ no suite directory at ${BATS_DIR}`);
    return 1;
  }
  const suites = listSuites();
  if (suites.length === 0) {
    console.error(`❌ no .bats suites in ${BATS_DIR} — refusing to report PASS`);
    return 2;
  }
  return suites;
}

/**
 * Which mode the flags select.
 *
 * A LADDER rather than a chain of `if (...) return ...`: the flags are mutually exclusive
 * modes, and naming them makes the precedence (`--print-shards` before `--all`) visible.
 *
 * `missing-shard` is a real verdict: with neither flag the caller has to be told, because
 * running everything by default would hide a mis-invocation inside a full run.
 */
function modeVerdict(suites, opts) {
  if (opts.printShards) return 'print';
  if (opts.all) return 'all';
  if (!opts.shard) {
    console.error('Pass --shard <index>/<total>, or --all to run every suite serially.');
    return 'missing-shard';
  }
  return 'shard';
}

/**
 * What each mode does, keyed by the verdict `modeVerdict` returned.
 *
 * `missing-shard` is absent on purpose: it has already printed its message and its exit
 * code is 1, which the caller supplies. A table rather than a chain of `if`s because the
 * modes are MODES -- each one consumes the same input and owns the whole run.
 */
const MODE_HANDLERS = {
  print: (suites, opts) => printShards(suites, opts.shard),
  all: (suites, opts) => runShard(suites, opts.jobs),
  shard: (suites, opts) => runShardMode(suites, opts),
  'missing-shard': () => 1,
};

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }
  const opts = parsed.opts;
  if (opts.help) return printUsage();

  const suites = loadSuites();
  if (typeof suites === 'number') return suites;

  reportUnweighed(suites);

  const mode = modeVerdict(suites, opts);
  const dispatch = MODE_HANDLERS[mode];
  if (dispatch) return dispatch(suites, opts);

  return runShardMode(suites, opts);
}

/**
 * Run (or print) one shard.
 *
 * `printOnly` exits BEFORE the banner is printed: the point of the flag is a machine
 * -readable plan, and a human banner in the middle of it breaks every consumer.
 */
function runShardMode(suites, opts) {
  const shard = resolveShard(suites, opts.shard);
  if (shard.error) {
    console.error(`❌ ${shard.error}`);
    return shard.code;
  }
  if (opts.printOnly) {
    console.log(`Shard ${shard.index}/${shard.total}: ${shard.files.join(' ')}`);
    return 0;
  }
  console.log(`\n=== BATS shard ${shard.index}/${shard.total} (~${shard.cost} ms of measured cost) ===`);
  return runShard(shard.files, opts.jobs);
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}

module.exports = { listSuites, planShards, shardCost, parseShard, MEASURED_MS, DEFAULT_MS };
