/**
 * Gate exit-code tallying and verdict rendering, split from check.js to keep
 * that CLI under the file-size ceiling. Pure functions over exit-code lists.
 */
const { GATE_NOT_RUN } = require('./gate-runner.js');

function formatGateTally(tally) {
  const parts = [`${tally.passed} passed`];
  if (tally.failed > 0) parts.push(`${tally.failed} failed`);
  if (tally.warned > 0) parts.push(`${tally.warned} warned`);
  // Rendered separately from `skipped` on purpose. A gate that could not look
  // is a different claim from one that had nothing to look at, and folding the
  // two together is how #830's "no adapter, assuming none to run" read as a
  // complete run.
  if (tally.notChecked > 0) parts.push(`${tally.notChecked} not-checked`);
  if (tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
  // #970 S4: "this scenario cannot express it" is not the same fact as "it was
  // skipped", and telling a reader to run it differently is the wrong remedy for a
  // gate that needs a staged diff a full-tree scan does not have.
  if (tally.notApplicable > 0) parts.push(`${tally.notApplicable} not-applicable`);
  parts.push(`${tally.total} total`);
  // #778: seven of seventeen surfaces are structurally absent from the CLI path, and a line
  // reading `9 passed / 1 failed / 7 skipped / 17 total` still reads as a verdict. A skill
  // running this in VERIFY had no way to tell that Code Quality, Tests, Build Integrity,
  // Sprint Flow, File Hygiene and Compiler Strictness were never consulted. The skip COUNT is
  // not enough -- it reads as an ordinary tally; the line has to say it measured a subset.
  // Either gap makes the line a subset: skipped and not-checked both mean some
  // gate said nothing about the project.
  if (tally.skipped > 0 || tally.notChecked > 0) parts.push('partial — not a full-gate verdict');
  return parts.join(' / ');
}

/**
 * The exit code a shell gate returns for a WARN verdict.
 *
 * `githooks/lib/gate-status.sh` documents a FOUR-state machine —
 * `BLOCK > WARN > SKIP > PASS` — and `gate-1-entry.sh` escalates to WARN in
 * several places. This constant is the CLI's half of that contract; #908 is what
 * happens when only one side knows about it.
 */
const { GATE_WARN_EXIT, GATE_NOT_CHECKED_EXIT } = require('./gate-exit-codes.js');

/**
 * The exit code a shell gate returns when it could not check the project.
 *
 * NOT the same claim as SKIP: a skip is "by design this does not apply", while
 * NOT_CHECKED is "this should have been checked and was not" (no adapter, no
 * tool, the run never happened). #830 reported exactly that case as
 * `✅ PASSED -- assuming none to run`.
 *
 * It gets its own exit code so the tally can count it in its own bucket. Sharing
 * GATE_WARN_EXIT would let an unverified gate hide inside the warning count, and
 * sharing the PASS code is the bug #830 fixed.
 */

/**
 * Count gate exit codes into the four verdicts the shell layer recognises.
 *
 * Split out of `checkAllGates` so the arithmetic is testable without a project
 * that happens to make a real gate warn. #908 is exactly the defect that an
 * untestable seam hides: `tally.warned` was initialised, rendered by
 * `formatGateTally`, and never incremented, so every WARN silently landed in
 * `failed` — and a run with 149 warnings and 0 failures printed neither.
 *
 * @param {Array<number|string>} codes exit code or GATE_NOT_RUN sentinel, per gate
 * @param {number} [preSkipped] gates not invokable from the CLI, counted as skipped
 * @returns {{passed: number, failed: number, warned: number, skipped: number, total: number}}
 */
/**
 * Which bucket a gate exit code belongs in.
 *
 * A table rather than an if-chain: the chain grew an arm per verdict until it
 * nested past the clean-code limit, and a table makes the mapping readable as
 * the protocol it is -- the same reason `RANKS` and `EXIT_CODES` in
 * `src/gates/verdict.ts` are tables.
 *
 * Two of these used to be the SAME answer (#908: WARN fell through to `failed`;
 * #830: a missing adapter fell through to `passed`). Naming every arm is what
 * makes a new verdict impossible to add without deciding where it goes.
 */
const CODE_BUCKETS = [
  [GATE_NOT_RUN, 'skipped'],
  [GATE_WARN_EXIT, 'warned'],
  [GATE_NOT_CHECKED_EXIT, 'notChecked'],
  [0, 'passed'],
];

/** @returns {string} the tally field this exit code increments. */
function bucketFor(code) {
  const hit = CODE_BUCKETS.find(([value]) => value === code);
  return hit ? hit[1] : 'failed';
}

function tallyGateCodes(codes, preSkipped = 0) {
  // Every bucket is initialised here, in one place. That is the whole point:
  // #908 was a field that existed in this object and was never incremented,
  // and nothing could see the difference.
  const tally = {
    passed: 0, failed: 0, warned: 0, notChecked: 0,
    skipped: preSkipped, total: codes.length + preSkipped,
  };
  for (const code of codes) tally[bucketFor(code)] += 1;
  return tally;
}

/**
 * #1053: not-applicable gates were pasted on as a field AFTER tallyGateCodes,
 * so the rendered line read "8 passed / 2 failed / 3 not-applicable / 10 total"
 * — the buckets sum to 13 but total says 10. `total` is the whole population
 * this run considered; not-applicable is a bucket in it, so include it.
 */
function tallyWithNotApplicable(codes, preSkipped = 0, notApplicableCount = 0) {
  const tally = tallyGateCodes(codes, preSkipped);
  return {
    ...tally,
    notApplicable: notApplicableCount,
    total: tally.total + notApplicableCount,
  };
}

/**
 * #1051: TS gates report SKIP/WARN with exit code 0 (same as PASS) in
 * `src/gates/verdict.ts`. A status file lets the checker recover the verdict
 * the gate actually reached instead of reading a clean exit as a pass.
 * `@param {string|undefined} status` the gate's written status, if any.
 * @returns {number|string} an exit code or GATE_NOT_RUN sentinel.
 */
function verdictFromStatusFile(status) {
  if (status === 'SKIP' || status === 'NOT_CHECKED') return GATE_NOT_RUN;
  if (status === 'WARN') return GATE_WARN_EXIT;
  if (status === 'BLOCK') return 1;
  return 0; // PASS or no status file → fall back to the process exit code
}

module.exports = {
  formatGateTally, GATE_WARN_EXIT, GATE_NOT_CHECKED_EXIT,
  tallyGateCodes, tallyWithNotApplicable, verdictFromStatusFile,
  bucketFor, CODE_BUCKETS,
};
