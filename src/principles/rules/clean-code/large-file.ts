import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';

const DEFAULT_LARGE_FILE_LINE_LIMIT = 1150;

export const largeFileRule: Rule = {
  id: 'clean-code.large-file',
  name: 'Large File Rule',
  // Static field mirrors the built-in default. The ENFORCED value comes from
  // getActiveConfig() inside check(), so `.principlesrc` is honoured (#457).
  threshold: DEFAULT_LARGE_FILE_LINE_LIMIT,
  severity: 'warning',
  check: checkLargeFile,
};

/** The part of an adapter this rule consumes. */
interface TypedAdapter {
  countLines?: (file: string) => number | undefined;
  /** The file's text, when the adapter exposes it. Used only for #923's annotation. */
  fileContent?: string;
  content?: string;
}

/**
 * The accepted-size declaration, e.g.
 *
 *     // allow: SIZE_OK - this module's bulk is the declarative gate registry
 *
 * The REASON is required (`(\S| ){3,}` after the dash). A bare opt-out is how a
 * rule stops meaning anything, and the convention this mirrors
 * (`gate-runner.js:669`) always carries one.
 */
const SIZE_EXEMPTION = /allow:\s*SIZE_OK\s+-\s+\S/;

/**
 * Whether this file's size is not a finding.
 *
 * Two ways: it is under the threshold, or its size is a debt the project has
 * already declared (#923). Split out because the second condition added a branch
 * to `checkLargeFile`, which the complexity ratchet pins at its recorded value.
 *
 * @param lineCount lines in the file
 * @param threshold the configured maximum
 * @param adapter the adapter the rule was given
 * @returns true when there is nothing to report
 */
function isAcceptableSize(lineCount: number, threshold: number, adapter: unknown): boolean {
  return lineCount <= threshold || declaresSizeDebt(adapter);
}

/**
 * Whether the file declares its size as an accepted debt.
 *
 * #923: `large-file` and Boy Scout combine into a lock. One accepted size
 * warning puts a file in the "<=5 warnings must clear to zero" band, and the only
 * way to clear a size warning is to split the file -- so the file becomes
 * impossible to touch for any unrelated change. Measured: `boy-scout
 * --modified-files doctor.js` returned BLOCK for a file nobody had modified.
 *
 * The exemption covers `large-file` ONLY. Every other rule still judges the
 * file, and a NEW warning on it still blocks -- an accepted size is not an
 * accepted bug.
 *
 * @param adapter the adapter the rule was given
 * @returns true when the debt has been declared
 */
function declaresSizeDebt(adapter: unknown): boolean {
  const view = adapter as TypedAdapter;
  const text = view.fileContent ?? view.content ?? '';
  return SIZE_EXEMPTION.test(text);
}

/** The default ceiling when the config names none. */
const DEFAULT_MAX_LINES = 500;

/**
 * Report a file over its line ceiling.
 *
 * A `countLines` that returns nothing is treated as 0 lines rather than as an error: an
 * adapter that cannot count has no evidence AGAINST the file, and inventing a violation
 * from a missing measurement is the defect this gate exists to prevent.
 */
function checkLargeFile(file: string, adapter: unknown): Violation[] {
  // Read the ACTIVE config per invocation. Snapshotting it at module load was #457:
  // a project's `.principlesrc` threshold was parsed but never applied.
  const settings = getActiveConfig().rules['clean-code']['large-file'];
  const threshold = settings.threshold ?? DEFAULT_MAX_LINES;
  const lineCount = (adapter as TypedAdapter).countLines?.(file) ?? 0;
  if (isAcceptableSize(lineCount, threshold, adapter)) return [];
  return [{
    file,
    line: 1,
    ruleId: 'clean-code.large-file',
    message: `File is too large: ${lineCount} lines (maximum: ${threshold})`,
    severity: (settings.severity as Severity) ?? 'warning',
  }];
}
