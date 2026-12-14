/**
 * Gate 3: Cyclomatic Complexity Check
 * Uses lizard for source files; PSScriptAnalyzer for PowerShell projects.
 * TypeScript rewrite of githooks/adapters/gate-3.sh for cross-platform Node.js CLI.
 */
import {
  GateInput, GateOutput, isToolAvailable, runTool, recordAudit,
  filterSourceFiles, detectPowerShell, isPowerShellProject, runPowerShellTool,
} from './common';
import { readGateScope, runGateCli, type GateScope } from './gate-scope';

const CCN_THRESHOLD = 5;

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
function lizardVerdict(
  tool: { via?: string; path?: string },
  files: string[],
  cwd: string,
): { status: 'PASS' | 'FAIL' | 'WARN'; messages: string[]; warnings: number; exitCode: number } {
  return measureAndJudge(tool, files, cwd);
}

/**
 * Measure, then judge.
 *
 * #967: a partially measured run must not produce an EXACT-looking number, and batching
 * makes that case more likely rather than less: most batches succeed while one file is
 * unmeasurable, so `analysed` is true and `warnings` is a floor, not a total. That mixed
 * case is why the truncation check cannot live only inside `buildComplexityVerdict`'s
 * "nothing parsed" branch -- here it is consulted unconditionally.
 */
function measureAndJudge(
  tool: { via?: string; path?: string },
  files: string[],
  cwd: string,
): { status: 'PASS' | 'FAIL' | 'WARN'; messages: string[]; warnings: number; exitCode: number } {
  const viaNpx = tool.via === 'npx';
  const { output: rawOutput, truncated } = runLizardCsv(
    viaNpx ? 'npx' : (tool.path as string),
    viaNpx ? ['-y', 'lizard'] : [],
    files,
    cwd,
  );
  const counts = countCcnWarnings(rawOutput);
  if (truncated) return partialVerdict(counts.warnings);
  return buildComplexityVerdict(counts, rawOutput, false);
}

/** The verdict for "part of the tree could not be measured": a floor, never a total. */
function partialVerdict(warnings: number): { status: 'WARN'; messages: string[]; warnings: number; exitCode: number } {
  return {
    status: 'WARN',
    messages: [
      '⚠️  WARN - complexity NOT verified: part of the tree could not be measured',
      `   Measured at least ${warnings} function(s) above CCN ${CCN_THRESHOLD}; the real count is higher.`,
      '   Re-run with a smaller tree or a larger XP_GATE_MAX_OUTPUT_BYTES.',
    ],
    exitCode: 0,
    warnings,
  };
}

/**
 * Run lizard in CSV mode and return its raw output plus whether it was cut short.
 *
 * #953: the truncation flag has to travel with the output. Without it a run whose
 * 53 MB of CSV was clipped to 10 MB reaches the verdict as an empty parse, and the
 * gate reports "lizard produced no parsable results" -- blaming the tool for a
 * statement this repository made about its own buffer.
 */
/** Files per lizard invocation (#953/#967). Keeps one call's CSV far inside the buffer. */
const LIZARD_BATCH_FILES = 500;

/**
 * Maximum split depth for a batch that still overflows.
 *
 * ceil(log2(500)) = 9, which is the depth at which halving reaches a single file; the cap
 * is that number plus one so a boundary case cannot be cut short, and no further: the
 * retries are sequential halves of ONE batch, so the cost is at most 2 x batch size calls
 * (1000 for a batch that is entirely unmeasurable), not the 2^depth fan-out that a
 * branching-retry reading suggests. There is no concurrency and therefore no herd.
 */
const LIZARD_MAX_SPLIT_DEPTH = 10;

/**
 * Hard cap on lizard invocations for one gate run.
 *
 * Halving is sequential and bounded by the batch size, but "bounded" is not "cheap": a
 * batch in which every file overflows costs 2 x 500 calls. This cap makes the gate's
 * worst-case latency a number rather than a function of the repository, and the verdict
 * says the run was cut short instead of quietly finishing.
 */
const LIZARD_MAX_INVOCATIONS = 400;

/**
 * Run lizard in CSV mode over the whole list, in batches.
 *
 * #967: one invocation over an 11k-file tree emits more than the 64MB buffer when the
 * paths are absolute (each CSV row repeats the path twice), and a truncated run that
 * still parses SOME rows was reported as an exact count -- 14,113 instead of 17,643 on
 * `vscode`, with nothing in the output saying it was partial. Batching removes the
 * truncation instead of raising the ceiling past it: each call measures ~2MB.
 *
 * `gate-3.sh` has batched since it was written (`lizard_batches`); the TS side never
 * did, which is the same shell/TS drift that produced #909, #926 and #953.
 *
 * A batch that still overflows is split in half and retried, because output size tracks
 * the number of FUNCTIONS per file, which no path-based chunking can predict. A single
 * file that cannot fit is reported as truncated, never silently dropped.
 */
