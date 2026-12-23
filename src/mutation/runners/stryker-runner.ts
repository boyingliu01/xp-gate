// @no-test-required: Stryker wrapper — tested via gate-m integration + pre-push Gate M
import { runMutationCommand } from './spawn-with-capture';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type {
  MutationRunner,
  RunMutationOptions,
  MutationRunOutcome,
  MutationRunResult,
} from './types';

const STRYKER_REPORT_PATH = '.stryker-report.json';
const STRYKER_PREPUSH_CONFIG = 'stryker.prepush.conf.json';
const PROBE_TIMEOUT_MS = 5000;

/**
 * Stryker mutation runner for TypeScript files.
 * Extracted from gate-m.ts to follow the LangAdapter pattern.
 */
export class StrykerRunner implements MutationRunner {
  readonly name = 'Stryker';
  readonly extensions = ['ts', 'tsx'];

  async isAvailable(): Promise<boolean> {
    try {
      const { spawnSync } = await import('child_process');
      const result = spawnSync('npx', ['stryker', '--version'], {
        stdio: 'pipe',
        shell: true,
        timeout: PROBE_TIMEOUT_MS,
      });
      return result.status !== null && result.status === 0;
    } catch {
      return false;
    }
  }

  async run(options: RunMutationOptions): Promise<MutationRunOutcome> {
    const configPath = this.resolveConfig(options.cwd);
    const args = [
      'stryker',
      'run',
      ...this.mutateArgs(options),
      // Stryker takes the config file as the LAST POSITIONAL argument; `--config`
      // is not an option it accepts (`error: unknown option '--config'`, #948).
      ...(configPath ? [configPath] : []),
    ];


    return runMutationCommand('npx', args, {
      timeoutMs: options.timeoutMs,
      cwd: options.cwd,
      shell: true,
    }, () => this.parseReport(options.cwd));
  }

  /**
   * The arguments that select which files to mutate.
   *
   * Two defects lived in the previous one-liner (#948), and both made Gate M
   * report a pass over work it had not done:
   *
   *   `options.files.flatMap(f => ['--mutate', f])` produced
   *   `--mutate f1 --mutate f2 --mutate f3`. Stryker's `--mutate` takes ONE
   *   comma-separated value, so a repeated flag keeps only the last one: measured
   *   on a 20-file change set, the run reported PASS while the report covered a
   *   single file.
   *
   *   `--config <path>` is not an option stryker run accepts — it exits with
   *   `error: unknown option '--config'`. Its help states the config file is the
   *   LAST POSITIONAL argument, which is where it now goes.
   *
   * @param options the run's inputs
   * @returns argv entries after `stryker run`
   */
  private mutateArgs(options: RunMutationOptions): string[] {
    // One flag, comma-joined. An empty change set must not produce `--mutate ''`,
    // which stryker reads as a pattern matching nothing.
    const files = options.files.filter(Boolean)
    return files.length > 0 ? ['--mutate', files.join(',')] : []
  }

  private resolveConfig(cwd: string): string | null {
    const configPath = join(cwd, STRYKER_PREPUSH_CONFIG);
    if (existsSync(configPath)) return configPath;
    return null;
  }

  private parseReport(cwd: string): MutationRunResult | null {
    try {
      const content = readFileSync(join(cwd, STRYKER_REPORT_PATH), 'utf-8');
      return this.parseReportObject(JSON.parse(content));
    } catch {
      return null;
    }
  }

  private parseReportObject(parsed: Record<string, unknown>): MutationRunResult | null {
    const legacy = this.parseLegacyAggregate(parsed);
    if (legacy) return legacy;
    // Stryker 9 emits NO aggregate fields at all: only `files[path].mutants[]`.
    return this.aggregateFromMutants(parsed);
  }

  /**
   * The pre-9 shape: aggregate counters at the top level.
   *
   * @param parsed the report object
   * @returns the result, or null when those fields are absent
   */
  private parseLegacyAggregate(parsed: Record<string, unknown>): MutationRunResult | null {
    const mutationScore = asNumber(parsed.mutationScore);
    const nrOfMutants = asNumber(parsed.nrOfMutants);
    const nrOfKilledMutants = asNumber(parsed.nrOfKilledMutants);
    const nrOfSurvivedMutants = asNumber(parsed.nrOfSurvivedMutants);

    if (isNaN(mutationScore) || isNaN(nrOfMutants)) return null;

    const result: MutationRunResult = {
      mutationScore,
      nrOfMutants,
      nrOfKilledMutants,
      nrOfSurvivedMutants,
    };

    if (parsed.files && typeof parsed.files === 'object') {
      result.files = parseFilesObject(parsed.files as Record<string, Record<string, unknown>>);
    }

    return result;
  }

