import * as fs from 'node:fs';
import { analyze, getAdapterForFile } from './analyzer';
import { formatConsole, formatJSON, formatSARIF } from './reporter';
import { loadConfig, setActiveConfig } from './config';
import { getAllPrincipleRules } from './rules';
import { isDirectExecution } from './direct-execution.js';
import { statSync } from 'node:fs';

interface CLIOptions {
  files: string[];
  format: 'console' | 'json' | 'sarif';
  changedOnly: boolean;
  showScore: boolean;
  /** Explicit `.principlesrc` path; falls back to git-toplevel/cwd lookup. */
  configPath?: string;
}

const VALID_FORMATS: readonly string[] = ['json', 'console', 'sarif'] as const;

/**
 * Split a `--files` value into paths.
 *
 * Splits on ANY whitespace, not just spaces. `find ... | head -50` produces a
 * newline-separated list, and CI passed it quoted, so the whole blob arrived as
 * one argument. `.split(' ')` kept it whole, the path could never resolve,
 * nothing was analysed, and the run fell through to the console/empty path --
 * writing "No violations found" into a file the workflow called
 * principles.sarif (#623).
 */
function splitFileList(value: string): string[] {
  // #821: `@path` means "the list is in this file". `lib/principles.js` writes one
  // whenever the inline list would exceed ARGV_CHAR_BUDGET (6000 chars) and passes
  // `--files @<tmpfile>`, documenting it as the engine's own hand-off form -- which
  // the engine never implemented. The literal `@/tmp/...txt` matched no file, so the
  // run checked nothing and reported "✓ No violations found / Files checked: 0"
  // with exit 0. Measured: 5 files -> 25 violations, 60 -> 217, 134 -> clean.
  //
  // This is #623 one level down: a separator the producer emitted and the consumer
  // did not read. The failure was silent both times.
  // The whole decision lives in the helper: this function's ratchet is 1, which
  // means no branch of its own, and the branch IS the subject here.
  return parseFileArgument(value);
}

/**
 * Split a `--files` value, resolving the `@list` form first.
 *
 * One place for both steps: a list file and an inline list differ only in where the
 * text comes from, so the source is resolved and then split once.
 *
 * @param value the raw `--files` argument
 * @returns the paths it names
 */
export function parseFileArgument(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith('@')) return splitListContents(readFileList(trimmed.slice(1)));
  return splitListContents(trimmed);
}

/**
 * Split list text into paths, one path per line or per whitespace run.
 *
 * Both separators must keep working: lib/principles.js writes one path per line
 * ('\n'), and a list with several paths on one line was handled before (#821 pinned
 * it). What must NOT happen is splitting a single path that CONTAINS a space --
 * `src copy/a.py` became `src` and `copy/a.py`, the first is a directory, the analyser
 * refuses directories, and the whole gate exited 2 leaving every other file unchecked
 * (#938).
 *
 * The existence test is what tells the two apart, and it applies to the inline form
 * for the same reason it applies to a line of the list file. Shared here so neither
 * caller can be fixed without the other.
 *
 * @param text the raw list text
 * @returns the paths it names
 */
function splitListContents(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  if (fs.existsSync(trimmed)) return [trimmed];
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => (fs.existsSync(line) ? [line] : line.split(/\s+/).filter(Boolean)));
}

/**
 * The paths listed in a file, one per line or space-separated.
 *
 * Throws rather than returning []: an unreadable list is the difference between
 * "nothing to check" and "the list never arrived", and returning an empty array here
 * is exactly the silent no-op this form exists to prevent.
 *
 * @param listPath file written by the CLI caller
 * @returns the paths it names
 */