function runLizardCsv(
  cmd: string,
  baseArgs: string[],
  files: string[],
  cwd: string | undefined
): { output: string; truncated: boolean } {
  return measureAllBatches(cmd, baseArgs, files, cwd);
}

/** CSV accumulates here so a batch that is split can append in order. */
interface LizardAccumulator {
  parts: string[];
  truncated: boolean;
  /** Invocations spent so far, so the run's worst case is a number. */
  calls: number;
}

/**
 * Measure the whole file list in batches and concatenate the CSV.
 *
 * #967: one invocation over an 11k-file tree exceeds the buffer when the paths are
 * absolute (each CSV row repeats the path twice), and a truncated run that still parsed
 * SOME rows was reported as an exact count -- 14,113 instead of 17,643 on `vscode`, with
 * nothing in the output saying it was partial. Batching removes the truncation instead of
 * raising the ceiling past it: each call measures ~2MB.
 *
 * `gate-3.sh` has batched since it was written (`lizard_batches`); the TS side never did,
 * which is the same shell/TS drift that produced #909, #926 and #953.
 */
function measureAllBatches(
  cmd: string,
  baseArgs: string[],
  files: string[],
  cwd: string | undefined
): { output: string; truncated: boolean } {
  const acc: LizardAccumulator = { parts: [], truncated: false, calls: 0 };
  for (let i = 0; i < files.length; i += LIZARD_BATCH_FILES) {
    if (acc.calls >= LIZARD_MAX_INVOCATIONS) {
      acc.truncated = true;
      break;
    }
    measureBatch(acc, cmd, baseArgs, files.slice(i, i + LIZARD_BATCH_FILES), cwd, 0);
  }
  return { output: acc.parts.join('\n'), truncated: acc.truncated };
}

/**
 * Measure one batch, splitting it when the buffer still cuts it.
 *
 * Output size tracks the number of FUNCTIONS per file, which no path-based chunking can
 * predict (one minified bundle holds thousands), so the split is driven by the truncation
 * itself. The floor is a single file; `LIZARD_MAX_SPLIT_DEPTH` keeps that bound a
 * contract even if `LIZARD_BATCH_FILES` is ever raised.
 */
function measureBatch(
  acc: LizardAccumulator,
  cmd: string,
  baseArgs: string[],
  batch: string[],
  cwd: string | undefined,
  depth: number
): void {
  if (batch.length === 0) return;
  acc.calls += 1;
  const result = runTool(cmd, [...baseArgs, '--csv', '-C', String(CCN_THRESHOLD), ...batch], { cwd });
  if (result.truncated) {
    // The partial output of the truncated call is DISCARDED, not appended: this call saw
    // a prefix of the batch, and the halves re-measure the same files. Appending both
    // would count the prefix twice.
    if (batch.length === 1 || depth >= LIZARD_MAX_SPLIT_DEPTH) {
      acc.truncated = true;
      return;
    }
    const mid = Math.ceil(batch.length / 2);
    measureBatch(acc, cmd, baseArgs, batch.slice(0, mid), cwd, depth + 1);
    measureBatch(acc, cmd, baseArgs, batch.slice(mid), cwd, depth + 1);
    return;
  }
  // Trim the trailing newline so joining cannot merge the last row of one batch with the
  // first row of the next: an empty separator silently drops one function per boundary
  // (measured: 1200 files over 3 batches counted as 1198).
  acc.parts.push((result.stdout + result.stderr).replace(/\n+$/, ''));
}

/**
 * Turn a CCN count into the gate's verdict and messages.
 *
 * Split from runGate3 so the three-way outcome (WARN on unparsable output, FAIL
 * on violations, PASS) is visible in one place and testable without driving
 * lizard. Notably `!analysed` must NOT fall through to PASS: a lizard that
 * produced no parsable row would otherwise report success on zero analysed
 * functions -- the same silent-success failure as #674.
 */
export function buildComplexityVerdict(
  counts: { warnings: number; analysed: boolean },
  rawOutput: string,
  truncated = false
): { status: 'PASS' | 'FAIL' | 'WARN'; messages: string[]; exitCode: number; warnings: number } {
  if (!counts.analysed) {
    // #953: name the real cause when we know it. "No parsable results" is true of
    // the buffer we kept and false of the tool, and the difference decides whether
    // the reader investigates their code or their configuration.
    if (truncated) {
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
    return {
      status: 'WARN',
      messages: ['⚠️  WARN - lizard produced no parsable results; complexity not verified'],
      exitCode: 0,
      warnings: 0,
    };
  }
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

// ── CLI Entry Point ──
// #909: the entry body is shared, so the scope cannot reach three of the
// four gates again. See gate-scope.ts:runGateCli.
if (process.argv.includes('--run')) runGateCli(runGate3);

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
  const fileList = files.map((f) => `'${f}'`).join(',');
  return `Invoke-ScriptAnalyzer -Path ${fileList} -IncludeRule ${COMPLEXITY_RULES} `
    + '-ErrorAction SilentlyContinue | ConvertTo-Json';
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
