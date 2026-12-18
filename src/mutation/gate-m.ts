import fs from 'fs/promises';
import path from 'path';
import {
  GateMOptions,
  GateMResult,
  GateMStatus,
  MutationBaseline,
  MutationScore,
  FileThreshold,
  ScoreEvaluation,
  AITestDetectionResult
} from './types';
import { detectAITestCharacteristics } from './detect-ai-test';
import {
  resolveRunner,
  resolveRunners,
  registerAllRunners,
  MutationRunOutcome,
  MutationRunner,
} from './runners';

// ── Pre-run auto-registration of all language runners ──

registerAllRunners();

const DEFAULT_THRESHOLD = 60;
const CRITICAL_PATH_THRESHOLD = 80;

type ArgHandler = (options: GateMOptions, args: string[], i: number) => void;

const ARG_HANDLERS: Record<string, ArgHandler> = {
  '--changed-files': parseChangedFiles,
  '--baseline': parseBaseline,
  '--critical-paths': parseCriticalPaths,
  '--timeout': parseTimeout,
};

function parseArgs(args: string[]): GateMOptions {
  const options: GateMOptions = {
    changedFiles: [],
    baselinePath: '.mutation-baseline.json',
    criticalPathsPath: '.mutation-critical-paths',
    timeoutMs: 120000,
  };

  for (let i = 0; i < args.length; i++) {
    const handler = ARG_HANDLERS[args[i]];
    if (handler) {
      handler(options, args, i);
    }
  }

  return options;
}

function parseChangedFiles(options: GateMOptions, args: string[], i: number): void {
  const next = args[++i];
  if (!next) return;
  options.changedFiles = splitFileList(next);
}

/**
 * Split a `--changed-files` value into paths.
 *
 * Both separators are accepted because the caller may be a shell pipeline (newlines
 * from `git diff --name-only`) or a literal argument list (commas). Blank entries are
 * dropped: an empty string here would reach the runner as a "file" that matches
 * nothing, which reads as a file with no mutants rather than as a malformed input.
 *
 * @param value the raw flag value
 * @returns the paths it names
 */