function readFileList(listPath: string): string {
  let text: string;
  try {
    text = fs.readFileSync(listPath, 'utf-8');
  } catch (err) {
    throw new Error(
      `--files @${listPath}: cannot read the file list (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return text;
}

/**
 * The options that take a value, and what to do with it.
 *
 * Table-driven so adding a flag is a row rather than another `case` arm: the
 * switch this replaces carried one branch per option, which is what pushed the
 * measured complexity of the function past the Gate 3 threshold.
 */
const VALUE_OPTIONS: Record<string, (options: CLIOptions, value: string) => void> = {
  '--files': (options, value) => {
    options.files = splitFileList(value);
  },
  // An unrecognised format is ignored rather than rejected, so a typo degrades
  // to the default console output instead of an empty SARIF file.
  '--format': (options, value) => {
    if (VALID_FORMATS.includes(value)) options.format = value as CLIOptions['format'];
  },
  // Previously absent, so `--config .principlesrc` was silently filed into
  // `files` and the path was analysed as if it were source (#457).
  '--config': (options, value) => {
    options.configPath = value;
  },
};

/** The boolean flags, and the field each one sets. */
const FLAG_OPTIONS: Record<string, keyof CLIOptions> = {
  '--changed-only': 'changedOnly',
  '--show-score': 'showScore',
};

/** One loop body of parseArgs: a value option, a flag, or a bare path. */
function parseOneArg(
  args: string[],
  i: number,
  options: CLIOptions,
): number {
  const arg = args[i];
  const valueOption = VALUE_OPTIONS[arg];
  if (valueOption) {
    const value = args[i + 1];
    if (value !== undefined) valueOption(options, value);
    return i + 1;
  }
  const flagField = FLAG_OPTIONS[arg];
  if (flagField) {
    (options[flagField] as boolean) = true;
    return i;
  }
  // A bare path accumulates instead of being dropped.
  if (!arg.startsWith('--')) options.files.push(arg);
  return i;
}

export function parseArgs(args: string[]): CLIOptions {
  const options: CLIOptions = {
    files: [],
    format: 'console',
    changedOnly: false,
    showScore: false
  };

  for (let i = 0; i < args.length; i++) {
    i = parseOneArg(args, i, options);
  }

  return options;
}

function getAllRules() {
  return getAllPrincipleRules();
}

export { getAllRules };

/**
 * Report a run that could not examine everything it was asked to.
 *
 * A file the checker could not read is not a file it found clean. Before #623,
 * `analyze` filed read failures in `result.errors` and nothing ever read that
 * array: the run exited 0 and printed a clean report, which CI's SARIF step then
 * archived. That is how `Analysis failed: Could not read file: ...` appeared in
 * the log while the step still produced a report.
 *
 * Naming the paths matters as much as the exit status -- an operator needs to
 * know WHICH files were never looked at.
 */
function reportIncomplete(errors: string[]): void {
  console.error(`Analysis incomplete: ${errors.length} file(s) could not be examined`);
  for (const err of errors) console.error(`  ${err}`);
}

/**
 * The usage error for a run that was given nothing to check.
 *
 * Returns 2, not 1. Under this module's contract exit 1 asserts "I examined
 * files and found ERROR-severity violations". A gate that sees 1 with an empty
 * report reads it as a clean pass, so returning 1 here would let a miswired hook
 * announce PASSED having checked nothing at all.
 */
const USAGE_EXIT = 2;

function usageMessage(): void {
  console.error('Usage: principles-checker --files <file1> <file2> ... [--format console|json|sarif] [--changed-only] [--config <path>]');
}

/**
 * Decide the exit status for a completed analysis.
 *
 * Split out of `main` so the status contract lives in one place and can be read
 * without following the run:
 *
 *   2 - a file could not be examined (this module's "could not examine")
 *   1 - the analysis completed and found ERROR-severity violations
 *   0 - the analysis completed and found none
 *
 * 1 is deliberately narrow. Returning 1 for any violation made info/warning
 * noise (e.g. magic-numbers `info`) look like a tool failure: Gate 4 treats a
 * non-zero exit as "checker execution failed" and downgrades itself to SKIPPED,
 * silently disabling the gate.
 */
/** The summary fields the verdict depends on. */
interface VerdictInputs {
  errorCount: number;
  filesChecked?: number;
  unanalysedFiles?: number;
}

/**
 * No file in the run could be read by any rule.
 *
 * #975: "every file was unanalysable" and "examined and clean" are different
 * statements. `filesChecked` counts both analysed and unanalysed files, so the
 * unanalysed count is what tells them apart -- without it a PHP-only project got
 * a clean verdict while the console said NOT ANALYSED.
 */
function nothingWasAnalysed(summary: VerdictInputs): boolean {
  const { filesChecked = 0, unanalysedFiles = 0 } = summary;
  return filesChecked > 0 && unanalysedFiles === filesChecked;
}

/** The verdict for a run that completed without read errors, as an exit code. */
function verdictWithoutErrors(summary: VerdictInputs): number {
  if (nothingWasAnalysed(summary)) return 2;
  return summary.errorCount > 0 ? 1 : 0;
}

function exitStatusFor(result: {
  errors: string[];
  summary: VerdictInputs;
}): number {
  if (result.errors.length > 0) {
    reportIncomplete(result.errors);
    return 2;
  }
  return verdictWithoutErrors(result.summary);
}

/**
 * Reject a DIRECTORY passed where a file is expected.
 *
 * `--files src/utils` (or any bare directory path) reached `analyze`, which
 * could not read it, filed NO error, and reported `Files checked: 0` with
 * "✓ No violations found" and exit 0. That is the same false-clean shape #623
 * fixed for unreadable files, except an unreadable file at least produced
 * "Analysis incomplete"; a directory produced silence because reading it fails
 * differently from opening a file.
 *
 * Returns the offending paths so the caller can name them. An operator who
 * points the checker at a directory needs to be told to expand it or use the
 * gate wrapper, not handed a pass.
 */
function findDirectories(paths: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const p of paths) {
    try {
      if (statSync(p).isDirectory()) dirs.push(p);
    } catch {
      // Missing paths are analyze()'s job to report, not this check's.
    }
  }
  return dirs;
}

/**
 * Reject a usage the checker cannot honestly answer, reporting why.
 *
 * Two cases, one decision: nothing was analysed, so "no violations found" would
 * be a claim about files that were never read. An empty argument list is a
 * usage error; so is a directory handed in where a file was expected — the
 * latter previously reached `analyze`, which could not read it, filed NO error,
 * and reported `Files checked: 0` with "✓ No violations found" and exit 0. That
 * is the same false-clean shape #623 fixed for unreadable files, except a
 * directory produced silence because reading it fails differently from opening
 * a file.
 *
 * Returns true when it has reported and the caller must stop.
 */
function refuseUnanalysableInput(files: readonly string[]): boolean {
  if (files.length === 0) {
    usageMessage();
    return true;
  }
  const directories = findDirectories(files);
  if (directories.length === 0) return false;
  console.error(
    `Cannot analyse a directory: ${directories.length} path(s) are directories, not files`,
  );
  for (const dir of directories) console.error(`  ${dir}`);
  console.error('Pass individual files, or run the gate wrapper: xp-gate check 4 <dir>');
  return true;
}

export async function main(args: string[]): Promise<number> {
  const options = parseArgs(args);

  if (refuseUnanalysableInput(options.files)) return USAGE_EXIT;

  // Install the loaded config so rules read the PROJECT's thresholds. The
  // previous `await loadConfig();` discarded the result, so `.principlesrc` was
  // parsed and thrown away while the built-in defaults were enforced (#457).
  setActiveConfig(await loadConfig(options.configPath));

  const rules = getAllRules();
  const result = await analyze(options.files, rules, getAdapterForFile);

  const formatters: Record<string, (r: typeof result) => string> = {
    json: formatJSON,
    sarif: formatSARIF,
    console: formatConsole,
  };
  console.log(formatters[options.format](result));

  return exitStatusFor(result);
}

// Support both CJS (require.main === module) and ESM (import.meta.url) runtimes.
// npx tsx loads files via import() making require.main unreliable.
//
// The implementation lives in ./direct-execution.ts so the identical guard can be
// shared with boy-scout.ts without either module exceeding the 10-export limit.
// Re-exported here because it is part of this module's public contract (#444).
export { isDirectExecution } from './direct-execution.js';

const args = process.argv.slice(2);
if (isDirectExecution(process.argv[1], import.meta.url)) {
  main(args)
    .then(exitCode => {
      // #917: this used to be `if (exitCode !== 0) process.exit(exitCode)`, which
      // left 0 to fall out of the event loop. That reads as "0 is the natural
      // exit", but the contract is not symmetric: an unresolved promise leaves
      // the process status at 0 as well, so every path that RESOLVED — including
      // one whose status was never computed — exited 0. The status is now set
      // from the one value `main` exists to return, on both branches.
      //
      // `exitCode` is used rather than `process.exit(0)` so a pending stdout flush
      // still completes on the clean path.
      process.exitCode = exitCode;
    })
    .catch(err => {
      console.error('Analysis failed:', err.message);
      // Exit 2, not 1. Gate 4 decides by testing the exit status, and exit 1 now
      // means "the checker ran and found ERROR-severity violations". Reusing 1 for
      // a crash would make a genuine finding indistinguishable from a broken tool,
      // and the gate's `else` branch SKIPs -- releasing exactly the most serious
      // violations. 2 is this repo's existing convention for a runtime error:
      // src/gates/gate-8.ts and gate-9.ts both SKIP on exit >= 2 and treat 1 as a
      // real finding.
      process.exit(2);
    });
}
