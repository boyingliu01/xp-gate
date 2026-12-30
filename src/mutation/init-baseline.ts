import fs from 'fs/promises';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);
const BASELINE_INIT_TIMEOUT_MS = 600000;

export interface MutantStatus {
  id: string;
  mutatorName: string;
  replacement: string;
  location: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
  status: string;
}

export interface StrykerFileReport {
  source: string;
  mutants: MutantStatus[];
}

export interface StrykerReport {
  schemaVersion: string;
  thresholds: {
    high: number;
    low: number;
    break: number | null;
  };
  files: Record<string, StrykerFileReport>;
}

export interface MutationScoreEntry {
  score: number;
  mutants: number;
  killed: number;
  survived: number;
}

export interface MutationBaseline {
  version: string;
  generatedAt: string;
  source: 'local' | 'ci';
  scores: Record<string, MutationScoreEntry>;
}

export function parseArgs(args: string[] = process.argv.slice(2)): { filesPattern: string; source: 'local' | 'ci' } {
  let filesPattern = 'src/**/*.ts';
  let source: 'local' | 'ci' = 'local';

  for (let i = 0; i < args.length; i++) {
    const step = applyArg(args, i);
    if (step.filesPattern !== undefined) filesPattern = step.filesPattern;
    if (step.source !== undefined) source = step.source;
    i += step.consumed;
  }
  return { filesPattern, source };
}

/**
 * Apply the flag at `i`.
 *
 * The value is consumed from the NEXT position so it is never re-read as a flag, and a
 * flag with no value is ignored rather than taking `undefined` -- a silent default is
 * safer than a pattern of "undefined".
 */
function applyArg(args: string[], i: number) {
  const value = args[i + 1];
  const hasValue = value !== undefined;
  if (args[i] === '--files' && hasValue) return { filesPattern: value, consumed: 1 };
  if (args[i] === '--source' && hasValue) return { source: value as 'local' | 'ci', consumed: 1 };
  return { consumed: 0 };
}

async function scanFiles(dir: string, results: string[], basePath: string): Promise<void> {
  // THROW, do not warn and continue. A baseline is a record of what was measured, and
  // one built from a partial tree silently omits every file that directory contained --
  // those files then score as "no surviving mutants" for the rest of their lives. The
  // previous `console.warn` + `return` said the failure "is reported", but a warning
  // scrolls past and the artifact it produced looked complete (review FC-01).
  const entries = await readEntriesOrThrow(dir);

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) await scanFiles(fullPath, results, basePath);
    else if (entry.isFile()) results.push(path.relative(basePath, fullPath));
  }
}

/**
 * Read a directory's entries, converting a failure into the named error.
 *
 * The guard lives with the IO (see ioFailureOnWrite for why), and `scanFiles` keeps the
 * traversal. Splitting them is what brings the walk below its ratchet without moving the
 * try away from the readdir.
 *
 * @param dir directory to read
 */
async function readEntriesOrThrow(dir: string): Promise<import('fs').Dirent[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })) as unknown as import('fs').Dirent[];
  } catch (err) {
    throw ioFailure('read directory', dir, err);
  }
}

/** Whether a relative path is a source file this baseline should score. */
export function isSourceFile(file: string): boolean {
  return (
    file.endsWith('.ts') &&
    !file.endsWith('.d.ts') &&
    !file.endsWith('.test.ts') &&
    !file.includes('/__tests__/') &&
    !file.includes('/adapters/')
  );
}

async function getSourceFiles(pattern: string): Promise<string[]> {
  const baseDir = process.cwd();
  const allFiles: string[] = [];

  const patternParts = pattern.split('/');
  const baseSearchDir = path.join(baseDir, patternParts[0]);

  await scanFiles(baseSearchDir, allFiles, baseDir);

  return allFiles.filter(isSourceFile);
}

async function runStryker(): Promise<void> {
  console.log('Running Stryker mutation testing...');
  try {
    const { stdout, stderr } = await execAsync('npx stryker run', {
      cwd: process.cwd(),
      timeout: BASELINE_INIT_TIMEOUT_MS
    });
    console.log(stdout);
    if (stderr) {
      console.error(stderr);
    }
  } catch {
    console.log('Stryker finished (possible threshold violations).');
  }
}

