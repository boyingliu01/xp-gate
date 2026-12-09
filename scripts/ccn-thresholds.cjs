/**
 * The CCN thresholds, in one place, because two files must agree on them.
 *
 * `ccn-report.cjs` decides which rows carry a verdict; `ccn-verify.cjs` checks
 * those verdicts. Both carried their own copies of all three constants, each
 * with a comment saying the copies had to stay in step:
 *
 *     Shared by verifyRowCcn and classifyUnverifiedRow, which must agree --
 *     two independent 250s drifting apart would classify the same row
 *     differently depending on which path reached it.
 *
 * The comment was correct and was the whole problem: it named the failure it
 * could not prevent. Nothing made the two copies agree, and the sentence "must
 * agree" is not a mechanism. #927 lists six such pairs across the repo; these
 * three are the ones where a drift produces a wrong VERDICT rather than a
 * cosmetic difference.
 *
 * The constants now have one definition and two importers.
 */

/** Largest span a `lizard` row may claim before it is treated as an artefact. */
const SPAN_ARTEFACT_MAX_LINES = 250;

/** The CCN the gate blocks on. */
const CCN_BLOCK_THRESHOLD = 10;

/**
 * How far below a row's reported start to search for the body.
 *
 * Must exceed SPAN_ARTEFACT_MAX_LINES: a row whose real body sits well inside
 * the span it claims has to be findable. The requirement is asserted below
 * rather than described, because "must exceed" in a comment is how the previous
 * arrangement failed.
 */
const RESCUE_WINDOW_LINES = 400;

if (RESCUE_WINDOW_LINES <= SPAN_ARTEFACT_MAX_LINES) {
  throw new Error(
    `RESCUE_WINDOW_LINES (${RESCUE_WINDOW_LINES}) must exceed ` +
      `SPAN_ARTEFACT_MAX_LINES (${SPAN_ARTEFACT_MAX_LINES}), or the rescue window ` +
      'cannot reach the body of a row whose span is an artefact.',
  );
}

module.exports = { SPAN_ARTEFACT_MAX_LINES, CCN_BLOCK_THRESHOLD, RESCUE_WINDOW_LINES };
