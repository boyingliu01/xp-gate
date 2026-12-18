import { Rule, Violation, Adapter } from './types';
import { getActiveConfig, resolveSeverityForFile } from './config';
import { TypeScriptAdapter } from './adapters/typescript';
import { PythonAdapter } from './adapters/python';
import { GoAdapter } from './adapters/go';
import { JavaAdapter } from './adapters/java';
import { KotlinAdapter } from './adapters/kotlin';
import { DartAdapter } from './adapters/dart';
import { PhpAdapter } from './adapters/php';
import { SwiftAdapter } from './adapters/swift';
import { ObjectiveCAdapter } from './adapters/objectivec';
import { CppAdapter } from './adapters/cpp';
import { CSharpAdapter } from './adapters/csharp';
import { extname } from 'path';

export type { Violation } from './types';
export interface AnalysisOptions {
  enabledRules?: string[];
}

export interface FileResult {
  violations: Violation[];
  ruleIds: string[];
}

export interface RuleResult {
  violationCount: number;
  filesChecked: number;
}

export interface AnalysisSummary {
  totalViolations: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  filesChecked: number;
  rulesRun: number;
  /**
   * Languages whose files were counted in `filesChecked` but which NO rule can
   * actually examine — the adapter makes them detectable, not analysable.
   *
   * This exists because "no violations found" was being printed for files no
   * rule can read. Measured: a Go file with 6-level nesting reported
   * `✓ No violations found / Files checked: 1 / Rules run: 21`, while the same
   * shape in TypeScript is caught. Without this field a reader cannot tell a
   * clean file from an unexamined one, which is the defect family AGENTS.md
   * names most often: "not checked" must never be indistinguishable from
   * "passed".
   *
   * Empty means every file in the run was genuinely analysable — the output then
   * claims exactly what it did.
   */
  unanalysedLanguages: string[];
  /**
   * How many files in the run were NOT read by any rule (#975).
   *
   * `unanalysedLanguages` names the languages; this counts the files, which is
   * what the verdict layer needs to tell "some files were analysed, so a PASS
   * that covers the rest is true" from "NO file was analysed, so nothing was
   * measured". `filesChecked` counts both kinds -- an unanalysed file is counted
   * as "checked" -- so without this the two cases are indistinguishable and a
   * PHP-only run reported PASS.
   *
   * Equal to filesChecked means nothing was measured at all.
   */
  unanalysedFiles: number;
}

export interface AnalysisResult {
  violations: Violation[];
  summary: AnalysisSummary;
  fileResults: Record<string, FileResult>;
  ruleResults: Record<string, RuleResult>;
  executionTimeMs: number;
  errors: string[];
}

export type AdapterFactory = (filePath: string) => Adapter | null;

export function getAdapterForFile(filePath: string): Adapter | null {
  const ext = extname(filePath).toLowerCase();

  const adapterMap: Record<string, new (filePath: string) => Adapter> = {
    '.ts': TypeScriptAdapter,
    '.tsx': TypeScriptAdapter,
    '.js': TypeScriptAdapter,
    '.jsx': TypeScriptAdapter,
    // #732: the four module variants. This is the SECOND of the two inner maps
    // that decide whether a file reaching Gate 4 is actually analysed -- the
    // shell filter (githooks/lib/file-classifier.sh) only decides what reaches
    // the gate. Fixing that one and not this one left Gate 4 reporting
    // "✅ PASSED / Files checked: 0" over a project with 36 .mjs files.
    '.mjs': TypeScriptAdapter,
    '.cjs': TypeScriptAdapter,
    '.mts': TypeScriptAdapter,
    '.cts': TypeScriptAdapter,
    '.py': PythonAdapter,
    '.go': GoAdapter,
    '.java': JavaAdapter,
    '.kt': KotlinAdapter,
    '.kts': KotlinAdapter,
    '.dart': DartAdapter,
    // #731: the same #717 shape, caught by the capability test rather than by a
    // review -- widening gate-4.sh's filter to accept .php without this entry
    // would have produced "Gate 4 ran and inspected nothing".
    '.php': PhpAdapter,
    '.phtml': PhpAdapter,
    '.swift': SwiftAdapter,
    '.m': ObjectiveCAdapter,
    '.mm': ObjectiveCAdapter,
    // #717: without this entry `getAdapterForFile('A.cs')` returned null while
    // gate-4.sh had already accepted the file, so Gate 4 inspected no C# at all.
    '.cs': CSharpAdapter,
    '.csx': CSharpAdapter,
    '.cpp': CppAdapter,
    '.cxx': CppAdapter,
    '.cc': CppAdapter,
    '.c': CppAdapter,
    '.hpp': CppAdapter,
    '.h': CppAdapter,
  };

  const AdapterClass = adapterMap[ext];
  if (!AdapterClass) {
    return null;
  }

  return new AdapterClass(filePath);
}

