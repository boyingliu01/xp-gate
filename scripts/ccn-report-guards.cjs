/**
 * Guard rails for a lizard measurement.
 *
 * Both exist because a WRONG number is worse than a missing one: an empty result read as
 * "no functions" drops a file from the baseline, and a truncated one drops every function
 * lizard had not reached yet. Either way the ratchet silently stops protecting code
 * nobody measured.
 */

const fs = require('fs');
const path = require('path');

/** Whether this path is a readable regular file. */
function isReadableFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Throw unless an EMPTY result really means "zero functions here".
 *
 * lizard exits ZERO and prints NOTHING for a path it cannot read (measured:
 * `lizard --csv /nope/zzz.js`), so empty output alone cannot mean "no functions" --
 * that reading silently drops an unmeasurable file from the baseline and the ratchet.
 * The exit status is not a usable signal either, so the file is confirmed readable.
 */
function requireEmptyOutputIsReal({ err, root, relPath, withStderr }) {
  if (err) {
    throw new Error(`no measurable output for ${relPath} (lizard exited ${err.code || 'with an error'})${withStderr}`);
  }
  if (!isReadableFile(path.join(root, relPath))) {
    throw new Error(`lizard reported nothing for ${relPath}, which is not a readable file — treating as measurement failure, not a zero-function file`);
  }
}

/**
 * Throw when lizard was killed mid-write.
 *
 * Partial output alongside a hard failure (a timeout or a kill) is a TRUNCATED
 * measurement, not a result. lizard's documented non-zero exits for warnings come with
 * COMPLETE output, so a kill or timeout signal is the signal to distrust the rows:
 * accepting them would silently drop every function lizard had not reached yet.
 */
function requireNotTruncated({ err, relPath }) {
  if (!err) return;
  // `ETIMEDOUT` is checked explicitly. Measured with `spawnSync(..., { timeout })`:
  // `signal` is set to SIGTERM but `killed` is UNDEFINED, so a guard written against
  // `killed` alone would miss a timeout entirely. `signal` happens to cover this case,
  // and naming the code keeps it covered if Node ever stops sending the signal (review
  // FC-02).
  const timedOut = err.code === 'ETIMEDOUT';
  if (!err.killed && !err.signal && !timedOut) return;
  throw new Error(`lizard was killed while measuring ${relPath} (${err.signal || err.code || 'timeout'}); output is truncated`);
}

/** Whether the baseline is an object we can read entries from. */
function isBaselineObject(baseline) {
  return baseline && typeof baseline === 'object';
}

/** A report row that can hold a baseline entry: a parsed production function. */
function isLiveRow(f) {
  return f && f.bucket === 'production' && f.name !== '(no parsable output)';
}

/**
 * Baseline entries that no longer describe any function (#727).
 *
 * WHY THIS IS A GUARD AND NOT A CLEANUP
 *   The ratchet compares the entries it can still resolve and SKIPS the rest, so
 *   an orphan is invisible: not wrong, not missing, just never consulted. Left
 *   alone they accumulate -- measured 2026-12-03, 556 of 1741 entries named a
 *   function that no longer existed -- and the worst of them are the entries with
 *   the HIGHEST numbers, because those are the ones a refactor removed.
 *
 *   That inverts the file's meaning: the baseline read as "the largest debt is
 *   client.js::factory at 95", while the live factory measures 1. Anyone choosing
 *   what to refactor next would have started on code somebody had already fixed.
 *
 *   So a stale entry is REPORTED with its count and its repair, not silently
 *   pruned. Pruning on read would make the file self-modifying; pruning on write
 *   already happens and is not the problem -- the problem is that nobody could
 *   SEE how far it had drifted.
 *
 * @param {Array<object>} functions report functions (any bucket)
 * @param {Record<string, number>} baseline entries
 * @param {(f: object, counts: Map<string, number>) => string} keyOf baselineKey
 * @param {Map<string, number>} counts from countNames()
 * @returns {Array<{key: string, recorded: number}>}
 */
function staleBaselineEntries(functions, baseline, keyOf, counts) {
  if (!isBaselineObject(baseline)) return [];
  const live = new Set();
  for (const f of functions || []) {
    if (!isLiveRow(f)) continue;
    live.add(keyOf(f, counts));
  }
  return Object.entries(baseline)
    .filter(([key]) => !live.has(key))
    .map(([key, recorded]) => ({ key, recorded }));
}

/**
 * The human line for a set of stale entries.
 *
 * Names the count, why it matters, and the command that repairs it. "N entries
 * are stale" alone leaves the reader to guess whether that is normal.
 *
 * @param {Array<{key: string, recorded: number}>} stale
 * @returns {string}
 */
function describeStaleEntries(stale) {
  if (!stale || stale.length === 0) return '';
  const worst = [...stale].sort((a, b) => b.recorded - a.recorded)[0];
  return `WARN ${stale.length} baseline entr${stale.length === 1 ? 'y' : 'ies'} no longer match any function and are NOT graded `
    + `(highest ungraded: ${worst.key} recorded ${worst.recorded}) — refresh with: node scripts/ccn-report.cjs --write-baseline`;
}

/**
 * Print the stale-entry line for a report, if there is one (#727).
 *
 * Lives here rather than in `ccn-report.cjs`, which is at its line ceiling; the
 * reporting is part of the guard's job anyway.
 *
 * @param {{functions: Array<object>}} report
 * @param {Record<string, number>} baseline
 * @param {Function} keyOf baselineKey
 * @param {Function} countNames
 */
function reportStaleEntries(report, baseline, keyOf, countNames) {
  const found = staleBaselineEntries(report.functions, baseline, keyOf, countNames(report.functions));
  const line = describeStaleEntries(found);
  if (line) console.log(line);
}

module.exports = { requireEmptyOutputIsReal, requireNotTruncated, staleBaselineEntries, describeStaleEntries, reportStaleEntries };
