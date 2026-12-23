/**
 * The gate verdict protocol, in one place.
 *
 * ## Why this module exists
 *
 * The rules below were implemented three times: as `printf` cases in
 * `githooks/lib/gate-status.sh`, as literal object constructions in 29 places
 * across `src/gates/*.ts`, and as the tally/rendering arms in
 * `src/npm-package/lib/check.js`. Nothing made the three agree.
 *
 * That is not hypothetical. #908 found `tally.warned` declared and never
 * incremented, so 149 Gate-4 warnings were reported as `10 passed / 9 skipped /
 * 19 total` -- zero warned, zero failed. #910 found three renderings whose
 * conclusion contradicted their own evidence. #917 printed FAIL and then
 * `✓ No violations found` directly beneath it. #830 printed
 * `✅ PASSED -- assuming none to run` when no adapter existed at all.
 *
 * Eleven of the fifteen issues filed in the last month were this shape: the
 * same judgment, stated twice, drifting apart. #927 records why treating it as a
 * duplication-detection problem failed -- "the same behaviour in two places" has
 * no mechanical definition. This module does not detect duplication; it removes
 * the second place the judgment can live.
 *
 * ## The rule
 *
 *   BLOCK > WARN > NOT_CHECKED > SKIP > PASS
 *
 * A gate reports the worst thing that happened to it, never the last. `PASS` is
 * "checked and clean", so anything else outranks it: an incomplete check must
 * never be presented as a clean one.
 *
 * `NOT_CHECKED` outranks `SKIP` because the two are not the same claim:
 *   - `SKIP`   -- by design this does not apply (a docs-only project has no code
 *                 to measure). Nothing was missed.
 *   - `NOT_CHECKED` -- this SHOULD have been checked and was not: the adapter is
 *                 missing, the tool is absent, the run never happened. That is a
 *                 hole in coverage, and calling it `SKIP` is how #830 reported a
 *                 full run of zero tests as PASSED.
 *
 * `WARN` still outranks `NOT_CHECKED`: something that was verified and came back
 * imperfect is a stronger statement about the code than "we looked at nothing".
 *
 * ## Exit codes are NOT ranks
 *
 * Only `BLOCK` blocks. `WARN` and `NOT_CHECKED` both exit 0 -- the existing
 * behaviour for `WARN`, extended here. An unverified gate should be visible in
 * the report and in the tally, not turn a commit red for a reason the author
 * cannot act on. The tally keeps a separate `notChecked` bucket so the two can
 * never be collapsed into one number (#908's exact failure).
 *
 * @test REQ-928
 * @intent 门禁判定协议（状态、排序、退出码）只有一处实现，杜绝"同一判据多处表述"。
 * @covers AC-928-01, AC-928-02, AC-928-03, AC-928-04, AC-928-05
 */

/** Every verdict a gate may report. */
export type GateStatus = 'PASS' | 'SKIP' | 'NOT_CHECKED' | 'WARN' | 'BLOCK'

/**
 * Strength of each status, highest wins.
 *
 * `xp_gate_status_rank` in `githooks/lib/gate-status.sh` must return the same
 * number for the same status; `verdict-contract.json` holds the cases both sides
 * are tested against.
 */
const RANK_PASS = 1;
const RANK_SKIP = 2;
const RANK_NOT_CHECKED = 3;
const RANK_WARN = 4;
const RANK_BLOCK = 5;

const RANKS: Record<GateStatus, number> = {
  PASS: RANK_PASS,
  SKIP: RANK_SKIP,
  NOT_CHECKED: RANK_NOT_CHECKED,
  WARN: RANK_WARN,
  BLOCK: RANK_BLOCK,
}

/**
 * The process exit code for a status.
 *
 * Only `BLOCK` is non-zero. See the module doc for why an unverified gate does
 * not fail a commit.
 */
const EXIT_CODES: Record<GateStatus, number> = {
  PASS: 0,
  SKIP: 0,
  NOT_CHECKED: 0,
  WARN: 0,
  BLOCK: 1,
}

/** Statuses that must carry a reason, because silence would read as a pass. */
const NEEDS_REASON: ReadonlySet<GateStatus> = new Set<GateStatus>(['SKIP', 'NOT_CHECKED', 'BLOCK'])

/** The output every gate returns. */
export interface GateVerdict {
  status: GateStatus
  messages: string[]
  exitCode: number
}

/**
 * Strength of a status, or 0 for anything unrecognised.
 *
 * 0 rather than a throw: an unknown status must never outrank a real verdict, and
 * `escalate` already refuses it loudly at the call site (the shell side says the
 * same in a comment).
 */
export function rankOf(status: string): number {
  return RANKS[status as GateStatus] ?? 0
}

/** The exit code for a status; unknown statuses are treated as `BLOCK`. */
export function exitCodeFor(status: string): number {
  // Unknown -> 1, not 0. A status this module cannot rank is a defect in the
  // caller, and failing closed is the only safe reading of "I do not know what
  // this means".
  return EXIT_CODES[status as GateStatus] ?? 1
}

/** Whether a status obliges the gate to explain itself. */
export function requiresReason(status: string): boolean {
  return NEEDS_REASON.has(status as GateStatus)
}

/**
 * Whether `candidate` is stronger than `current`.
 *
 * @param current the status accumulated so far ('' when nothing yet)
 * @param candidate the status being reported
 * @returns true when the candidate should replace the current status
 */
export function outranks(candidate: string, current: string): boolean {
  return rankOf(candidate) > rankOf(current)
}

/**
 * Build a gate's output. The ONLY constructor: `exitCode` is derived, never
 * passed in, so a gate cannot pair `WARN` with `1` or `BLOCK` with `0`.
 *
 * @param status the verdict
 * @param messages the lines the gate wants printed
 * @returns the gate output
 */
export function gateVerdict(status: GateStatus, messages: string[]): GateVerdict {
  return { status, messages, exitCode: exitCodeFor(status) }
}
