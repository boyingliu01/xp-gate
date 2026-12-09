/**
 * The Python health VERDICT, and the wording that must agree with it.
 *
 * Split out of python-health.ts for two reasons that arrive together: the module
 * sat at the 10-export limit (`clean-code.many-exports`), and #910 showed that the
 * verdict and its concluding line had drifted apart — the computation said
 * "healthy", the renderer printed evidence that said otherwise. Keeping the
 * decision, the splitting of issues into blocking and not, and the final line in
 * one file makes that agreement something a reader can check in one screen.
 */


/**
 * Issues that describe a BROKEN install rather than a missing optional convenience.
 *
 * Every issue python-health.ts can push must be classified here, so the list is
 * written against THAT set rather than against intuition:
 *
 *   - `Python 3 not found ...`           -> blocking
 *   - `pip not available ...`            -> blocking (found by this file's first
 *                                           test: "not available" was NOT matched
 *                                           by `not found`, so a broken pip was
 *                                           filed as a non-blocking note)
 *   - `Python X < 3.8.0 minimum ...`     -> blocking
 *   - `No virtual environment detected`  -> note; a system interpreter still works
 *   - `Required tools missing ...`       -> blocking, handled by `missingRequired`
 *                                           rather than by this pattern
 */
const BLOCKING_ISSUE = /not found|not available|minimum/;

/**
 * The overall verdict.
 *
 * `missingRequired` counts only when the tools were actually PROBED. Counting them
 * unconditionally would report "unhealthy" for a repo with nothing for Python tooling
 * to check.
 */
export function isHealthy(
  issues: string[],
  missingRequired: unknown[],
  pythonSignal: boolean,
  inconclusive = false,
): boolean {
  if (issues.some((issue) => BLOCKING_ISSUE.test(issue))) return false;
  // #792: an inconclusive signal cannot be reported as healthy -- nothing was verified.
  if (inconclusive) return false;
  // #910: this used to read `return !pythonSignal || missingRequired.length === 0`.
  // With no Python signal the tools are never probed, so "no required tool is
  // missing" is true by construction -- and an unanswered question was scored as
  // a pass. `gate-status.sh` ranks SKIP above PASS for exactly this reason, and a
  // repository with no Python in it was being told its Python environment was
  // healthy.
  if (!pythonSignal) return false;
  return missingRequired.length === 0;
}

/**
 * The process exit status for a health result.
 *
 * Split from `healthy` because "not healthy" bundles two different things, and
 * only one of them is a failure about the PROJECT (#921):
 *
 *   no Python signal at all   -> "not applicable": nothing to check, exit 0
 *   Python present, broken    -> a real finding, exit 1
 *   Python present, fine      -> exit 0
 *
 * `healthy` must stay false for every non-healthy state -- that is #792's rule,
 * and it is what stops an exhausted walk from being reported as clean. But a
 * batch of mixed-language repositories reported 40 failing Python gates for
 * projects containing no Python at all, because the exit code read `healthy`.
 *
 * @param result the computed health result
 * @returns 0 when there is nothing wrong with this project, 1 when there is
 */
export function exitStatusFor(result: { healthy: boolean; toolProbesRan: boolean }): number {
  if (result.healthy) return 0;
  // Tools are probed only when the project showed a Python signal, so "never
  // probed" means "not a Python project" -- not applicable, and not a failure.
  return result.toolProbesRan ? 1 : 0;
}

/**
 * The concluding line, chosen so it never claims a measurement that did not happen.
 *
 * Kept beside `isHealthy` because the two now have to agree: a verdict of "not
 * healthy" with no explanation is as unhelpful as a false "healthy", and the
 * caller no longer has to reconstruct which reason applied.
 *
 * @param healthy the computed verdict
 * @returns the line to print
 */
export function verdictLine(healthy: boolean): string {
  if (healthy) return '  ✅ Python environment is healthy.';
  return '  ⏭️  Python environment not applicable or not verified — see the notes above.';
}


/**
 * Split issues into the ones that would block and the ones that are notes.
 *
 * #910: the renderer printed every issue under `Issues:` and then said
 * "healthy". The heading now follows this split, so the two cannot disagree:
 * whatever is listed under `Issues:` is what made the verdict negative.
 *
 * @param issues every issue the probe recorded
 * @returns { blocking, notes }
 */
export function partitionIssues(issues: string[]): { blocking: string[]; notes: string[] } {
  return {
    blocking: issues.filter((issue) => BLOCKING_ISSUE.test(issue)),
    notes: issues.filter((issue) => !BLOCKING_ISSUE.test(issue)),
  };
}