function resolveAdapter(
  file: string,
  adapterOrFactory: Adapter | AdapterFactory,
): Adapter | null {
  if (typeof adapterOrFactory === 'function') {
    return adapterOrFactory(file);
  }
  return adapterOrFactory;
}

/**
 * Record, once per language, that this adapter cannot actually examine its own
 * files — it makes the language detectable, not analysable.
 *
 * Split out of analyze() so the bookkeeping does not raise that function's
 * cyclomatic complexity. The gate's output then says which languages were not
 * checked instead of printing "✓ No violations found" over them.
 */
function recordUnanalysed(adapter: Adapter, into: UnanalysedTally): void {
  if (adapter.declaresRuleCoverage) return;
  into.files += 1;
  const lang = adapter.detectLanguage();
  if (!into.languages.includes(lang)) into.languages.push(lang);
}

/** What the unanalysed bookkeeping collects: the language set and the file count. */
interface UnanalysedTally {
  languages: string[];
  files: number;
}

/**
 * Run every enabled rule against one file, accumulating into the shared result
 * maps.
 *
 * Split out of analyze() for the same reason recordUnanalysed is: keeping the
 * per-file, per-rule loop inline pushed analyze past the clean-code.long-function
 * limit (56 lines against a maximum of 50), and that is a real signal -- the outer
 * function is about orchestration, this is about one file.
 */
function runRulesOnFile(context: {
  file: string;
  adapter: Adapter;
  rules: Rule[];
  violations: Violation[];
  fileResult: FileResult;
  ruleResults: Record<string, RuleResult>;
  errors: string[];
}): void {
  for (const rule of context.rules) {
    runRuleOnFile({
      file: context.file,
      rule,
      adapter: context.adapter,
      violations: context.violations,
      fileResult: context.fileResult,
      ruleResult: context.ruleResults[rule.id],
      errors: context.errors,
    });
  }
}

function computeSummary(
  violations: Violation[],
  fileResults: Record<string, FileResult>,
  rulesToRun: Rule[],
  unanalysedLanguages: string[],
  unanalysedFiles: number,
): AnalysisSummary {
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const v of violations) {
    if (v.severity === 'error') errorCount++;
    else if (v.severity === 'warning') warningCount++;
    else infoCount++;
  }
  return {
    totalViolations: violations.length,
    errorCount,
    warningCount,
    infoCount,
    filesChecked: Object.keys(fileResults).length,
    rulesRun: rulesToRun.length,
    unanalysedLanguages,
    unanalysedFiles,
  };
}

/**
 * Apply path-scoped severity overrides (#806) to one rule's violations.
 *
 * Applied centrally so no rule has to know about overrides and a new rule cannot
 * forget to honour them. Only the SEVERITY is remapped -- the violation is kept,
 * so "reported but advisory" stays distinguishable from "nothing found".
 *
 * Pulled out of runRuleOnFile to keep that function under the Gate 3 ratchet: the
 * loop pushed it to CCN 8 against a recorded baseline of 6.
 */
function applySeverityOverrides(
  ruleId: string,
  filePath: string,
  ruleViolations: Violation[]
): void {
  for (const violation of ruleViolations) {
    violation.severity = resolveSeverityForFile(
      ruleId,
      violation.file || filePath,
      violation.severity
    ) as Violation['severity'];
  }
}

