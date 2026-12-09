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
        timeout: 5000,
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
      ...(configPath ? ['--config', configPath] : []),
      ...options.files.flatMap(f => ['--mutate', f]),
    ];

    return runMutationCommand('npx', args, {
      timeoutMs: options.timeoutMs,
      cwd: options.cwd,
      shell: true,
    }, () => this.parseReport(options.cwd));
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

  /**
   * Parse a Stryker JSON report, whichever schema wrote it.
   *
   * Dispatch is on what the report ACTUALLY is, not on what a lenient reader can
   * pull out of it. `asNumber` defaults to 0, so probing a Stryker 9 report for
   * the old top-level fields used to "succeed" with a perfect-looking zero --
   * Gate M then scored the run 0% and blocked every push, and a fully-mutated
   * file was indistinguishable from a dead one (#929).
   */
  private parseReportObject(parsed: Record<string, unknown>): MutationRunResult | null {
    if (typeof parsed.mutationScore !== 'number') return parseSchemaV1Report(parsed);
    return parseLegacyReport(parsed);
  }
}

/**
 * Report written by Stryker 8 and earlier: aggregate counters at the top level,
 * with an optional per-file breakdown.
 */
function parseLegacyReport(parsed: Record<string, unknown>): MutationRunResult | null {
  const mutationScore = parsed.mutationScore;
  if (typeof mutationScore !== 'number') return null;

  const result: MutationRunResult = {
    mutationScore,
    nrOfMutants: asNumber(parsed.nrOfMutants),
    nrOfKilledMutants: asNumber(parsed.nrOfKilledMutants),
    nrOfSurvivedMutants: asNumber(parsed.nrOfSurvivedMutants),
  };

  if (parsed.files && typeof parsed.files === 'object') {
    result.files = parseFilesObject(parsed.files as Record<string, Record<string, unknown>>);
  }

  return result;
}

/**
 * Report written by Stryker 9 (`schemaVersion: "1.0"`): no aggregate counters at
 * all, only `files[path].mutants[]`. The totals are recomputed here using
 * Stryker's own definitions --
 *
 *   detected   = Killed + Timeout
 *   undetected = Survived + NoCoverage
 *   score      = detected / (detected + undetected)
 *
 * -- and CompileError / RuntimeError / Ignored / Pending stay out of the
 * denominator, so a file that failed to compile cannot masquerade as partially
 * covered.
 *
 * Returns null when the shape is unrecognisable: "nothing readable" must remain
 * distinguishable from "nothing survived", or the ambiguity this function exists
 * to remove comes straight back.
 */
function parseSchemaV1Report(parsed: Record<string, unknown>): MutationRunResult | null {
  const filesObj = parsed.files;
  if (!filesObj || typeof filesObj !== 'object') return null;
  const entries = Object.entries(filesObj as Record<string, unknown>);
  if (entries.length === 0) return null;

  const files: NonNullable<MutationRunResult['files']> = {};
  let detected = 0;
  let undetected = 0;

  for (const [file, value] of entries) {
    const mutants = (value as { mutants?: unknown } | null)?.mutants;
    if (!Array.isArray(mutants)) return null;
    const counts = countMutantStatuses(mutants);
    files[file] = {
      mutationScore: scoreOf(counts),
      nrOfMutants: counts.valid,
      nrOfKilledMutants: counts.detected,
      nrOfSurvivedMutants: counts.undetected,
    };
    detected += counts.detected;
    undetected += counts.undetected;
  }

  const valid = detected + undetected;
  return {
    // No valid mutant means nothing was judged; 0 makes the caller block rather
    // than read an absent score as a pass.
    mutationScore: valid > 0 ? (detected / valid) * 100 : 0,
    nrOfMutants: valid,
    nrOfKilledMutants: detected,
    // Every mutant not detected counts as survived, matching pitest-runner's
    // `nrOfMutants - nrOfKilledMutants`. NoCoverage mutants are still mutants
    // nobody killed, and the survivor report is where they must show up.
    nrOfSurvivedMutants: undetected,
    files,
  };
}

/** Mutant tally for one file, using Stryker's own status names. */
interface MutantCounts {
  detected: number;
  undetected: number;
  valid: number;
}

/**
 * Count one file's mutants the way Stryker scores them.
 * @param mutants - the `mutants` array from `files[path]`
 */
function countMutantStatuses(mutants: unknown[]): MutantCounts {
  const count = (status: string): number =>
    mutants.filter((m) => (m as { status?: unknown } | null)?.status === status).length;

  const detected = count('Killed') + count('Timeout');
  const undetected = count('Survived') + count('NoCoverage');
  return { detected, undetected, valid: detected + undetected };
}

/**
 * Percentage of valid mutants that were detected.
 * @param counts - tally produced by {@link countMutantStatuses}
 */
function scoreOf(counts: MutantCounts): number {
  return counts.valid > 0 ? (counts.detected / counts.valid) * 100 : 0;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' ? value : fallback;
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
