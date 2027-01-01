/**
 * Gate 10: Semgrep SAST Security Scan (file name predates the #677 renumber)
 * Detects security vulnerabilities in staged files.
 * For PowerShell projects: uses PSScriptAnalyzer security rules as alternative.
 * TypeScript rewrite of githooks/adapters/gate-9.sh for cross-platform Node.js CLI.
 *
 * Ordering (#782, P0-A): the change set is filtered to semgrep-supported files
 * BEFORE the tool is probed. The reverse order made a change set with nothing to
 * scan pay for `isToolAvailable('semgrep')` first — and with the old npx fallback
 * that probe could reach the registry and download semgrep — purely to then decide
 * there was no input. Measured 2026-11-09, no-input fixture: 789 ms -> 624 ms
 * (-21.0%, 12-round load-valid ABBA).
 */
import {
  GateInput, GateOutput, isToolAvailable, runTool, recordAudit,
  filterSemgrepFiles, detectPowerShell, isPowerShellProject, runPowerShellTool,
} from './common';
import path from 'node:path';
import { runGateCli } from './gate-scope';

// The semgrep ruleset, in ONE place (#640). It appears in the scan invocation and in
// two messages that tell the user which command to re-run by hand; three copies of a
// string that decides what gets scanned is a drift waiting to happen.
export const SEMGREP_RULESET = 'p/security-audit';
const SEMGREP_STDERR_TAIL_LINES = 10;
const ANALYZER_ERROR_LINES = 2;
const ANALYZER_ERROR_MAX_WIDTH = 400;

/**
 * Fixed flags every Gate 9 semgrep run carries (#640).
 *
 * `--metrics=off` is the important one. Semgrep's usage upload is pure overhead for
 * a gate: it reports statistics to the registry and contributes nothing to the
 * verdict. Measured on one file on this machine, twice each way: 11.7s / 17.2s with
 * metrics, 4.7s / 4.9s without -- a 58-72% cut on a gate whose actual scan work is
 * a fraction of a second (#640 measured 0.45s of work inside 30.8s of wall time).
 * The privacy answer is the same shape: a quality gate should not phone home about
 * the files it just read.
 *
 * `--disable-version-check` removes the second network round trip. Neither flag
 * touches the JSON on stdout, which is what carries the verdict (#518).
 */
export const SEMGREP_EXTRA_ARGS = ['--disable-version-check', '--metrics=off'] as const;

/**
 * The SKIP for a change set with nothing semgrep can read.
 *
 * The tool is never probed on this path: the input question is FREE and the tool
 * question is not, so asking the cheap one first is what keeps a docs-only commit from
 * paying for a `semgrep --version` (#782, P0-A).
 */