/**
 * The message for a failed IO step, naming what was attempted and where.
 *
 * Only the MESSAGE is shared. The try/catch stays in the function that performs the IO:
 * `clean-code.missing-error-handling` looks for a guard INSIDE the function holding the
 * operation, and moving the IO into a wrapper to avoid repeating one `try` made three
 * functions read as unguarded. The rule was right -- a caller cannot see a guard that
 * lives one call away when it reads the function alone.
 *
 * @param what the operation, for the message
 * @param path the path it acted on
 * @param err the underlying failure
 */
function ioFailure(what: string, path: string, err: unknown): Error {
  return new Error(`cannot ${what} ${path}: ${errMessage(err)}`);
}

/**
 * The Stryker report, parsed -- or an error naming the file.
 *
 * `readJsonOrFail` owns the try/catch: the guard still sits with the read (see
 * ioFailureOnWrite for why the rule wants it there), while this function stays a single
 * call, which is the shape its baseline records.
 *
 * A report that cannot be read or parsed must not become an empty baseline: that would
 * record "no mutations measured" for a file that was never scored.
 */
function parseStrykerReport(reportPath: string): Promise<StrykerReport> {
  return readJsonOrFail(reportPath, 'read or parse the Stryker report at') as Promise<StrykerReport>;
}

/**
 * Read and parse a JSON file, converting any failure into the named error.
 *
 * @param filePath what to read
 * @param what the operation, for the message
 */
async function readJsonOrFail(filePath: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf-8'));
  } catch (err) {
    throw ioFailure(what, filePath, err);
  }
}

/** The message of a thrown value, which is not always an `Error`. */
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function calculateScore(entry: StrykerFileReport): MutationScoreEntry {
  const total = entry.mutants.length;
  const killed = entry.mutants.filter(m => m.status === 'Killed').length;
  const survived = entry.mutants.filter(m => m.status === 'Survived').length;

  return {
    score: total > 0 ? parseFloat(((killed / total) * 100).toFixed(1)) : 100,
    mutants: total,
    killed,
    survived
  };
}

export function buildBaseline(
  report: StrykerReport,
  sourceFiles: string[],
  source: 'local' | 'ci'
): MutationBaseline {
  const scores: Record<string, MutationScoreEntry> = {};

  for (const [filePath, fileReport] of Object.entries(report.files)) {
    const relativePath = filePath.replace(/^\//, '');
    if (sourceFiles.includes(relativePath) || sourceFiles.some(sf => relativePath.endsWith(sf))) {
      scores[relativePath] = calculateScore(fileReport);
    }
  }

  return {
    version: '1.0',
    generatedAt: new Date().toISOString(),
    source,
    scores
  };
}

async function saveBaseline(baseline: MutationBaseline, outputPath: string): Promise<void> {
  // Reporting success for an unwritten baseline would send the caller on to commit
  // scores that are not on disk.
  await ioFailureOnWrite(outputPath, JSON.stringify(baseline, null, 2));
}

/**
 * Write `text` to `outputPath`, converting a failure into the named error.
 *
 * The try/catch lives HERE and not in `saveBaseline`: the rule looks for a guard inside
 * the function that holds the IO, and this is that function. Its ratchet is 1, which one
 * try satisfies.
 *
 * @param outputPath destination
 * @param text contents
 */
async function ioFailureOnWrite(outputPath: string, text: string): Promise<void> {
  try {
    await fs.writeFile(outputPath, text);
  } catch (err) {
    throw ioFailure('write the baseline to', outputPath, err);
  }
}

async function main(): Promise<void> {
  const { filesPattern, source } = parseArgs();

  console.log(`Scanning source files with pattern: ${filesPattern}`);
  const sourceFiles = await getSourceFiles(filesPattern);
  console.log(`Found ${sourceFiles.length} source files`);

  await runStryker();

  const reportPath = path.join(process.cwd(), 'reports', 'mutation', 'report.json');
  console.log(`Parsing Stryker report: ${reportPath}`);

  const report = await parseStrykerReport(reportPath);
  const baseline = buildBaseline(report, sourceFiles, source);

  const outputPath = path.join(process.cwd(), '.mutation-baseline.json');
  await saveBaseline(baseline, outputPath);

  console.log(`Mutation baseline saved to ${outputPath}`);
  console.log(`Total files: ${Object.keys(baseline.scores).length}`);
  console.log(`Average score: ${
    Object.values(baseline.scores).reduce((sum, e) => sum + e.score, 0) /
    (Object.keys(baseline.scores).length || 1)
  }%`);
}

if (typeof require !== 'undefined' && require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Failed to initialize mutation baseline: ${message}`);
    process.exit(1);
  });
}
