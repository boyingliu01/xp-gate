/**
 * The Delphi protocol's documented defaults, in one place.
 *
 * ## Why this module exists
 *
 * `DEFAULT_THRESHOLD_PERCENT` was defined in three files and `DEFAULT_MAX_ROUNDS`
 * in two, each with its own comment explaining why *that* file needed it. All
 * three comments were reasonable and all three copies had the same value, which
 * is exactly what made the arrangement look safe.
 *
 * It is not. #927 measured what happens next: change the runner's 90 and the
 * settings screen still shows 90, so the operator is told a threshold the runner
 * does not use. Nothing fails, nothing warns, and the review quietly runs at a
 * bar nobody chose. The same shape as #918 (six copies of a library search) and
 * #926 (three copies of a file enumerator).
 *
 * The copies are gone rather than guarded. A check that reports duplication
 * needs a rule for what counts as duplication, and "the same fact in two files"
 * has no mechanical definition -- #927 records four routes that were tried and
 * measured, and why each was rejected. Removing the second copy needs no such
 * rule.
 *
 * ## What belongs here
 *
 * Only values the PROTOCOL defines: the ones a user must get the same answer for
 * whether they read the runner, the settings screen or the CLI. Not tuning knobs
 * that happen to share a name.
 */

/** Delphi's approval bar: the share of seats that must approve. */
export const DEFAULT_THRESHOLD_PERCENT = 90;

/** Rounds before the panel stops and reports whatever consensus it reached. */
export const DEFAULT_MAX_ROUNDS = 5;