  /** Fold one file's mutants into the running tally and per-file result. */
  private aggregateFile(
    tally: { total: number; killed: number; survived: number },
    files: NonNullable<MutationRunResult['files']>,
    file: string,
    data: Record<string, unknown>,
  ): void {
    const mutants = Array.isArray(data.mutants) ? data.mutants : [];
    if (mutants.length === 0) return;
    const counts = countMutantStatuses(mutants);
    tally.total += mutants.length;
    tally.killed += counts.killed;
    tally.survived += counts.survived;
    files[file] = {
      mutationScore: (counts.killed / mutants.length) * 100,
      nrOfMutants: mutants.length,
      nrOfKilledMutants: counts.killed,
      nrOfSurvivedMutants: counts.survived,
    };
  }

  /**
   * Stryker 9 shape: aggregate `files[path].mutants[]` into the same counters.
   *
   * Measured (#929): a real Stryker 9 report for a project the CLI scored at
   * 72.22% carries 144 mutants (104 killed, 36 survived, 4 no-coverage) and NO
   * top-level fields. Reading it through the legacy path produced 0.0%, which
   * Gate M compared against a 60% threshold and blocked every push.
   *
   * The denominator is EVERY mutant, including NoCoverage -- measured against the
   * issue's report: 104 killed / 144 total = 72.22%, which is exactly the figure
   * Stryker's own CLI printed. Dividing by (killed + survived) instead gives
   * 74.29%, a score the tool never reported; agreeing with the tool matters more
   * than being generous, because Gate M's threshold is quoted in the tool's terms.
   *
   * @param parsed the report object
   * @returns the aggregated result, or null when there is nothing to aggregate
   */
  private aggregateFromMutants(parsed: Record<string, unknown>): MutationRunResult | null {
    const filesObj = parsed.files;
    if (!filesObj || typeof filesObj !== 'object') return null;

    let killed = 0;
    let survived = 0;
    let total = 0;
    const files: NonNullable<MutationRunResult['files']> = {};

    const tally = { total, killed, survived };
    for (const [file, data] of Object.entries(filesObj as Record<string, Record<string, unknown>>)) {
      this.aggregateFile(tally, files, file, data);
    }
    total = tally.total;
    killed = tally.killed;
    survived = tally.survived;

    if (total === 0) return null;
    return {
      // Same denominator Stryker uses for its own printed score: every mutant.
      mutationScore: (killed / total) * 100,
      nrOfMutants: total,
      nrOfKilledMutants: killed,
      nrOfSurvivedMutants: survived,
      files,
    };
  }
}

/**
 * The bucket each Stryker mutant status contributes to. A Map, not a plain
 * object: the status comes from untrusted report JSON, and a plain-object
 * index would let a prototype key (`toString`, `constructor`) resolve to an
 * inherited truthy member -- the previous if/else chain was immune. Unknown
 * statuses are absent so they add to nothing, as before.
 */
const MUTANT_STATUS_BUCKET = new Map<string, 'killed' | 'survived' | 'noCoverage'>([
  ['Killed', 'killed'],
  ['Timeout', 'killed'],
  ['Survived', 'survived'],
  ['NoCoverage', 'noCoverage'],
]);

/**
 * Count the mutant statuses Stryker 9 records per file.
 *
 * `Timeout` counts as killed: Stryker's own score treats a mutant the suite could
 * not finish as detected, and disagreeing would make this gate's number differ
 * from the tool the operator is reading.
 *
 * @param mutants the raw `files[path].mutants` array
 * @returns counts per status
 */
function countMutantStatuses(mutants: unknown[]): { killed: number; survived: number; noCoverage: number } {
  const counts = { killed: 0, survived: 0, noCoverage: 0 };
  for (const m of mutants) {
    const status = (m as Record<string, unknown>).status;
    const bucket = MUTANT_STATUS_BUCKET.get(status as string);
    if (bucket) counts[bucket] += 1;
  }
  return counts;
}

/**
 * A numeric field, or NaN when it is absent or not a number.
 *
 * The fallback used to be `0`, which made the `isNaN` guards downstream dead
 * code: a report with no aggregate field was read as "zero mutants, zero score"
 * instead of "unreadable" (#929). Stryker 9 stopped emitting those fields, so
 * every project scored 0.0% and Gate M blocked every push.
 *
 * @param value the raw field
 * @returns the number, or NaN when the field carries no number
 */
function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : NaN;
}

function parseFilesObject(
  filesObj: Record<string, Record<string, unknown>>
): Record<string, { mutationScore: number; nrOfMutants: number; nrOfKilledMutants: number; nrOfSurvivedMutants: number }> {
  const files: Record<string, { mutationScore: number; nrOfMutants: number; nrOfKilledMutants: number; nrOfSurvivedMutants: number }> = {};
  for (const [file, data] of Object.entries(filesObj)) {
    files[file] = {
      mutationScore: asNumber(data.mutationScore),
      nrOfMutants: asNumber(data.nrOfMutants),
      nrOfKilledMutants: asNumber(data.nrOfKilledMutants),
      nrOfSurvivedMutants: asNumber(data.nrOfSurvivedMutants),
    };
  }
  return files;
}