/**
 * Whether `.principlesrc` excludes this file from a rule by path (#942).
 *
 * Prefix matching on SEGMENT boundaries: an entry `src/generated` covers
 * `src/generated/foo.ts` but not `src/generated-legacy/foo.ts`. Comparing raw
 * string prefixes would silently over-exclude the second, which is the failure
 * mode a path list is least likely to be checked for.
 *
 * @param ruleId the rule being applied
 * @param file repo-relative path of the file under analysis
 * @returns true when the rule must skip this file
 */
/** One excludePaths entry, read the same way on both sides: / separators, no `./`. */
function normalisePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * One excludePaths entry matched on SEGMENT boundaries (`src/generated` must not
 * swallow `src/generated-legacy`). Pinned through the CLI by
 * `issue-942-exclude-paths.test.ts`, which is where the contract lives: entries
 * are unvalidated `.principlesrc` input, so the `unknown` guard is deliberate.
 */
function matchesExclude(entry: unknown, normalised: string): boolean {
  if (typeof entry !== 'string' || entry === '') return false
  const prefix = normalisePath(entry).replace(/\/$/, '')
  return normalised === prefix || normalised.startsWith(`${prefix}/`)
}

function isPathExcludedForRule(ruleId: string, file: string): boolean {
  // Same split-and-cast as `isRuleEnabled` below: `rules` is a fixed-shape object
  // and a rule id arrives as a string.
  const separator = ruleId.indexOf('.')
  if (separator <= 0) return false
  const rules = getActiveConfig().rules as Record<string, Record<string, { excludePaths?: unknown }>>
  const paths = rules[ruleId.slice(0, separator)]?.[ruleId.slice(separator + 1)]?.excludePaths
  if (!Array.isArray(paths) || paths.length === 0) return false
  const normalised = normalisePath(file)
  return paths.some((entry) => matchesExclude(entry, normalised))
}

function runRuleOnFile(ctx: RunRuleContext): void {
  // `violations` and `fileResult` are destructured further down, at the point the
  // rule actually runs. Binding them here as well was dead from the start: the
  // early-outs below (a disabled rule, a file no adapter handles) return before
  // either is touched, and lint cannot tell a read that never happens from one
  // that does. Found by a gate replay, not by review.
  const { file, rule, adapter, ruleResult, errors } = ctx;
  // Honour `enabled: false` from `.principlesrc`. Nothing read this flag before
  // #457, so a project could not turn a rule off.
  //
  // Checked BEFORE `filesChecked++`: a rule that never ran must not report that it
  // examined a file, or the per-rule stats claim coverage the rule did not perform.
  if (!isRuleEnabled(rule.id)) return;
  // #942: `excludePaths` is checked at the same point and for the same reason as
  // `enabled` -- BEFORE `filesChecked++`, so a file this rule was told not to
  // analyse is not counted as coverage it performed.
  if (isPathExcludedForRule(rule.id, file)) return;
  ruleResult.filesChecked++;
  try {
    collectRuleViolations(rule, file, adapter, ctx);
  } catch (err) {
    recordRuleFailure(err, rule.id, file, errors);
  }
}

/**
 * Run one rule and record whatever it found against the file and the rule.
 *
 * Split from `runRuleOnFile` so that function is the two guards plus "run it, or
 * record that it could not run": the bookkeeping below is a separate concern from the
 * decision to run at all, and reading them together made both harder to check.
 *
 * @param rule the rule to apply
 * @param file file being analysed
 * @param adapter language adapter for that file
 * @param ctx the run's shared accumulators
 */
function collectRuleViolations(
  rule: Rule,
  file: string,
  adapter: Adapter,
  ctx: RunRuleContext,
): void {
  const { violations, fileResult, ruleResult } = ctx;
  const ruleViolations = rule.check(file, adapter);
  if (ruleViolations.length === 0) return;
  applySeverityOverrides(rule.id, file, ruleViolations);
  violations.push(...ruleViolations);
  fileResult.violations.push(...ruleViolations);
  fileResult.ruleIds.push(rule.id);
  ruleResult.violationCount += ruleViolations.length;
}

/**
 * Record that a rule could not examine a file.
 *
 * A file that cannot be READ fails for every rule that touched it, so the same message
 * would arrive once per rule. Deduped to one entry per file: the caller acts on "this
 * file was not examined", not on how many rules noticed.
 *
 * @param err what the rule threw
 * @param ruleId the rule that threw
 * @param file the file it was reading
 * @param errors the run's error accumulator
 */
