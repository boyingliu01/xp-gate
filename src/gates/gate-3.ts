/**
 * Gate 3: Cyclomatic Complexity Check
 * Uses lizard for source files; PSScriptAnalyzer for PowerShell projects.
 * TypeScript rewrite of githooks/adapters/gate-3.sh for cross-platform Node.js CLI.
 */
import {
  GateInput, GateOutput, isToolAvailable, runTool, recordAudit,
  filterSourceFiles, detectPowerShell, isPowerShellProject, runPowerShellTool,
} from './common';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { readGateScope, runGateCli, type GateScope } from './gate-scope';
import {
  readBaseline, hasBaselineFile, parseRatchetRows, gradeRatchet, isProductionRatchetPath,
  baselineGrowthForRoot, RATCHET_WARN_THRESHOLD, RATCHET_BLOCK_THRESHOLD,
} from './ccn-ratchet';

const CCN_THRESHOLD = RATCHET_WARN_THRESHOLD;
const GETCONF_TIMEOUT_MS = 5000;

/** SKIP for a documentation-only project: there is no code to measure. */
function skipDocumentationProject(startMs: number, messages: string[]): GateOutput {
  messages.push('⏭️  SKIPPED - Complexity (documentation project).');
  recordAudit('gate-3', 'complexity', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

/** WARN when lizard is absent: the gate degrades rather than failing, and says how to fix it. */
function warnLizardMissing(startMs: number, messages: string[]): GateOutput {
  messages.push('⚠️  WARN - lizard not installed, complexity check not performed');
  messages.push('   Install with: pip install --user lizard');
  messages.push('   Gate 3: Complexity check (WARN, tool not available)');
  recordAudit('gate-3', 'complexity', 'WARN', 0, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

/**
 * The verdict a project TYPE settles before any tool is probed.
 *
 * Documentation-only projects have no code to measure, and a PowerShell project uses
 * PSScriptAnalyzer instead of lizard. Both are decided from the language alone, which is
 * why they run before the (expensive) tool probe.
 */
function earlyVerdict(input: GateInput, startMs: number, messages: string[]): GateOutput | null {
  if (input.projectLang === 'documentation-only') return skipDocumentationProject(startMs, messages);
  if (isPowerShellProject(input.projectLang)) return runPowerShellComplexity(input, startMs, messages);
  return null;
}

export function runGate3(input: GateInput): GateOutput {
  const startMs = Date.now();
  const messages: string[] = [];

  messages.push('');
  messages.push('→ Gate 3: Cyclomatic complexity...');

  const early = earlyVerdict(input, startMs, messages);
  if (early) return early;

  // No second PowerShell check: `earlyVerdict` already returned for that project type, so
  // a branch here could never run (review technical MC-01). It read as a fallback and was
  // not one.
  return runLizardPath(input, startMs, messages, readGateScope());
}

/**
 * The default path: measure every source file with lizard.
 *
 * The `ccFiles` check precedes the tool probe deliberately -- "is there anything to
 * check?" is free and "is the tool installed?" is not (#782 ordering).
 */
function runLizardPath(
  input: GateInput,
  startMs: number,
  messages: string[],
  scope: GateScope,
): GateOutput {
  const tool = isToolAvailable('lizard', input.cwd);
  if (!tool.available) return warnLizardMissing(startMs, messages);

  const ccFiles = filterSourceFiles(input.changedFiles);
  if (ccFiles.length === 0) return skipNoSourceFiles(startMs, messages, scope);

  messages.push('Checking complexity for source files...');
  const verdict = lizardVerdict(tool, ccFiles, input.cwd ?? process.cwd());
  messages.push(...verdict.messages);
  recordAudit('gate-3', 'complexity', verdict.status, verdict.warnings, startMs);
  return { status: verdict.status, messages, exitCode: verdict.exitCode };
}

/**
 * SKIP when the run in scope carries no source lizard can read.
 *
 * The wording names the SCOPE, because the two causes need different fixes and
 * the old message described neither (#589, #909). "no source files to check"
 * read as "this project is clean", when the actual cause was usually "nothing is
 * staged": the scan had looked at the diff and not the tree the caller asked for.
 *
 * @param startMs start of the gate run
 * @param messages output buffer
 * @param scope which population was resolved
 * @returns the SKIP verdict
 */
function skipNoSourceFiles(startMs: number, messages: string[], scope: GateScope): GateOutput {
  messages.push(`⏭️  SKIPPED - Complexity (${emptyScopeReason(scope)}).`);
  recordAudit('gate-3', 'complexity', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

/**
 * Why a scope yielded nothing, in the terms that tell the reader what to do.
 *
 * A lookup, not a branch: `skipNoSourceFiles` carries a complexity baseline of
 * 1, and the #909 message rewrite tripped the ratchet the first time it was
 * written as an if/else.
 */
const EMPTY_SCOPE_REASONS: Record<GateScope, string> = {
  all: 'no tracked source files in this repository (--all already scanned the whole tree)',
  diff: 'no changed files in this run (0 staged, 0 vs HEAD) — run with `--all` to scan the whole tree',
};

/**
 * @param scope which population was resolved
 * @returns the explanation to print
 */
function emptyScopeReason(scope: GateScope): string {
  return EMPTY_SCOPE_REASONS[scope];
}

/**
 * Run lizard and build the verdict.
 *
 * CSV mode, because the verdict comes from the numbers lizard USES rather than from its
 * table formatting (#674) -- the old table parser never matched, so every run reported
 * zero warnings.
 */
type Verdict = { status: 'PASS' | 'FAIL' | 'WARN' | 'SKIP'; messages: string[]; warnings: number; exitCode: number };

function blockLine(v: { line: string }): string {
  return `   ${v.line}`;
}

/** Verdict when no production functions are in scope. */
function noProductionVerdict(): Verdict {
  return {
    status: 'SKIP',
    messages: ['⏭️  SKIPPED - Complexity: no production source functions in this change set (no_production_sources)'],
    exitCode: 0,
    warnings: 0,
  };
}

/** #1211: FAIL when the baseline grew versus HEAD, else null. */
function baselineGrowthVerdict(rawOutput: string, cwd: string): Verdict | null {
  const growth = baselineGrowthForRoot(cwd);
  if (growth.length === 0) return null;
  return {
    status: 'FAIL',
    messages: [
      rawOutput,
      '',
      `❌ BLOCKED - .ccn-baseline.json grew by ${growth.length} entr${growth.length === 1 ? 'y' : 'ies'} versus HEAD.`,
      'A baseline refresh must not launder new complexity debt; split the functions or revert the baseline change.',
      ...growth.map((g) => g.kind === 'new'
        ? `   NEW ${g.key} CCN=${g.current} (above block threshold ${RATCHET_BLOCK_THRESHOLD})`
        : `   RAISED ${g.key} CCN=${g.previous} -> ${g.current}`),
    ],
    exitCode: 1,
    warnings: growth.length,
  };
}

/** Grade against .ccn-baseline.json, or null when no baseline is present. */
function ratchetVerdict(rawOutput: string, cwd: string): Verdict | null {
  const baseline = readBaseline(cwd);
  // An empty entries map is valid under the >block-threshold baseline policy;
  // only a missing baseline file opts out of the ratchet.
  if (baseline.size === 0 && !hasBaselineFile(cwd)) return null;
  // #1211: refuse baseline growth relative to HEAD before grading the rows.
  const growthVerdict = baselineGrowthVerdict(rawOutput, cwd);
  if (growthVerdict) return growthVerdict;
  // Same population the baseline writer measures: tests, generated mirrors and
  // vendored plugin bundles are not production complexity debt. Without this a
  // changed test/mirror file was graded against an empty baseline and blocked.
  const rows = parseRatchetRows(rawOutput).filter((row) => isProductionRatchetPath(row.file));
  if (rows.length === 0) return noProductionVerdict();
  const verdicts = gradeRatchet(rows, baseline);
  const blocks = verdicts.filter((v) => v.kind === 'BLOCK');
  // #936 review AR-03: a repo that opted into the ratchet must FAIL when
  // lizard produced nothing to grade — an unverified scan is not a pass.
  if (verdicts.some((v) => v.kind === 'UNVERIFIED')) {
    return {
      status: 'FAIL',
      messages: [
        '❌ BLOCKED - lizard produced no parsable CCN row; the CCN ratchet cannot be evaluated.',
        'A repo with .ccn-baseline.json requires a successful complexity scan.',
      ],
      exitCode: 1,
      warnings: 0,
    };
  }
  if (blocks.length > 0) {
    return {
      status: 'FAIL',
      messages: [
        rawOutput,
        '',
        `❌ BLOCKED - ${blocks.length} function(s) violate the CCN ratchet (worse than recorded or above block threshold).`,
        ...blocks.map(blockLine),
      ],
      exitCode: 1,
      warnings: blocks.length,
    };
  }
  return {
    status: 'PASS',
    messages: [`✅ PASSED - Complexity within ratchet baseline (${rows.length} functions graded).`],
    exitCode: 0,
    warnings: 0,
  };
}

function lizardVerdict(
  tool: { via?: string; path?: string },
  files: string[],
  cwd: string,
): Verdict {
  const viaNpx = tool.via === 'npx';
  const { output: rawOutput, truncated, argvTooLong, oversizedPath } = runLizardCsv(
    viaNpx ? 'npx' : (tool.path as string),
    viaNpx ? ['-y', 'lizard'] : [],
    files,
    cwd,
  );
  exportRawComplexityFindings(rawOutput);
  // #936: honor .ccn-baseline.json when present, matching the shell gate's
  // ratchet so the same commit cannot PASS on commit and BLOCK under check --all.
  // Raw/policy-off inventory (check --all) must not let the baseline hide
  // existing complexity debt: skip the ratchet, keep the absolute detector
  // thresholds so every over-threshold function is reported.
  const ratcheted = process.env.XP_GATE_POLICY_MODE === 'off' ? null : ratchetVerdict(rawOutput, cwd);
  if (ratcheted !== null) return ratcheted;
  // #936 review AR-02: make the unratcheted fallback explicit — a deleted or
  // corrupt baseline must not silently weaken the gate.
  const fallback = buildComplexityVerdict(countCcnWarnings(rawOutput), rawOutput, truncated, {
    ...(argvTooLong ? { argvBytes: argvByteCount(files), argMax: platformArgMax() } : {}),
    ...(oversizedPath ? { oversizedPath } : {}),
  });
  return {
    ...fallback,
    messages: [
      'ℹ️  No .ccn-baseline.json found — grading against absolute thresholds only (ratchet not applied).',
      ...fallback.messages,
    ],
  };
}

/**
 * Raw inventory (check --all): export every over-threshold function as a
 * finding, including ones the CCN ratchet would have suppressed. Gated runs
 * keep the ratchet/verdict path and do not use this export.
 */
function exportRawComplexityFindings(rawOutput: string): void {
  if (process.env.XP_GATE_POLICY_MODE !== 'off') return;
  const file = process.env.XP_GATE_FINDINGS_FILE;
  if (!file) return;
  const findings = parseRatchetRows(rawOutput)
    .filter((row) => row.ccn > RATCHET_WARN_THRESHOLD)
    .map((row) => ({
      file: row.file,
      line: row.line > 0 ? row.line : 1,
      column: 1,
      severity: row.ccn > RATCHET_BLOCK_THRESHOLD ? 'error' : 'warning',
      rule: 'complexity.ccn',
      message: `CCN ${row.ccn} (warn ${RATCHET_WARN_THRESHOLD}, block ${RATCHET_BLOCK_THRESHOLD})`,
    }));
  try {
    writeFileSync(file, JSON.stringify(findings));
  } catch {
    /* findings export is advisory; the check verdict still decides */
  }
}

/** Linux's default per-process argument+environment ceiling. */
const ASSUMED_ARG_MAX = 2097152;

/**
 * Fraction of the platform ceiling one invocation may use.
 *
 * Not the whole of it: the limit covers argv AND the environment, and `execFileSync`
 * passes the full parent env. Half leaves room for both without measuring them, which
 * is the conservative direction — a batch that is too small costs one extra process,
 * a batch that is too large costs the entire measurement (#968).
 */
const ARGV_BUDGET_FRACTION = 0.5;

// The shell gate still uses a fixed 8000-character budget
// (`LIZARD_ARGV_BUDGET="${XP_GATE_LIZARD_ARGV_BUDGET:-8000}"` in
// githooks/gate-3.sh) rather than a fraction of the platform ceiling. The two
// are deliberately different for now: this side derives the budget so it adapts
// to a machine whose ARG_MAX is not Linux's default, and the shell side keeps a
// number that was already in the field. Unifying them is a behaviour change
// that needs its own measurement, not a drive-by edit.

/**
 * Split paths into batches whose combined argv length stays within `budget`.
 *
 * Two reasons, both load-bearing, and both already load-bearing in the shell
 * gate's `lizard_batches` -- this is the same rule, not a second opinion:
 *
 *  - Windows caps one command line at 32,767 characters.
 *  - The OUTPUT grows with the input: each CSV row carries its path twice, and
 *    the TS gate passes absolute paths, so a tree large enough produces more
 *    CSV than the buffer holds (#967). Batching keeps every single run small
 *    enough that the buffer is never the thing that decides the answer.
 *
 * A path longer than the budget still gets a batch of its own: dropping it would
 * silently skip a file, which is the failure this function exists to avoid.
 *
 * @param files tracked source paths, in scan order
 * @param budget maximum combined characters of paths per invocation
 * @returns batches, in input order, covering every file exactly once
 */
export function planLizardBatches(files: string[], budget: number): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    if (batch.length > 0 && size + file.length + 1 > budget) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.length + 1;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * The platform's argument ceiling, in bytes.
 *
 * Read from the OS rather than hardcoded: Linux allows `getconf ARG_MAX` (2 MiB on most
 * systems, but not all) and macOS allows ~1 MiB. Guessing high is how a run reaches
 * E2BIG; guessing low only costs a few extra processes.
 *
 * @returns the ceiling, or the assumed Linux default when it cannot be read
 */
/**
 * cmd.exe's command-line ceiling (#1050). `spawnSync(..., { shell: true })`
 * runs through cmd.exe on Windows, whose 8191-char limit is far below
 * CreateProcess's 32767 — and far below the Linux ARG_MAX assumption. Reporting
 * the Linux default here made lizard receive every file in one argv, fail with
 * "The command line is too long", and surface as a WARN with no parsed results.
 */
const CMD_EXE_ARG_MAX = 8191;

/** Read ARG_MAX from getconf, or null when unavailable (pure-ish probe). */
function getconfArgMax(): number | null {
  try {
    const out = spawnSync('getconf', ['ARG_MAX'], { encoding: 'utf8', timeout: GETCONF_TIMEOUT_MS });
    const value = Number.parseInt(String(out.stdout ?? '').trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    // No `getconf` (minimal images): fall through to the assumption below.
    return null;
  }
}

export function platformArgMax(platform: string = process.platform): number {
  // #1050: on Windows the shell path is cmd.exe, not a POSIX shell. `getconf`
  // is unavailable there, so the old code fell through to ASSUMED_ARG_MAX
  // (2 MiB) and never batched. Return the cmd.exe ceiling directly.
  if (platform === 'win32') return CMD_EXE_ARG_MAX;
  return getconfArgMax() ?? ASSUMED_ARG_MAX;
}

/**
 * The argv budget for one lizard invocation, in characters.
 *
 * Derived from the platform ceiling by default (#968) and overridable so a probe can
 * force a split. The previous fixed value of 8000 was safe but pathologically small for
 * a 11k-file repository (~259 processes); the ceiling-relative budget keeps the batch
 * count proportional to the tree while staying far from E2BIG.
 */
function lizardArgvBudget(): number {
  const fromEnv = Number.parseInt(process.env.XP_GATE_LIZARD_ARGV_BUDGET ?? '', 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return Math.floor(platformArgMax() * ARGV_BUDGET_FRACTION);
}

/**
 * Run lizard in CSV mode over every file and return the concatenated output plus
 * whether ANY batch was cut short.
 *
 * #953: the truncation flag has to travel with the output. Without it a run whose
 * 53 MB of CSV was clipped to 10 MB reaches the verdict as an empty parse, and the
 * gate reports "lizard produced no parsable results" -- blaming the tool for a
 * statement this repository made about its own buffer.
 *
 * #967: batched rather than one argv. Clipping is survivable only if the output is
 * small enough to read whole; a partial parse that still yields rows defeated the
 * #953 check, which only looked at the case where nothing parsed. The count is now
 * a sum over batches instead of a prefix of one oversized answer.
 *
 * #968: each batch also reports whether the kernel REFUSED to start lizard (E2BIG).
 * Without that, a batch that never ran contributes an empty string, and the verdict
 * reads the whole run as "the tool found nothing" -- measured as a 1-second exit-0
 * `WARN - lizard produced no parsable results` on an 11,364-file repository.
 */
/**
 * What one lizard invocation contributed to the run.
 *
 * `chunk` is already newline-terminated: two batches concatenated without a separator
 * would fuse the last row of one into the first row of the next, and the merged row
 * parses as a single function -- the count silently loses a violation at every boundary
 * (#967).
 */
interface BatchResult {
  chunk: string;
  truncated: boolean;
  argvTooLong: boolean;
  oversizedPath?: string;
}

/**
 * Run one batch and describe its contribution.
 *
 * Split out of `runLizardCsv` so the loop body is a single call and the accumulation
 * lives with the batch it describes. Five separate accumulators inline pushed the
 * caller past the complexity ratchet; each of them is a fact about THIS batch.
 *
 * @param cmd the lizard binary or `npx`
 * @param baseArgs flags that precede `--csv`
 * @param batch the paths for this invocation
 * @param cwd working directory
 * @returns what the batch produced, including why it produced nothing
 */
function runLizardBatch(cmd: string, baseArgs: string[], batch: string[], cwd: string | undefined): BatchResult {
  const result = runTool(cmd, [...baseArgs, '--csv', '-C', String(CCN_THRESHOLD), ...batch], { cwd });
  const raw = result.stdout + result.stderr;
  return {
    chunk: raw && !raw.endsWith('\n') ? `${raw}\n` : raw,
    truncated: result.truncated,
    argvTooLong: result.argvTooLong,
    // A path longer than the whole budget gets a batch of its own, so a one-path batch
    // that hit E2BIG names its own culprit.
    ...(result.argvTooLong && batch.length === 1 ? { oversizedPath: batch[0] } : {}),
  };
}

export function runLizardCsv(
  cmd: string,
  baseArgs: string[],
  files: string[],
  cwd: string | undefined
): { output: string; truncated: boolean; argvTooLong: boolean; oversizedPath?: string } {
  return planLizardBatches(files, lizardArgvBudget())
    .map((batch) => runLizardBatch(cmd, baseArgs, batch, cwd))
    .reduce(accumulateBatches, { output: '', truncated: false, argvTooLong: false });
}

/** What the accumulated run knows so far. */
type RunTotals = { output: string; truncated: boolean; argvTooLong: boolean; oversizedPath?: string };

/**
 * Fold one batch's result into the running totals.
 *
 * A named reducer rather than four assignments in a loop body: each of those is a
 * rule about combining batches ("any batch truncated means the run was truncated",
 * "the first named oversized path wins"), and those rules are the interesting part.
 *
 * @param totals what the previous batches contributed
 * @param batch what this batch contributed
 * @returns the combined totals
 */
function accumulateBatches(totals: RunTotals, batch: BatchResult): RunTotals {
  const oversizedPath = totals.oversizedPath ?? batch.oversizedPath;
  const combined: RunTotals = {
    output: totals.output + batch.chunk,
    truncated: totals.truncated || batch.truncated,
    argvTooLong: totals.argvTooLong || batch.argvTooLong,
  };
  if (oversizedPath) combined.oversizedPath = oversizedPath;
  return combined;
}

/**
 * The verdict when the kernel refused to start lizard because argv was too long (#968).
 *
 * This is the one failure on this path that no output handling can rescue: there is no
 * output. Measured on `ids-product` (11,364 absolute paths, 2,065,355 bytes against a
 * 2,097,152 ceiling), the run returned in 1 second, exit 0, with
 *
 *     WARN - lizard produced no parsable results; complexity not verified
 *
 * which describes the tool and not the process that never existed. The numbers belong in
 * the message for the same reason they do in the coverage gap: "2065355 of 2097152" is
 * something an operator can act on, "argv too long" is a phrase they have to go and
 * interpret.
 *
 * @param argv what the run knew about its own argument list
 * @returns WARN — never PASS, and never the "no parsable results" wording
 */
function argvTooLongVerdict(argv: ArgvEvidence): {
  status: 'WARN';
  messages: string[];
  exitCode: number;
  warnings: number;
} {
  const messages = ['⚠️  WARN - lizard could not be STARTED: the argument list exceeded the OS limit; complexity NOT verified'];
  if (argv.argvBytes !== undefined) {
    const limit = argv.argMax ?? ASSUMED_ARG_MAX;
    messages.push(`   argv this run would pass: ${argv.argvBytes.toLocaleString('en-US')} bytes; limit: ${limit.toLocaleString('en-US')} bytes`);
  }
  if (argv.oversizedPath) {
    messages.push(`   One path alone exceeds the budget: ${argv.oversizedPath} (${argv.oversizedPath.length.toLocaleString('en-US')} bytes)`);
  }
  messages.push('   Nothing was scanned, so this is not a clean result. Narrow this run with');
  messages.push('   XP_GATE_LIZARD_ARGV_BUDGET=<smaller chars>, or commit in smaller batches.');
  return { status: 'WARN', messages, exitCode: 0, warnings: 0 };
}

/**
 * The verdict when lizard's output was clipped but STILL parsed into rows (#967).
 *
 * #953 handled the clip that left nothing to parse. This handles the clip that
 * left some rows, where `analysed` is true and the unqualified "N functions" line
 * therefore reads as a complete answer. Measured on vscode: 14,113 reported
 * against 17,643 real -- 20% short, with nothing in the output saying so. A count
 * that is too low and looks exact is worse than "not verified", and it is exactly
 * the shape #953 was meant to end.
 *
 * Violations that WERE seen still block: they are real findings. Only the count
 * changes, from a total to a floor.
 *
 * @param counts what the partial parse yielded
 * @param rawOutput the CSV that was read, so the reader can see the evidence
 * @returns FAIL as a lower bound, or WARN when the partial parse saw nothing
 */
function truncatedVerdict(
  counts: { warnings: number },
  rawOutput: string,
): { status: 'FAIL' | 'WARN'; messages: string[]; exitCode: number; warnings: number } {
  if (counts.warnings > 0) {
    return {
      status: 'FAIL',
      messages: [
        rawOutput,
        '',
        `❌ BLOCKED - at least ${counts.warnings} functions with CCN > ${CCN_THRESHOLD} found.`,
        '   The count is a LOWER BOUND: lizard output was truncated, so functions past the cut',
        '   were never examined. Raise the budget to see the real total:',
        '   XP_GATE_MAX_OUTPUT_BYTES=268435456',
        `Refactor high-complexity functions to keep below ${CCN_THRESHOLD} complexity.`,
      ],
      exitCode: 1,
      warnings: counts.warnings,
    };
  }
  return {
    status: 'WARN',
    messages: [
      '⚠️  WARN - lizard output was truncated; complexity only partly verified',
      '   No violations in the part that was read, but functions past the cut were never examined.',
      '   Raise the budget to verify the rest: XP_GATE_MAX_OUTPUT_BYTES=268435456',
    ],
    exitCode: 0,
    warnings: 0,
  };
}

/**
 * Turn a CCN count into the gate's verdict and messages.
 *
 * Split from runGate3 so the three-way outcome (WARN on unparsable output, FAIL
 * on violations, PASS) is visible in one place and testable without driving
 * lizard. Notably `!analysed` must NOT fall through to PASS: a lizard that
 * produced no parsable row would otherwise report success on zero analysed
 * functions -- the same silent-success failure as #674.
 *
 * #967: `truncated` is checked BEFORE the violation branches, not nested inside
 * `!analysed`. Nested, it only ever described a total loss of output, and a
 * partial answer was graded as if it were whole.
 */
/**
 * What the run knows about its own argv when the kernel refused to start the tool.
 *
 * Separate from `counts`/`truncated` because it describes a failure BEFORE the tool
 * produced anything: there is no output to parse, and no amount of output handling
 * can rescue it (#968).
 */
export interface ArgvEvidence {
  argvBytes?: number;
  argMax?: number;
  oversizedPath?: string;
}

/** Total bytes a path list contributes to argv, counting one separator each. */
function argvByteCount(files: string[]): number {
  return files.reduce((total, file) => total + file.length + 1, 0);
}

/**
 * What Gate 3 reports. Named because three builders now produce it (two extracted
 * from `buildComplexityVerdict` to keep it within the 50-line limit), and an
 * inline return type repeated three times is three places to drift apart.
 */
export interface ComplexityVerdict {
  status: 'PASS' | 'FAIL' | 'WARN';
  messages: string[];
  exitCode: number;
  warnings: number;
}

/**
 * The buffer we kept was clipped, so no count was obtained.
 *
 * Extracted from `buildComplexityVerdict` only to keep that function inside the
 * 50-line limit the principles gate enforces. The message is the interesting part
 * and it stays where a reader of the verdict will find it (#953): the truncation
 * is a limit of OUR buffer, not of the tool, and saying so is what stops the
 * reader auditing their own configuration for a problem in ours.
 */
function notVerifiedByTruncationVerdict(): ComplexityVerdict {
  return {
    status: 'WARN',
    messages: [
      '⚠️  WARN - lizard output exceeded the buffer and was truncated; complexity NOT verified',
      '   Raise the budget for a tree this size: XP_GATE_MAX_OUTPUT_BYTES=268435456',
    ],
    exitCode: 0,
    warnings: 0,
  };
}

/**
 * The tool ran and said nothing we could parse. Distinct from the truncation case
 * above: here the tool's own output was empty or malformed, and no buffer of ours
 * was involved.
 */
function notVerifiedForNoResultsVerdict(): ComplexityVerdict {
  return {
    status: 'WARN',
    messages: ['⚠️  WARN - lizard produced no parsable results; complexity not verified'],
    exitCode: 0,
    warnings: 0,
  };
}

export function buildComplexityVerdict(
  counts: { warnings: number; analysed: boolean },
  rawOutput: string,
  truncated = false,
  argv: ArgvEvidence = {}
): ComplexityVerdict {
  if (argv.oversizedPath || argv.argvBytes !== undefined) {
    return argvTooLongVerdict(argv);
  }
  if (truncated) {
    // #953: name the real cause when we know it. "No parsable results" is true of
    // the buffer we kept and false of the tool, and the difference decides whether
    // the reader investigates their code or their configuration.
    if (!counts.analysed) return notVerifiedByTruncationVerdict();
    return truncatedVerdict(counts, rawOutput);
  }
  if (!counts.analysed) return notVerifiedForNoResultsVerdict();
  if (counts.warnings > 0) {
    return {
      status: 'FAIL',
      messages: [
        rawOutput,
        '',
        `❌ BLOCKED - ${counts.warnings} functions with CCN > ${CCN_THRESHOLD} found.`,
        `Refactor high-complexity functions to keep below ${CCN_THRESHOLD} complexity.`,
      ],
      exitCode: 1,
      warnings: counts.warnings,
    };
  }
  return {
    status: 'PASS',
    messages: [`✅ PASSED - All functions within complexity threshold (${CCN_THRESHOLD}).`],
    exitCode: 0,
    warnings: 0,
  };
}

/**
 * Count functions whose CCN exceeds the threshold from lizard's --csv output.
 *
 * Split out so the parse can be tested against literal lizard output instead of
 * by driving the tool: a parser bug here is invisible in exactly the same way
 * (#674) -- it returns "clean" and the gate reports PASS.
 *
 * `analysed` distinguishes "lizard found nothing over the threshold" from
 * "lizard produced nothing at all". Only the first is a pass.
 */
export function countCcnWarnings(csv: string): { warnings: number; analysed: boolean } {
  let warnings = 0;
  let analysed = false;
  for (const line of csv.split('\n')) {
    const columns = line.split(',');
    if (columns.length < 2) continue;
    // Location column carries ":name" style text, so only trust numeric CCN.
    if (!/^\s*\d+\s*$/.test(columns[1])) continue;
    analysed = true;
    if (parseInt(columns[1], 10) > CCN_THRESHOLD) warnings++;
  }
  return { warnings, analysed };
}

/**
 * PowerShell project complexity check using PSScriptAnalyzer.
 * Uses PSAvoid* rules as approximate complexity indicators.
 */
/** The PowerShell extensions this gate reads. */
const POWERSHELL_EXTENSIONS = ['.ps1', '.psm1'];

/** The PSScriptAnalyzer rules this gate asks for. */
const COMPLEXITY_RULES = 'PSAvoidUsingInvokeExpression,PSAvoidGlobalAliases';

/** The PowerShell sources in a change set. */
function powerShellFiles(files: string[]): string[] {
  return files.filter((f) => POWERSHELL_EXTENSIONS.some((ext) => f.endsWith(ext)));
}

/**
 * The analyzer invocation, with every path QUOTED.
 *
 * A path containing a space would otherwise end the `-Path` argument early and analyse a
 * file that does not exist -- reporting a clean run for code nobody looked at.
 */
function analyzerCommand(files: string[]): string {
  const fileList = files.map((f) => `'${f.replace(/'/g, "''")}'`).join(',');
  return `ConvertTo-Json -InputObject @(& { foreach ($f in @(${fileList})) { Invoke-ScriptAnalyzer -Path $f -IncludeRule ${COMPLEXITY_RULES} -ErrorAction SilentlyContinue } }) -Depth 8`;
}

/** SKIP when the machine has no PowerShell at all. */
function skipNoPowerShellTool(startMs: number, messages: string[]): GateOutput {
  messages.push('ℹ️  No PowerShell Clean Code / SOLID tool available');
  messages.push('⏭️  SKIPPED - Complexity (no PowerShell tool)');
  recordAudit('gate-3', 'complexity', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

/** SKIP when a change set carries no PowerShell source. */
function skipNoPowerShellFiles(startMs: number, messages: string[]): GateOutput {
  messages.push('⏭️  SKIPPED - Complexity (no PowerShell files to check).');
  recordAudit('gate-3', 'complexity', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

/**
 * WARN when the analyzer itself failed.
 *
 * WARN rather than SKIP: the tool RAN and said no, which is different from not being
 * able to run -- and a broken analyzer must not read as a clean repository.
 */
function warnAnalyzerFailed(startMs: number, messages: string[]): GateOutput {
  messages.push('⚠️  PSScriptAnalyzer check failed, skipping');
  recordAudit('gate-3', 'complexity', 'WARN', 0, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

function runPowerShellComplexity(
  input: GateInput,
  startMs: number,
  messages: string[]
): GateOutput {
  const ps = detectPowerShell();
  if (!ps.available) return skipNoPowerShellTool(startMs, messages);

  const psFiles = powerShellFiles(input.changedFiles);
  if (psFiles.length === 0) return skipNoPowerShellFiles(startMs, messages);

  messages.push('Checking PowerShell code quality via PSScriptAnalyzer...');
  const result = runPowerShellTool(ps, analyzerCommand(psFiles), { cwd: input.cwd });

  if (result.exitCode !== 0) return warnAnalyzerFailed(startMs, messages);

  return reportAnalyzerFindings(analyzerFindingCount(result.stdout), startMs, messages);
}

/**
 * How many findings the analyzer printed, or null when it printed nothing readable.
 *
 * NULL, not zero: `[]` means the analyzer ran and found nothing, while unreadable output
 * means it did not answer -- and rendering both as 0 produced "✅ PASSED - PowerShell code
 * quality check passed" on a corrupt payload. Same distinction, and the same fix, as
 * `gate-9`'s `parseAnalyzerOutput`; two gates reading the same tool must not disagree
 * about what an empty answer means.
 *
 * A non-array body is also null: a single object is not a findings list.
 */
function analyzerFindingCount(stdout: string): number | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

/** The verdict once the analyzer has produced output. */
function reportAnalyzerFindings(
  count: number | null,
  startMs: number,
  messages: string[],
): GateOutput {
  if (count === null) {
    messages.push('     ⚠️  PSScriptAnalyzer produced unreadable output, skipping');
    recordAudit('gate-3', 'complexity', 'WARN', 0, startMs);
    return { status: 'WARN', messages, exitCode: 0 };
  }
  if (count > 0) {
    messages.push(`⚠️  ${count} PSScriptAnalyzer findings (warnings only for PowerShell projects)`);
    recordAudit('gate-3', 'complexity', 'WARN', count, startMs);
    return { status: 'WARN', messages, exitCode: 0 };
  }
  messages.push('✅ PASSED - PowerShell code quality check passed.');
  recordAudit('gate-3', 'complexity', 'PASS', 0, startMs);
  return { status: 'PASS', messages, exitCode: 0 };
}

// ── CLI Entry Point ──
// #909: the entry body is shared, so the scope cannot reach three of the
// four gates again. See gate-scope.ts:runGateCli.
// #WRC: keep this AFTER every module-level const/function. The PowerShell
// constants above were declared below this call, so `--run` hit the TDZ before
// the module finished evaluating and crashed with
// "Cannot access 'POWERSHELL_EXTENSIONS' before initialization".
if (process.argv.includes('--run')) runGateCli(runGate3);