function skipNoSupportedFiles(startMs: number, messages: string[]): GateOutput {
  messages.push('     ⏭️  SKIPPED - SAST (no supported language files changed)');
  recordAudit('gate-9', 'sast-security', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

/**
 * How to run semgrep for this project.
 *
 * `npx` is a command line, not a path: the tool reports it as `npx semgrep`, which
 * cannot be executed as a file. Fixed overhead per run is what #640 is about -- see
 * SEMGREP_EXTRA_ARGS.
 */
export function semgrepInvocation(
  tool: { via?: string; path: string },
  files: string[],
  cwd: string = process.cwd(),
): { command: string; args: string[] } {
  const viaNpx = tool.via === 'npx';
  // #987: semgrep 1.171 ignores .semgrepignore ENTIRELY when explicit FILE
  // targets are passed. The shell gate-10 has worked around this since #543 by
  // passing each file's DIRECTORY as the target plus one --include=<basename>
  // per file; the TS path passed raw files and re-reported reviewed findings
  // under `check --all`. Mirror the shell shape: directory targets (deduped),
  // --include per basename. Root-level files target "." (the whole tree is the
  // safe side), matching gate-10.sh exactly.
  const targets: string[] = [];
  const includes = files.map((file) => {
    // #1188: `check --all` feeds absolute paths. Prepending `./` to an absolute
    // directory produced `.//home/...`, which semgrep rejects as a scanning root
    // (exit 2 -> false SKIP). Express each path relative to the cwd semgrep runs in.
    const relative = path.isAbsolute(file) ? path.relative(cwd, file) : file;
    const normalised = relative.split(path.sep).join('/');
    const slash = normalised.lastIndexOf('/');
    const dir = slash === -1 ? '.' : `./${normalised.slice(0, slash)}`;
    if (!targets.includes(dir)) targets.push(dir);
    return `--include=${normalised.slice(slash + 1)}`;
  });
  return {
    command: viaNpx ? 'npx' : tool.path,
    args: [
      ...(viaNpx ? ['-y', 'semgrep'] : []),
      'scan', `--config=${SEMGREP_RULESET}`, '--json', ...SEMGREP_EXTRA_ARGS,
      ...includes, ...targets,
    ],
  };
}

/**
 * WARN when semgrep is not installed: the gate degrades rather than failing, and the
 * message says how to install it AND how to pre-cache the rules, because a first run
 * without the cache pays that cost inside the push.
 */
function warnSemgrepMissing(startMs: number, messages: string[]): GateOutput {
  messages.push('     ⚠️  WARN - semgrep not installed — SAST scanning unavailable');
  messages.push('     Install: brew install semgrep (macOS) | pip install semgrep (Linux/Windows)');
  messages.push('     Pre-cache rules: semgrep --config=' + SEMGREP_RULESET);
  messages.push('     Gate 10: SAST Security (WARN, semgrep not installed)');
  recordAudit('gate-9', 'sast-security', 'WARN', 0, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

export function runGate9(input: GateInput): GateOutput {
  const startMs = Date.now();
  const messages: string[] = [];

  messages.push('');
  messages.push('→ Gate 10: Semgrep SAST Security Scan...');

  // PowerShell project: use PSScriptAnalyzer security rules
  if (isPowerShellProject(input.projectLang)) {
    return runPowerShellSAST(input, startMs, messages);
  }

  // Filter to semgrep-supported language files FIRST (#782, P0-A). The input
  // question is free; the tool question is not, so it must be asked second.
  // See the module header for the measurement behind this ordering.
  const semgrepFiles = filterSemgrepFiles(input.changedFiles);
  if (semgrepFiles.length === 0) return skipNoSupportedFiles(startMs, messages);

  // Standard path: semgrep
  const tool = isToolAvailable('semgrep', input.cwd);
  if (!tool.available) return warnSemgrepMissing(startMs, messages);

  const invocation = semgrepInvocation(tool, semgrepFiles, input.cwd);
  const result = runTool(invocation.command, invocation.args, { cwd: input.cwd });

  // #518 (same defect class as the bash gate-10.sh fix): the exit code does NOT
  // carry the verdict. semgrep exits 0 even with ERROR-severity findings, and
  // its exit-code semantics drift across versions/platforms. The verdict comes
  // from the JSON; the exit code only tells whether the tool itself ran.
  return parseSemgrepResults(result.stdout, result.exitCode, result.stderr, startMs, messages);
}

// #518: warnings-only vocabulary. Everything OUTSIDE this list — including
// semgrep's ERROR tier, the legacy CRITICAL/HIGH tiers, and any unknown or
// missing severity — counts as BLOCKING: a security gate must fail closed on
// tiers it does not recognize.
const NONBLOCKING_SEVERITIES = ['WARNING', 'INFO', 'MEDIUM', 'LOW'];
const MAX_DETAIL_FINDINGS = 5;
const MAX_FINDING_MESSAGE_LENGTH = 80;

/** One PSScriptAnalyzer finding, as the analyzer emits it. */
interface PowerShellFinding {
  RuleName?: string;
  ScriptName?: string;
  Line?: number;
  Message?: string;
}

interface SemgrepFinding {
  check_id?: string;
  path?: string;
  start?: { line?: number };
  extra?: { severity?: string; message?: string };
}

function pushStderrDiagnostics(messages: string[], stderr: string): void {
  if (!stderr) {
    return;
  }
  messages.push('     ── what semgrep reported ──');
  messages.push(...stderr.split('\n').slice(-SEMGREP_STDERR_TAIL_LINES).map(l => `     ${l}`));
}

function countBySeverity(results: SemgrepFinding[]): { blocking: number; warnings: number } {
  let blocking = 0;
  let warnings = 0;
  results.forEach(r => {
    const s = (r.extra?.severity || '').toUpperCase();
    if (NONBLOCKING_SEVERITIES.includes(s)) {
      warnings++;
    } else {
      blocking++;
    }
  });
  return { blocking, warnings };
}

/**
 * The three display lines for one finding.
 *
 * Each field has a NAMED fallback (`unknown`, `?`) rather than an empty string: a
 * finding whose path did not survive parsing still has to be locatable by rule id, and
 * a blank where the path should be reads as "no finding here".
 *
 * The message is truncated because a semgrep message can be a paragraph, and one
 * finding must not push the others off the screen.
 */
/** A field with a named placeholder rather than an empty string. */
function fieldOr(value: unknown, fallback: string): string {
  return value ? String(value) : fallback;
}

function findingLines(r: SemgrepFinding): string[] {
  const severity = fieldOr(r.extra?.severity, 'UNKNOWN').toUpperCase();
  const ruleId = fieldOr(r.check_id, 'unknown');
  const location = `${fieldOr(r.path, 'unknown')}:${fieldOr(r.start?.line, '?')}`;
  const msg = fieldOr(r.extra?.message, '').slice(0, MAX_FINDING_MESSAGE_LENGTH);
  return [`  [${severity}] ${ruleId}`, `  ${location} → ${msg}`, ''];
}

/** The detail block for up to `MAX_DETAIL_FINDINGS` findings. */
function findingDetailLines(results: SemgrepFinding[]): string[] {
  return results.slice(0, MAX_DETAIL_FINDINGS).flatMap(findingLines);
}

function renderSemgrepBlock(
  blocking: number,
  warnings: number,
  findingLines: string[],
  startMs: number,
  messages: string[],
  notes: string[] = [],
): GateOutput {
  messages.push('');
  messages.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  messages.push('   GATE 9: Semgrep Security Gate');
  messages.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  messages.push(`  CRITICAL/HIGH/ERROR:     ${blocking}  ❌ BLOCKED`);
  messages.push(`  MEDIUM/LOW/WARNING/INFO: ${warnings}  ⚠️  warning`);
  messages.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  messages.push('  ❌ BLOCKED — blocking-severity vulnerability found');
  messages.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  messages.push(...findingLines);
  // #962: the coverage caveat travels WITH the verdict. A blocking finding and an
  // unread file are both true, and the reader needs both to know what is left.
  messages.push(...notes);
  messages.push(`  Run 'semgrep scan --config=${SEMGREP_RULESET}' to review all findings.`);
  recordAudit('gate-9', 'sast-security', 'FAIL', blocking, startMs);
  return { status: 'FAIL', messages, exitCode: 1 };
}

/**
 * Report a verdict the tool could not reach, and the BLOCK it produces.
 *
 * Fail closed (#1206 follow-up): unparseable output and a scan that errored on
 * everything are both "cannot judge", which must never be spelled PASS or a
 * non-blocking SKIP. A security gate that cannot read its scanner's answer must
 * block, with the tool's exit code recorded as the evidence.
 */
function skipSemgrep(
  reason: string,
  detail: string,
  stderr: string,
  exitCode: number,
  startMs: number,
  messages: string[],
): GateOutput {
  messages.push(`     ⚠️  ${detail}`);
  pushStderrDiagnostics(messages, stderr);
  messages.push(`     ❌ BLOCKED - SAST (${reason})`);
  recordAudit('gate-9', 'sast-security', 'FAIL', exitCode, startMs);
  return { status: 'FAIL', messages, exitCode: 1 };
}

/**
 * Parse semgrep's JSON and decide the verdict.
 *
 * Three outcomes and they are ordered deliberately: the two SKIPs are decided BEFORE
 * any counting, because a scan that errored on everything has no findings to count
 * and would otherwise read as a clean run (#475, #518 R2).
 */
/** One entry of semgrep's `errors` array. Only these fields affect the verdict. */
interface SemgrepScanError {
  type?: string;
  message?: string;
  path?: string;
}

/** A semgrep JSON document, with the fields this gate reads. */
interface SemgrepDocument {
  results?: SemgrepFinding[];
  errors?: SemgrepScanError[];
  paths?: { scanned?: string[] };
}

/**
 * Parse semgrep's JSON, or null when it is not parseable.
 *
 * Null rather than a thrown error because the caller's response is a SKIP, not a
 * crash: unparseable output cannot be judged (#518), and "cannot judge" is a verdict.
 */
function parseSemgrepJson(jsonOutput: string): SemgrepDocument | null {
  try {
    return JSON.parse(jsonOutput) as SemgrepDocument;
  } catch {
    return null;
  }
}

/**
 * Error types that mean ONE RULE gave up on a file while the others still read it.
 *
 * Only `Timeout` is listed, and the list stays an allow-list on purpose: every other
 * type -- `PartialParsing`, a syntax error, or a name semgrep adds in a future
 * release -- means the FILE was not read, and must keep disqualifying the verdict.
 * A deny-list would silently downgrade the next unknown type to harmless (#962).
 */
const RULE_LEVEL_ERROR_TYPES: RegExp[] = [/^timeout$/i];

/** Percent of scanned files allowed to fail parsing before the verdict is withheld. */
const DEFAULT_MAX_PARSE_FAILURE_PERCENT = 5;

/**
 * How much of the requested tree the scan actually read, and how well.
 *
 * `measurable` is separate from the counts because "0 of 0 files failed" and "no idea
 * how many files were scanned" both render as a failure ratio of zero, and only one of
 * them is good news.
 */
export interface ScanCoverage {
  scannedCount: number;
  failedFiles: string[];
  ruleTimeouts: number;
  measurable: boolean;
}

/**
 * Split semgrep's errors into "a file was not read" and "a rule skipped one file".
 *
 * Distinct paths only: one unreadable file that trips five rules is one unread file, and
 * counting it five times would inflate the failure ratio (#962 measured 30 errors for a
 * handful of real parse failures).
 *
 * @param errors the document's `errors` array
 * @param scannedCount size of `paths.scanned`, or 0 when semgrep did not report it
 * @returns the coverage evidence the verdict is allowed to rest on
 */
export function classifyScanErrors(errors: SemgrepScanError[], scannedCount: number): ScanCoverage {
  const failed = new Set<string>();
  let ruleTimeouts = 0;
  for (const error of errors) {
    const type = String(error.type ?? '');
    if (RULE_LEVEL_ERROR_TYPES.some((pattern) => pattern.test(type))) {
      ruleTimeouts++;
      continue;
    }
    failed.add(String(error.path ?? 'unknown'));
  }
  return {
    scannedCount,
    failedFiles: [...failed],
    ruleTimeouts,
    measurable: scannedCount > 0,
  };
}

/** How far the scan's coverage lets the verdict go. */
type CoverageState =
  | { kind: 'whole' }
  | { kind: 'unmeasurable' }
  | { kind: 'partial'; ratio: number; overThreshold: boolean };

/** The coverage threshold, in percent, overridable per project. */
function maxParseFailurePercent(): number {
  const raw = Number.parseFloat(process.env.XP_GATE_SAST_MAX_PARSE_FAILURE ?? '');
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MAX_PARSE_FAILURE_PERCENT;
}

/**
 * Classify the coverage into the three states the verdict distinguishes.
 *
 * `unmeasurable` is deliberately its own state rather than "ratio 0": a scan that does
 * not say how many files it read cannot be credited with reading all of them.
 *
 * @param coverage evidence from {@link classifyScanErrors}
 * @returns what the verdict is allowed to assume
 */
function coverageState(coverage: ScanCoverage): CoverageState {
  if (coverage.failedFiles.length === 0) return { kind: 'whole' };
  if (!coverage.measurable) return { kind: 'unmeasurable' };
  const ratio = coverage.failedFiles.length / coverage.scannedCount;
  return { kind: 'partial', ratio, overThreshold: ratio * 100 > maxParseFailurePercent() };
}

/**
 * The lines that disclose partial coverage, or nothing when the scan was whole.
 *
 * Naming the files matters as much as the percentage: "some file failed to parse" sends
 * the reader hunting, while the path is what they need to fix (#962).
 */
function coverageNotes(coverage: ScanCoverage, ratio: number): string[] {
  return [
    `     ⚠️  ${coverage.failedFiles.length} of ${coverage.scannedCount} scanned file(s) failed to parse (${Math.round(ratio * 100)}%)`,
    ...coverage.failedFiles.slice(0, MAX_DETAIL_FINDINGS).map((file) => `        ${file}`),
  ];
}

/** The disclosure for rule-level timeouts, which leave the rest of the scan intact. */
function timeoutNotes(count: number): string[] {
  return [`     ⚠️  ${count} rule timeout(s): the other rules completed on every file`];
}

/** The context a SKIP needs: the tool's exit code, its stderr, and where to record it. */
interface SkipContext {
  exitCode: number;
  stderr: string;
  startMs: number;
  messages: string[];
}

/**
 * The SKIP for a scan that produced nothing a verdict can rest on.
 *
 * Reached from three places, all of which mean "cannot judge" and none of which may
 * ever be spelled PASS (#475, #518 R2): the tool failed outright, file-level failures
 * came with no way to measure their share, or nothing was found in a scan already known
 * to have skipped files.
 */
function nothingToJudge(
  errorCount: number,
  findingCount: number,
  ctx: SkipContext,
): GateOutput {
  return skipSemgrep('semgrep runtime error',
    `semgrep exit=${ctx.exitCode}, scan errors=${errorCount}, findings=${findingCount} — nothing to judge`,
    ctx.stderr, ctx.exitCode, ctx.startMs, ctx.messages);
}

/**
 * Parse semgrep's JSON and decide the verdict.
 *
 * #962: coverage is decided BEFORE counting, in three steps, because collapsing it into
 * one predicate per file is what made a single timed-out rule discard an entire scan:
 *
 *  1. Nothing found AND the tool failed, or the failure share is unmeasurable -> SKIP.
 *  2. Nothing found and files are known to be unread -> SKIP. A partial scan produces
 *     the same "no findings" as a clean one, so it cannot be read as clean.
 *  3. Findings exist -> they are shown. Blocking findings still block; a parse-failure
 *     share over the threshold caps the verdict at WARN instead of PASS.
 *
 * @param jsonOutput semgrep's stdout
 * @param exitCode the tool's exit code (not the verdict -- see runGate9)
 * @param stderr the tool's stderr, shown only when nothing can be judged
 * @param startMs start of the gate run, for the audit line
 * @param messages output buffer
 * @returns the gate's verdict
 */
export function parseSemgrepResults(
  jsonOutput: string,
  exitCode: number,
  stderr: string,
  startMs: number,
  messages: string[]
): GateOutput {
  const parsed = parseSemgrepJson(jsonOutput);
  if (!parsed) {
    return skipSemgrep('semgrep output unparseable',
      'semgrep output unparseable or verdict fields missing — cannot determine verdict',
      stderr, exitCode, startMs, messages);
  }

  const scan = readScanFacts(parsed);
  const ctx: SkipContext = { exitCode, stderr, startMs, messages };

  const unjudgeable = unjudgeableSkip(scan.results, scan.errorCount, scan.state, exitCode, ctx);
  if (unjudgeable) return unjudgeable;

  return judgeableVerdict(scan.results, scan.coverage, scan.state, startMs, messages);
}

/** What a parsed semgrep document says about its own scan. */
interface ScanFacts {
  results: SemgrepFinding[];
  errorCount: number;
  coverage: ScanCoverage;
  state: CoverageState;
}

/**
 * Read the three facts the verdict needs out of one semgrep document.
 *
 * Grouped because they are derived in sequence from the same payload -- findings, the
 * errors to classify, and the coverage those errors imply. Reading them together is
 * what keeps `parseSemgrepResults` to "cannot parse" / "cannot judge" / "judge".
 *
 * @param parsed semgrep's JSON, already known to be a document
 * @returns the findings, the error count, and the coverage they imply
 */
function readScanFacts(parsed: SemgrepDocument): ScanFacts {
  const results = parsed.results ?? [];
  const errors = parsed.errors ?? [];
  const coverage = classifyScanErrors(errors, parsed.paths?.scanned?.length ?? 0);
  return { results, errorCount: errors.length, coverage, state: coverageState(coverage) };
}

/**
 * The verdict for a scan that produced something to judge.
 *
 * Three outcomes and they are ordered: a blocking finding always blocks; otherwise a
 * parse-failure share over the floor caps the verdict at WARN; otherwise it passes
 * with the coverage caveats attached. Split from `parseSemgrepResults` so that function
 * ends at "is there anything to judge?" and this one answers "then what?".
 *
 * @param results findings parsed from the run
 * @param coverage how much of the tree the scan read
 * @param state how far that coverage lets the verdict go
 * @param startMs start of the gate run
 * @param messages output buffer
 * @returns the gate's verdict
 */
function judgeableVerdict(
  results: SemgrepFinding[],
  coverage: ScanCoverage,
  state: CoverageState,
  startMs: number,
  messages: string[],
): GateOutput {
  const notes = coverageCaveats(coverage, state);
  const { blocking, warnings } = countBySeverity(results);
  const findingLines = findingDetailLines(results);

  if (blocking > 0) {
    return renderSemgrepBlock(blocking, warnings, findingLines, startMs, messages, notes);
  }
  if (state.kind === 'partial' && state.overThreshold) {
    return renderSemgrepCoverageWarn(warnings, findingLines, notes, startMs, messages);
  }
  return renderSemgrepPass(warnings, findingLines, startMs, messages, notes);
}

/**
 * The disclosure lines this scan owes the reader, in the order they matter.
 *
 * Rule-level timeouts come first because they cost the scan nothing, while a
 * parse-failure share is the reason the verdict may be downgraded.
 *
 * @param coverage how much of the tree the scan read
 * @param state how far that coverage lets the verdict go
 * @returns the lines to append to whichever verdict is reached
 */
function coverageCaveats(coverage: ScanCoverage, state: CoverageState): string[] {
  const timeouts = coverage.ruleTimeouts > 0 ? timeoutNotes(coverage.ruleTimeouts) : [];
  const partial = state.kind === 'partial' ? coverageNotes(coverage, state.ratio) : [];
  return [...timeouts, ...partial];
}

/**
 * Why this scan produced nothing a verdict can rest on, or null when it produced one.
 *
 * Split out of `parseSemgrepResults` to keep that function's branching to the verdict
 * itself: three consecutive early-outs inline pushed it past the complexity ratchet,
 * and each of them answers the same question ("is there anything to judge?"), so they
 * read better as one answer than as three escapes.
 *
 * @param results findings parsed from the run
 * @param errorCount entries in semgrep's `errors` array
 * @param state how far the scan's coverage lets the verdict go
 * @param exitCode the tool's exit code
 * @returns the SKIP verdict, or null when the run can be judged
 */
function unjudgeableSkip(
  results: SemgrepFinding[],
  errorCount: number,
  state: CoverageState,
  exitCode: number,
  ctx: SkipContext,
): GateOutput | null {
  // ORDER: unmeasurable first (it reports the findings that survived), then the
  // empty-result hazards (where 0 is the only count there is). When both hold,
  // results.length is 0, so the two branches agree on 0.
  if (state.kind === 'unmeasurable') return nothingToJudge(errorCount, results.length, ctx);
  return isEmptyHazard(results, exitCode, state) ? nothingToJudge(errorCount, 0, ctx) : null;
}

/** An empty result set with a failed exit, or a partial scan over the threshold. */
function isEmptyHazard(results: SemgrepFinding[], exitCode: number, state: CoverageState): boolean {
  if (results.length !== 0) return false;
  return exitCode !== 0 || (state.kind === 'partial' && state.overThreshold);
}

/**
 * The verdict when findings were obtained but parse coverage is below the floor.
 *
 * WARN rather than SKIP because the findings are real and were paid for: discarding 84
 * findings over a ratio is the defect #962 is about. Not PASS either -- the files past
 * the parse failures were never scanned, so this is "what was read looks like this".
 */
function renderSemgrepCoverageWarn(
  warnings: number,
  findingLines: string[],
  notes: string[],
  startMs: number,
  messages: string[],
): GateOutput {
  messages.push('');
  messages.push('     ⚠️  WARN - parse coverage below the floor; SAST verdict withheld');
  messages.push(...notes);
  if (warnings > 0) {
    messages.push(`     ⚠️  ${warnings} non-blocking findings (warnings only)`);
    messages.push(...findingLines);
  }
  messages.push(`     Raise the floor deliberately with XP_GATE_SAST_MAX_PARSE_FAILURE=<percent> (now ${maxParseFailurePercent()}%).`);
  recordAudit('gate-9', 'sast-security', 'WARN', warnings, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

/**
 * The PASS verdict, with non-blocking findings shown rather than dropped.
 *
 * A finding that does not block is still a fact the reader paid for: listing it is
 * what separates "clean" from "clean enough for this gate".
 */
function renderSemgrepPass(
  warnings: number,
  findingLines: string[],
  startMs: number,
  messages: string[],
  notes: string[] = [],
): GateOutput {
  messages.push('');
  messages.push('     ✅ PASSED - No blocking vulnerabilities');
  if (warnings > 0) {
    messages.push(`     ⚠️  ${warnings} non-blocking findings (warnings only)`);
    messages.push(...findingLines);
  }
  // #962: rule-level timeouts and a tolerable parse-failure share are disclosed here
  // too. A pass that hides a known gap is the same defect as a pass on unscanned code,
  // one step less severe.
  messages.push(...notes);
  recordAudit('gate-9', 'sast-security', 'PASS', 0, startMs);
  return { status: 'PASS', messages, exitCode: 0 };
}

const PSSCRIPTANALYZER_SECURITY_RULES = [
  'PSAvoidUsingInvokeExpression',
  'PSAvoidUsingConvertToSecureStringWithPlainText',
  'PSAvoidUsingPlainTextForPassword',
  'PSAvoidUsingUserNameAndPasswordParams',
  'PSAvoidUsingWMICmdlet',
  'PSAvoidUsingWriteHost',
].join(',');

/**
 * The analyzer invocation, with every path single-quoted for PowerShell.
 *
 * A path is DATA and must stay data: a filename containing `'` closed the quote and let
 * the rest of the name run as command text (review feasibility FC-01). PowerShell escapes
 * a literal quote inside a single-quoted string by DOUBLING it -- the same rule as SQL --
 * so `a'b.ps1` becomes `'a''b.ps1'`.
 */
export function buildPSScriptAnalyzerCommand(psFiles: string[]): string {
  const fileList = psFiles.map(f => `'${f.replace(/'/g, "''")}'`).join(',');
  // `Invoke-ScriptAnalyzer -Path 'a.ps1','b.ps1'` cannot bind an Object[] to a
  // String parameter on Windows PowerShell 5.1 / PSScriptAnalyzer 1.25.0, so the
  // CLI gate degraded to WARN for every multi-file PowerShell change set.
  // Iterate instead; each path stays a single quoted string and the results are
  // still one JSON array.
  return `ConvertTo-Json -InputObject @(& { foreach ($f in @(${fileList})) { Invoke-ScriptAnalyzer -Path $f -IncludeRule ${PSSCRIPTANALYZER_SECURITY_RULES} -ErrorAction SilentlyContinue } }) -Depth 8`;
}

function renderPowerShellFindings(
  findings: PowerShellFinding[],
  startMs: number,
  messages: string[]
): GateOutput {
  messages.push('');
  messages.push('❌ BLOCKED - PSScriptAnalyzer security findings:');
  findings.slice(0, MAX_DETAIL_FINDINGS).forEach(f => {
    messages.push(`  [${f.RuleName || 'UNKNOWN'}] ${f.ScriptName || '?'}:${f.Line || '?'} → ${(f.Message || '').slice(0, MAX_FINDING_MESSAGE_LENGTH)}`);
  });
  recordAudit('gate-9', 'sast-security', 'FAIL', findings.length, startMs);
  return { status: 'FAIL', messages, exitCode: 1 };
}

/**
 * PowerShell project SAST using PSScriptAnalyzer security rules.
 * Replaces semgrep which doesn't support .ps1 files.
 */
/** The PowerShell sources in a change set. */
function powerShellFiles(files: string[]): string[] {
  return files.filter((f) => f.endsWith('.ps1') || f.endsWith('.psm1'));
}

/** WARN when the machine has no PowerShell: the gate degrades, it does not fail. */
function warnNoPowerShell(startMs: number, messages: string[]): GateOutput {
  messages.push('     ⚠️  WARN - PowerShell not available — SAST scanning unavailable');
  messages.push('     Gate 10: SAST Security (WARN, PowerShell not installed)');
  recordAudit('gate-9', 'sast-security', 'WARN', 0, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

/** SKIP when a PowerShell project changed no PowerShell source. */
function skipNoPowerShellFiles(startMs: number, messages: string[]): GateOutput {
  messages.push('     ⏭️  SKIPPED - SAST (no PowerShell files changed)');
  recordAudit('gate-9', 'sast-security', 'SKIP', 0, startMs);
  return { status: 'SKIP', messages, exitCode: 0 };
}

function runPowerShellSAST(
  input: GateInput,
  startMs: number,
  messages: string[]
): GateOutput {
  const ps = detectPowerShell();
  if (!ps.available) return warnNoPowerShell(startMs, messages);

  const psFiles = powerShellFiles(input.changedFiles);
  if (psFiles.length === 0) return skipNoPowerShellFiles(startMs, messages);

  messages.push('     Running PSScriptAnalyzer security rules...');
  const result = runPowerShellTool(ps, buildPSScriptAnalyzerCommand(psFiles), { cwd: input.cwd });
  if (result.exitCode !== 0) return warnAnalyzerFailed(startMs, messages, result.stderr);
  return reportPowerShellFindings(parseAnalyzerOutput(result.stdout), startMs, messages);
}

/** WARN when the analyzer itself failed: a broken tool must not read as a clean repo. */
function warnAnalyzerFailed(startMs: number, messages: string[], stderr = ''): GateOutput {
  const detail = stderr.trim().split('\n').slice(0, ANALYZER_ERROR_LINES).join(' | ').slice(0, ANALYZER_ERROR_MAX_WIDTH);
  messages.push(`     ⚠️  PSScriptAnalyzer security check failed, skipping${detail ? `: ${detail}` : ''}`);
  recordAudit('gate-9', 'sast-security', 'WARN', 0, startMs);
  return { status: 'WARN', messages, exitCode: 0 };
}

/**
 * The analyzer's findings, always as an array.
 *
 * PSScriptAnalyzer emits a bare OBJECT for a single finding and an array for several, so
 * a single result would otherwise be iterated as its own keys.
 */
export function parseAnalyzerOutput(stdout: string): PowerShellFinding[] | null {
  const text = stdout.trim();
  // NO output and UNREADABLE output are the same thing to a parser and opposite things
  // to a gate: one can happen on a clean run, the other means the tool did not answer.
  // Returning `[]` for both reported PASS on a corrupt payload (measured by two
  // reviewers). `null` means "could not be read" and the caller WARNs.
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as PowerShellFinding | PowerShellFinding[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
}

/** The verdict once the analyzer has produced output. */
function reportPowerShellFindings(
  findings: PowerShellFinding[] | null,
  startMs: number,
  messages: string[],
): GateOutput {
  if (findings === null) {
    messages.push('     ⚠️  PSScriptAnalyzer produced unreadable output, skipping');
    recordAudit('gate-9', 'sast-security', 'WARN', 0, startMs);
    return { status: 'WARN', messages, exitCode: 0 };
  }
  if (findings.length > 0) return renderPowerShellFindings(findings, startMs, messages);
  messages.push('     ✅ PASSED - No PowerShell security vulnerabilities found.');
  recordAudit('gate-9', 'sast-security', 'PASS', 0, startMs);
  return { status: 'PASS', messages, exitCode: 0 };
}

// ── CLI Entry Point ──
// #909: the entry body is shared, so the scope cannot reach three of the
// four gates again. See gate-scope.ts:runGateCli.
if (process.argv.includes('--run')) runGateCli(runGate9);