function recordRuleFailure(err: unknown, ruleId: string, file: string, errors: string[]): void {
  const msg = err instanceof Error ? err.message : String(err);
  const entry = `Rule ${ruleId} failed on ${file}: ${msg}`;
  if (!errors.includes(entry)) errors.push(entry);
}

/**
 * Whether `ruleId` (e.g. `clean-code.large-file`) is enabled in the active
 * config. Unknown or malformed entries default to enabled: a config typo must
 * not silently disable a gate.
 */
function isRuleEnabled(ruleId: string): boolean {
  const separator = ruleId.indexOf('.');
  if (separator <= 0) return true;
  const group = ruleId.slice(0, separator);
  const name = ruleId.slice(separator + 1);
  const rules = getActiveConfig().rules as Record<string, Record<string, { enabled?: boolean }>>;
  const settings = rules[group]?.[name];
  return settings?.enabled !== false;
}

interface RunRuleContext {
  file: string;
  rule: Rule;
  adapter: Adapter;
  violations: Violation[];
  fileResult: FileResult;
  ruleResult: RuleResult;
  errors: string[];
}

/**
 * Resolve the adapter for one path, reporting rather than throwing on failure.
 *
 * Resolving and probing an adapter can itself READ the file (adapters parse on
 * construction), so an unreadable path throws here -- before any rule runs and
 * outside runRuleOnFile's guard. Recorded as an error rather than allowed to
 * abort the whole run: one bad path must not hide the findings for the good
 * ones, but it must never be invisible either (#623).
 *
 * @returns the adapter, or null when the file cannot be examined at all
 */
function resolveAdapterReporting(
  file: string,
  adapterOrFactory: Adapter | AdapterFactory,
  errors: string[],
): Adapter | null {
  try {
    const adapter = resolveAdapter(file, adapterOrFactory);
    if (!adapter || adapter.detectLanguage() === 'unknown') return null;
    return adapter;
  } catch (err) {
    // One entry per file: the failure belongs to the FILE, not to however many rules
    // happened to touch it, and a hundred copies would bury the others. Inlined because
    // this two-line helper is reported at CCN 6 where bare lizard measures 2.
    errors.push(...new Set([...errors, err instanceof Error ? err.message : String(err)]));
    return null;
  }
}

/**
 * The rules this analysis runs.
 *
 * No `enabledRules` means EVERY rule: an absent option is not an empty selection, and
 * treating it as one would silently analyse nothing.
 */
function selectRules(rules: Rule[], options?: AnalysisOptions): Rule[] {
  const enabled = options?.enabledRules ?? rules.map((r) => r.id);
  return rules.filter((r) => enabled.includes(r.id));
}

export async function analyze(
  files: string[],
  rules: Rule[],
  adapterOrFactory: Adapter | AdapterFactory,
  options?: AnalysisOptions
): Promise<AnalysisResult> {
  const startTime = Date.now();
  const errors: string[] = [];
  const violations: Violation[] = [];
  const fileResults: Record<string, FileResult> = {};
  const ruleResults: Record<string, RuleResult> = {};

  const rulesToRun = selectRules(rules, options);

  for (const rule of rulesToRun) {
    ruleResults[rule.id] = { violationCount: 0, filesChecked: 0 };
  }

  // Languages an adapter merely makes DETECTABLE: counted in filesChecked, read by
  // no rule. See recordUnanalysed for why this is collected separately.
  const unanalysed: UnanalysedTally = { languages: [], files: 0 };

  for (const file of files) {
    const adapter = resolveAdapterReporting(file, adapterOrFactory, errors);
    if (!adapter) continue;

    recordUnanalysed(adapter, unanalysed);
    const fileResult: FileResult = { violations: [], ruleIds: [] };
    fileResults[file] = fileResult;
    runRulesOnFile({ file, adapter, rules: rulesToRun, violations, fileResult, ruleResults, errors });
  }

  const summary = computeSummary(violations, fileResults, rulesToRun, unanalysed.languages, unanalysed.files);

  return {
    violations,
    summary,
    fileResults,
    ruleResults,
    executionTimeMs: Date.now() - startTime,
    errors,
  };
}