function splitFileList(value: string): string[] {
  return value
    .replace(/\n/g, ',')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseBaseline(options: GateMOptions, args: string[], i: number): void {
  const next = args[++i];
  if (next) options.baselinePath = next;
}

function parseCriticalPaths(options: GateMOptions, args: string[], i: number): void {
  const next = args[++i];
  if (next) options.criticalPathsPath = next;
}

/**
 * `--timeout <ms>`, rejecting values that are not a positive number.
 *
 * `parseInt('abc')` is NaN, and a NaN timeout makes the runner's timer fire
 * immediately -- so a typo turned mutation testing into an instant SKIP that read
 * as "nothing to do" (#948). The default stands rather than being replaced by a
 * value that cannot work.
 *
 * @param options mutated in place
 * @param args the raw argv
 * @param i index of the flag; the value is at i+1
 */
function parseTimeout(options: GateMOptions, args: string[], i: number): void {
  const next = args[++i];
  if (!next) return;
  const parsed = Number.parseInt(next, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(`[gate-m] ignoring --timeout ${next}: not a positive number of milliseconds`);
    return;
  }
  options.timeoutMs = parsed;
}

// ── File filtering: excludes tests, declarations, adapters ──
// Delegate per-language filtering to a helper.
//
// Every exclusion is a "does this normalized path look like X?" question, so
// they are stated as data rather than as a chain of early returns. Keeping the
// list declarative is what makes the rules reviewable: a new convention is one
// line, and the reasons stay attached to the pattern they justify.
export function filterSourceFiles(files: string[]): string[] {
  return files.filter(file => {
    // One separator view for every pattern below: the path arrives from the
    // adapter layer, which on Windows yields backslash-delimited relative paths.
    const normalized = file.replace(/\\/g, '/');
    if (isExcludedPath(normalized)) return false;
    // Skip files with no registered runner
    return resolveRunner(path.extname(file)) !== undefined;
  });
}

const EXCLUDED_PATH_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\.test\.|_test\./, reason: 'test files' },
  // Spec-named test files: the pre-push filter already excludes them, and a
  // mutant inside a *.spec.ts is scored against a production budget (#480).
  { pattern: /\.spec\./, reason: 'spec files' },
  // Test-tree directories: helpers/fixtures/factories there are test
  // infrastructure judged by the suites that run them, not by mutation
  // scoring budgeted for production code (#480)
  { pattern: /(^|\/)(tests?|__tests__)\//, reason: 'test trees' },
  // Java/Kotlin test files: FooTest.java, FooSpec.kt, etc. Case-sensitive
  // "Test"/"Spec"/"IT" suffix matching is what the Surefire/Failsafe
  // conventions actually produce -- `[A-Z]Test\.only` caught MyTest.java but
  // not FooTest.java, so most test classes stayed in the candidate list.
  { pattern: /(Test|Tests|IT|Spec)\.(java|kt|kts)$/, reason: 'JVM test classes' },
  { pattern: /\.d\.ts$/, reason: 'declaration files' },
  { pattern: /\/adapters\//, reason: 'adapter files' },
];

/** True when `normalized` matches any exclusion rule. */
function isExcludedPath(normalized: string): boolean {
  return EXCLUDED_PATH_PATTERNS.some(({ pattern }) => pattern.test(normalized));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function findFirstExist(candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    if (await fileExists(c)) return c;
  }
  return null;
}

async function findTsTestFile(sourceFile: string, dir: string, baseName: string): Promise<string | null> {
  return findFirstExist([
    sourceFile.replace(/\.tsx?$/, '.test.ts'),
    path.join(dir, '__tests__', `${baseName}.test.ts`),
  ]);
}

async function findPyTestFile(sourceFile: string, dir: string, baseName: string): Promise<string | null> {
  return findFirstExist([
    sourceFile.replace(/\.py$/, '_test.py'),
    path.join('tests', `test_${baseName}.py`),
    path.join(dir, '__tests__', `test_${baseName}.py`),
  ]);
}

async function findGoTestFile(sourceFile: string): Promise<string | null> {
  const goTest = sourceFile.replace(/\.go$/, '_test.go');
  return (await fileExists(goTest)) ? goTest : null;
}

async function findJavaTestFile(dir: string, baseName: string): Promise<string | null> {
  const dirs = [
    dir.replace(/\/src\/main\//, '/src/test/'),
    dir.replace(/^src\//, 'src/test/'),
  ];
  const suffixes = ['Test.java', 'Tests.java', 'IT.java'];
  for (const d of dirs) {
    for (const s of suffixes) {
      const c = path.join(d, `${baseName}${s}`);
      if (await fileExists(c)) return c;
    }
  }
  return null;
}

async function findKotlinTestFile(dir: string, baseName: string): Promise<string | null> {
  const dirs = [
    dir.replace(/\/src\/main\//, '/src/test/'),
    dir.replace(/^src\//, 'src/test/'),
  ];
  const suffixes = ['Test.kt', 'Tests.kt', 'Spec.kt'];
  for (const d of dirs) {
    for (const s of suffixes) {
      const c = path.join(d, `${baseName}${s}`);
      if (await fileExists(c)) return c;
    }
  }
  return null;
}

/**
 * Per-extension test-file lookup. A table rather than an if-chain: the
 * branch ladder itself pushed this function over the CCN ratchet (10) while
 * each arm was a one-line delegation — the shape carried no logic worth
 * keeping.
 */
type TestFileFinder = (
  sourceFile: string,
  dir: string,
  baseName: string,
) => Promise<string | null>;

const TEST_FILE_FINDERS: Record<string, TestFileFinder> = {
  '.ts': findTsTestFile,
  '.tsx': findTsTestFile,
  '.py': findPyTestFile,
  // findGoTestFile only needs the source; the table passes all three args.
  '.go': findGoTestFile as TestFileFinder,
  '.java': findJavaTestFile,
  '.kt': findKotlinTestFile,
  '.kts': findKotlinTestFile,
};

async function findTestFileForSource(sourceFile: string): Promise<string | null> {
  const ext = path.extname(sourceFile);
  const baseName = path.basename(sourceFile, ext);
  const dir = path.dirname(sourceFile);
  const finder = TEST_FILE_FINDERS[ext];
  return finder ? finder(sourceFile, dir, baseName) : null;
}

interface TestIntentCheckResult {
  sourceFile: string;
  testFile: string | null;
  missingAnnotations: string[];
}

type TestAnnotations = AITestDetectionResult['annotations'];

const REQUIRED_TEST_ANNOTATIONS: Array<[keyof TestAnnotations, string]> = [
  ['hasTest', '@test'],
  ['hasIntent', '@intent'],
  ['hasCovers', '@covers'],
];

function missingTestAnnotations(annotations: TestAnnotations): string[] {
  return REQUIRED_TEST_ANNOTATIONS
    .filter(([flag]) => !annotations[flag])
    .map(([, label]) => label);
}

async function checkTestIntents(sourceFiles: string[]): Promise<TestIntentCheckResult[]> {
  const results: TestIntentCheckResult[] = [];
  for (const sourceFile of sourceFiles) {
    const testFile = await findTestFileForSource(sourceFile);
    if (!testFile) {
      results.push({
        sourceFile,
        testFile: null,
        missingAnnotations: ['@test', '@intent', '@covers'],
      });
      continue;
    }
    const detection = await detectAITestCharacteristics(testFile);
    results.push({
      sourceFile,
      testFile,
      missingAnnotations: missingTestAnnotations(detection.annotations),
    });
  }
  return results;
}

async function loadCriticalPaths(configPath: string): Promise<string[]> {
  try {
    const content = await fs.readFile(configPath, 'utf-8');
    return content
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'));
  } catch {
    return [];
  }
}

const GLOB_TOKEN_RULES: Array<[string, string]> = [
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
];
const GLOB_ESCAPES = '.[]{}()|^$+\\';

/** Convert one glob token (starting at `i`) to regex and advance `i`. */
function globTokenAt(pattern: string, i: number): { regex: string; next: number } {
  const c = pattern[i];
  const rule = GLOB_TOKEN_RULES.find(([token]) => pattern.startsWith(token, i));
  if (rule) return { regex: rule[1], next: i + rule[0].length };
  if (GLOB_ESCAPES.includes(c)) return { regex: '\\' + c, next: i + 1 };
  return { regex: c, next: i + 1 };
}

function globToRegex(pattern: string): RegExp {
  let regexStr = '';
  let i = 0;
  while (i < pattern.length) {
    const { regex, next } = globTokenAt(pattern, i);
    regexStr += regex;
    i = next;
  }
  return new RegExp(`^${regexStr}$`);
}

function isCriticalPath(file: string, patterns: string[]): boolean {
  return patterns.some(pattern => globToRegex(pattern).test(file));
}

async function loadBaseline(baselinePath: string): Promise<MutationBaseline | null> {
  try {
    const content = await fs.readFile(baselinePath, 'utf-8');
    const parsed = JSON.parse(content) as MutationBaseline;
    if (
      typeof parsed.version === 'string' &&
      typeof parsed.scores === 'object' &&
      parsed.scores !== null
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function determineThresholds(
  sourceFiles: string[],
  criticalPaths: string[]
): Promise<FileThreshold[]> {
  const thresholds: FileThreshold[] = [];

  for (const file of sourceFiles) {
    const testFile = await findTestFileForSource(file);
    let explicitThreshold: number | undefined;
    if (testFile) {
      const detection = await detectAITestCharacteristics(testFile);
      explicitThreshold = detection.explicitThreshold;
    }

    const isCritical = isCriticalPath(file, criticalPaths);
    const threshold = explicitThreshold !== undefined
      ? explicitThreshold
      : isCritical
        ? CRITICAL_PATH_THRESHOLD
        : DEFAULT_THRESHOLD;

    thresholds.push({
      file,
      threshold,
      isCriticalPath: isCritical,
      explicitThreshold,
    });
  }

  return thresholds;
}

// ── Per-file extension grouping → route to correct runner ──

function groupByRunner(files: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const file of files) {
    const ext = path.extname(file);
    const runner = resolveRunner(ext);
    if (!runner) continue;

    const key = runner.name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(file);
  }

  return groups;
}

function evaluateOneFile(
  file: string,
  score: number,
  baselineScore: number | undefined,
  ft: FileThreshold
): ScoreEvaluation {
  const effectiveThreshold = baselineScore !== undefined && score < baselineScore
    ? Math.max(ft.threshold, baselineScore)
    : ft.threshold;
  return {
    file,
    score,
    threshold: effectiveThreshold,
    baselineScore,
    passed: score >= effectiveThreshold,
    isRegression: baselineScore !== undefined && score < baselineScore,
  };
}

function evaluateScores(
  fileScores: Record<string, number>,
  thresholds: FileThreshold[],
  baseline: MutationBaseline | null
): { evaluations: ScoreEvaluation[]; blocked: boolean; messages: string[] } {
  const evaluations: ScoreEvaluation[] = [];
  const messages: string[] = [];

  for (const ft of thresholds) {
    const evaluation = evaluateOneFile(
      ft.file,
      fileScores[ft.file] ?? 0,
      baseline?.scores[ft.file]?.score,
      ft
    );
    evaluations.push(evaluation);
    messages.push(buildScoreMessage({
      file: evaluation.file,
      score: evaluation.score,
      effectiveThreshold: evaluation.threshold,
      baselineScore: evaluation.baselineScore,
      passed: evaluation.passed,
      isRegression: evaluation.isRegression,
    }));
  }

  return {
    evaluations,
    blocked: evaluations.some((e) => !e.passed),
    messages,
  };
}

interface ScoreMessageParams {
  file: string;
  score: number;
  effectiveThreshold: number;
  baselineScore: number | undefined;
  passed: boolean;
  isRegression: boolean;
}

function buildScoreMessage(params: ScoreMessageParams): string {
  const { file, score, effectiveThreshold, baselineScore, passed, isRegression } = params;
  if (!passed) {
    if (isRegression && baselineScore !== undefined) {
      return `BLOCK ${file}: mutation score ${score.toFixed(1)}% < baseline ${baselineScore.toFixed(1)}% (was ${effectiveThreshold}% threshold)`;
    }
    return `BLOCK ${file}: mutation score ${score.toFixed(1)}% < threshold ${effectiveThreshold}%`;
  }
  return `PASS ${file}: mutation score ${score.toFixed(1)}% >= ${effectiveThreshold}%${baselineScore !== undefined ? ` (baseline: ${baselineScore.toFixed(1)}%)` : ''}`;
}

function buildResult(
  status: GateMStatus,
  filesChecked: number,
  scores: Record<string, MutationScore>,
  warnings: string[],
  errors: string[]
): GateMResult {
  return {
    exitCode: status === 'block' ? 1 : 0,
    status,
    filesChecked,
    scores,
    warnings,
    errors,
  };
}

async function runAllRunners(
  groups: Map<string, string[]>,
  timeoutMs: number,
  cwd: string
): Promise<{ scores: Record<string, number | null>; counts: Record<string, MutantCounts> }> {
  const fileScores: Record<string, number | null> = {};
  const counts: Record<string, MutantCounts> = {};

  for (const [, files] of Array.from(groups.entries())) {
    const ext = path.extname(files[0]);
    // #410 fallback: walk ALL runners for the extension in priority order and
    // use the first one that is actually available. A pure-mutmut environment
    // (no pytest-gremlins) thus still gets mutation testing instead of a
    // silent SKIP — the design contract "gremlins 可用→GremlinsRunner，否则
    // MutmutRunner" is honored here, not by registration order alone.
    const runner = await resolveFirstAvailable(ext);
    if (!runner) {
      applyNullScores(files, fileScores);
      continue;
    }

    const result = await runner.run({ files, timeoutMs, cwd });
    applyMutationResult(result, files, fileScores, counts);
  }

  return { scores: fileScores, counts };
}

/**
 * Pick the first AVAILABLE runner for an extension, honoring registration
 * priority. Returns undefined when no registered runner for the extension is
 * installed on this machine.
 */
async function resolveFirstAvailable(ext: string): Promise<MutationRunner | undefined> {
  for (const candidate of resolveRunners(ext)) {
    if (await candidate.isAvailable()) return candidate;
  }
  return undefined;
}

function applyNullScores(files: string[], scores: Record<string, number | null>): void {
  for (const f of files) scores[f] = null;
}

function applyPerFileReport(
  files: string[],
  scores: Record<string, number | null>,
  counts: Record<string, MutantCounts>,
  fileReports: NonNullable<NonNullable<MutationRunOutcome['report']>['files']>,
): void {
  // Every asked-for file starts at null: a reporter that OMITS a file (older Stryker
  // builds skip files with no mutants) must leave it "not measured", not absent -- an
  // absent key became a measured zero downstream (review feasibility FC-01, batch 4).
  applyNullScores(files, scores);
  for (const [fileKey, fileReport] of Object.entries(fileReports)) {
    scores[fileKey] = fileReport.mutationScore;
    // #544: keep the outcome counts the reporter already gave us. Dropping
    // them here is what forced buildMutationScores to invent zeros later.
    counts[fileKey] = {
      mutants: fileReport.nrOfMutants,
      killed: fileReport.nrOfKilledMutants,
      survived: fileReport.nrOfSurvivedMutants,
    };
  }
}

function applyAggregateReport(
  files: string[],
  scores: Record<string, number | null>,
  counts: Record<string, MutantCounts>,
  report: NonNullable<MutationRunOutcome['report']>,
): void {
  const totals: MutantCounts = {
    mutants: report.nrOfMutants,
    killed: report.nrOfKilledMutants,
    survived: report.nrOfSurvivedMutants,
  };
  for (const f of files) {
    scores[f] = report.mutationScore;
    counts[f] = totals;
  }
}

export function applyMutationResult(
  outcome: MutationRunOutcome,
  files: string[],
  scores: Record<string, number | null>,
  counts: Record<string, MutantCounts>,
): void {
  if (outcome.timedOut || outcome.error || !outcome.report) {
    applyNullScores(files, scores);
    return;
  }

  if (outcome.report.files) {
    applyPerFileReport(files, scores, counts, outcome.report.files);
    return;
  }

  applyAggregateReport(files, scores, counts, outcome.report);
}

// ── Main gateway ──

function thresholdSource(ft: FileThreshold): string {
  if (ft.explicitThreshold !== undefined) return 'explicit annotation';
  return ft.isCriticalPath ? 'critical path config' : 'default';
}

function logThresholdDetails(thresholds: FileThreshold[], baseline: MutationBaseline | null): void {
  if (baseline) {
    console.log(`  Loaded baseline (${Object.keys(baseline.scores).length} files)`);
  }
  for (const ft of thresholds) {
    const level = ft.isCriticalPath ? 'critical path' : 'default';
    console.log(`  ${ft.file}: threshold=${ft.threshold}% (${level}, ${thresholdSource(ft)})`);
  }
}

/**
 * Per-file mutant outcome counts, as reported by the runner. Absent fields mean
 * "the runner did not say", which is different from a measured zero -- the whole
 * point of #544 is that those two must not collapse into each other.
 */
export interface MutantCounts {
  mutants?: number;
  killed?: number;
  survived?: number;
}

export function buildMutationScores(
  fileScores: Record<string, number>,
  counts: Record<string, MutantCounts> = {},
): Record<string, MutationScore> {
  const scores: Record<string, MutationScore> = {};
  for (const [file, score] of Object.entries(fileScores)) {
    const c = counts[file];
    const entry: MutationScore = { score } as MutationScore;
    // Only attach what the runner actually reported. Writing `survived: 0` for
    // an unmeasured file is what made a skipped run look like a clean one.
    if (c) {
      if (c.mutants !== undefined) entry.mutants = c.mutants;
      if (c.killed !== undefined) entry.killed = c.killed;
      if (c.survived !== undefined) entry.survived = c.survived;
    }
    scores[file] = entry;
  }
  return scores;
}

/**
 * The subset of a runner report that survivor summarisation needs. Declared
 * structurally rather than as a concrete Stryker type because every runner
 * (Stryker, mutmut, gremlins, go-mutant) normalises to `MutationRunResult`,
 * which carries the same field names -- the summary must work for all of them,
 * not just the TS one.
 */
export interface StrykerReportLike {
  mutationScore: number;
  nrOfMutants: number;
  nrOfKilledMutants: number;
  nrOfSurvivedMutants: number;
  files?: Record<string, {
    mutationScore: number;
    nrOfMutants: number;
    nrOfKilledMutants: number;
    nrOfSurvivedMutants: number;
  }>;
}

/** Per-file mutant outcome detail for the pre-push journal (#544). */
export interface SurvivorSummary {
  /** Files with at least one surviving mutant, worst first, capped by `limit`. */
  survivedByFile: Record<string, number>;
  /**
   * How many files actually had survivors. Present so a capped map can be told
   * apart from a complete one -- a truncated list that looks exhaustive is how
   * "top 20" gets read as "all files".
   */
  filesWithSurvivors: number;
  /** True when `survivedByFile` dropped entries to stay under `limit`. */
  truncated: boolean;
  mutants: number;
  killed: number;
  survived: number;
}

/**
 * Condense a Stryker report into survivor detail (#544).
 *
 * Returns `null` -- never a summary of zeros -- when the report is missing or
 * carries no per-file section. A timed-out or failed run has no measurements,
 * and writing `survived: 0` next to a real-looking score would report
 * "measured: no survivors" for a run that measured nothing. That is the exact
 * shape of false success this project keeps finding, so unknown stays `null`.
 */
export function summarizeSurvivors(
  report: StrykerReportLike | null | undefined,
  options: { limit?: number } = {},
): SurvivorSummary | null {
  if (!report || !report.files) return null;

  const limit = options.limit ?? 20;
  const survivors: Array<[string, number]> = [];
  let mutants = 0;
  let killed = 0;
  let survived = 0;

  for (const [file, entry] of Object.entries(report.files)) {
    const fileSurvived = entry.nrOfSurvivedMutants ?? 0;
    mutants += entry.nrOfMutants ?? 0;
    killed += entry.nrOfKilledMutants ?? 0;
    survived += fileSurvived;
    if (fileSurvived > 0) survivors.push([file, fileSurvived]);
  }

  // Worst first, then by path so equal counts order deterministically.
  survivors.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = survivors.slice(0, limit);

  return {
    survivedByFile: Object.fromEntries(kept),
    filesWithSurvivors: survivors.length,
    truncated: survivors.length > kept.length,
    mutants,
    killed,
    survived,
  };
}

function reportTimeoutFiles(timeoutFiles: string[]): void {
  for (const f of timeoutFiles) {
    console.log(`  SKIP ${f}: mutation testing timed out (score unavailable)`);
  }
}

function finalVerdict(
  evalResult: { evaluations: ScoreEvaluation[]; blocked: boolean },
  evaluableThresholds: FileThreshold[],
  fileScores: Record<string, number>,
  mutantCounts: Record<string, MutantCounts>,
  warnings: string[],
  errors: string[],
): GateMResult {
  const scores = buildMutationScores(fileScores, mutantCounts);
  if (evalResult.blocked) {
    return buildResult('block', evaluableThresholds.length, scores, warnings, errors);
  }
  if (evaluableThresholds.length === 0) {
    return buildResult('skip', 0, {}, warnings, errors);
  }
  return buildResult('pass', evaluableThresholds.length, scores, warnings, errors);
}

export async function runGateM(options: GateMOptions): Promise<GateMResult> {
  const warnings: string[] = [];
  const errors: string[] = [];

  const sourceFiles = filterSourceFiles(options.changedFiles);
  if (sourceFiles.length === 0) {
    return buildResult('skip', 0, {}, warnings, errors);
  }

  await collectTestIntentWarnings(sourceFiles, warnings);

  const thresholds = await determineThresholds(sourceFiles, await loadCriticalPaths(options.criticalPathsPath));
  const baseline = await loadBaseline(options.baselinePath);

  logThresholdDetails(thresholds, baseline);

  const groups = groupByRunner(sourceFiles);
  const { scores: fileScoresNullable, counts: mutantCounts } =
    await runAllRunners(groups, options.timeoutMs, process.cwd());

  const { fileScores, timeoutFiles } = partitionScores(fileScoresNullable);
  if (timeoutFiles.length > 0) {
    warnings.push(`Mutation testing timed out for: ${timeoutFiles.join(', ')}. Run locally for full report.`);
  }

  const evaluableThresholds = thresholds.filter(ft => !timeoutFiles.includes(ft.file));
  const evalResult = evaluateScores(fileScores, evaluableThresholds, baseline);
  for (const msg of evalResult.messages) console.log(`  ${msg}`);

  reportTimeoutFiles(timeoutFiles);
  return finalVerdict(evalResult, evaluableThresholds, fileScores, mutantCounts, warnings, errors);
}

interface PartitionedScores {
  fileScores: Record<string, number>;
  timeoutFiles: string[];
}

function partitionScores(input: Record<string, number | null>): PartitionedScores {
  const fileScores: Record<string, number> = {};
  const timeoutFiles: string[] = [];
  for (const [file, maybeScore] of Object.entries(input)) {
    if (maybeScore === null) {
      timeoutFiles.push(file);
    } else {
      fileScores[file] = maybeScore;
    }
  }
  return { fileScores, timeoutFiles };
}

async function collectTestIntentWarnings(sourceFiles: string[], warnings: string[]): Promise<void> {
  const results = await checkTestIntents(sourceFiles);
  for (const result of results) {
    if (result.missingAnnotations.length > 0) {
      const testFileInfo = result.testFile ? ` (${result.testFile})` : ' (no test file found)';
      warnings.push(
        `Warning: ${result.sourceFile}${testFileInfo} missing annotations: ${result.missingAnnotations.join(', ')}`
      );
    }
  }
}

/**
 * Read the mutation report the runner left on disk and summarise it (#544).
 * Returns null when there is no readable report -- the caller then prints
 * nothing, and the journal field stays absent. Every failure here is silent by
 * design: #544 explicitly requires that missing detail must not turn Gate M
 * itself into a failure.
 */
async function readSurvivorSummary(): Promise<SurvivorSummary | null> {
  try {
    const raw = await fs.readFile('.stryker-report.json', 'utf-8');
    return summarizeSurvivors(JSON.parse(raw) as StrykerReportLike);
  } catch {
    return null;
  }
}

const STATUS_ICON: Record<GateMStatus, string> = {
  pass: '✓',
  skip: '⊘',
  timeout: '⏱',
  block: '✗',
};

export async function main(args: string[]): Promise<number> {
  const options = parseArgs(args);

  if (options.changedFiles.length === 0) {
    console.error('Usage: npx tsx src/mutation/gate-m.ts --changed-files "file1.ts,file2.ts" [--baseline <path>] [--critical-paths <path>]');
    return 1;
  }

  console.log(`Gate M: Mutation Testing (LangAdapter)`);
  console.log(`  Changed files: ${options.changedFiles.length}`);
  console.log(`  Baseline: ${options.baselinePath}`);
  console.log(`  Critical paths: ${options.criticalPathsPath}`);
  console.log(`  Timeout: ${options.timeoutMs}ms`);

  const result = await runGateM(options);

  // #544: survivor detail on a machine-readable line. Printed only when a report
  // exists -- absent means "not measured", never "measured: zero survivors".
  const survivors = await readSurvivorSummary();
  if (survivors) {
    console.log(`GATE_M_SURVIVORS_JSON=${JSON.stringify(survivors)}`);
  }

  logDiagnostics(result.warnings, result.errors);

  console.log(`\n${STATUS_ICON[result.status]} Gate M ${result.status.toUpperCase()} (${result.filesChecked} files checked)`);

  return result.exitCode;
}

/** Print Gate M's warnings and errors. Errors go to stderr. */
function logDiagnostics(warnings: string[], errors: string[]): void {
  if (warnings.length > 0) {
    console.log('\nWarnings:');
    for (const warning of warnings) console.log(`  ⚠ ${warning}`);
  }
  if (errors.length > 0) {
    console.log('\nErrors:');
    for (const error of errors) console.error(`  ✗ ${error}`);
  }
}

const cliArgs = process.argv.slice(2);
if (typeof require !== 'undefined' && require.main === module) {
  main(cliArgs)
    .then(exitCode => {
      if (exitCode !== 0) {
        process.exit(exitCode);
      }
    })
    .catch(err => {
      console.error('Gate M failed:', err.message);
      process.exit(1);
    });
}
