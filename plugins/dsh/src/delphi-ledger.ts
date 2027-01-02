/**
 * The ledger a review keeps between rounds.
 *
 * One round's reports go in; a ledger plus a prompt section come out. Keeping
 * this out of `runReview` matters for two reasons: `runReview` is already the
 * most complex function in the module, and the ledger's rules (merge, freeze,
 * escalate) must be testable WITHOUT making three model calls.
 *
 * @test REQ-DSH-016
 * @intent 把每轮的席位报告累积成一份跨轮的条目台账，使"这条已关闭"
 *         成为可判定的事实，而不是靠席位改变措辞。
 * @covers AC-DSH-016-03
 */

import { matchFinding } from "./delphi-finding.js"
import type { Finding } from "./delphi-finding.js"
import { parseFindings } from "./delphi-findings-parse.js"
import { blockingFindings } from "./delphi-seats.js"
import type { ExpertVerdict, RoundResult } from "./delphi.js"
import type { ReviewMode } from "./delphi-prompts.js"

/** What one round did to the ledger. */
export interface LedgerUpdate {
  /** The ledger after this round. */
  readonly findings: readonly Finding[]
  /** Findings that were open before this round and closed by it. */
  readonly closed: readonly Finding[]
  /** Findings that became newly open in this round. */
  readonly opened: readonly Finding[]
}

/** The ledger, plus the round it was last updated in. */
export interface Ledger {
  readonly findings: readonly Finding[]
  readonly round: number
}

/** An empty ledger: nothing has been reported yet. */
export function emptyLedger(): Ledger {
  return { findings: [], round: 0 }
}

/**
 * Findings that must not count as blockers any more.
 *
 * A finding is settled when its seat now APPROVES: the seat that raised it is
 * the only one that can say it is satisfied, and the verdict is the only
 * signal the protocol has ever had. Everything else stays open.
 */
function settledBy(verdict: ExpertVerdict, findings: readonly Finding[], roundNo: number): Finding[] {
  // A report that no longer blocks consensus (e.g. only major/minor concerns
  // in design mode) is settled for the ledger too; otherwise an old critical
  // would stay open forever while the seat itself approves the material.
  const settled = verdict.verdict === "APPROVED"
    || (verdict.verdict === "REQUEST_CHANGES" && verdict.blocksConsensus === false)
  if (!settled) return []
  const owned = findings.filter((f) => f.status === "open" && ownedBy(f, verdict.role))
  // `statusChangedAtRound` records WHEN the entry changed, and it used to be
  // assigned its own value back onto itself -- so a closed entry reported round 0
  // forever. Measured 2026-12-07: the status moved to `resolved` while the round
  // never left 0, which makes "which round closed this?" unanswerable -- the one
  // question the field exists for.
  return owned.map((f) => ({ ...f, status: "resolved" as const, statusChangedAtRound: roundNo }))
}

/**
 * Whether `role` is one of the seats that raised this finding.
 *
 * `seat` collapses to "multi" once two seats agree, and "multi" equals no role --
 * so closing on `seat` alone made every shared finding impossible to settle, and
 * it blocked consensus until the round cap. The owner SET is the truth; `seat`
 * stays as the display name only. A legacy entry without `raisedBy` falls back to
 * its single seat.
 */
function ownedBy(finding: Finding, role: string): boolean {
  if (Array.isArray(finding.raisedBy)) return finding.raisedBy.includes(role)
  return finding.seat === role || finding.seat === "multi"
}

/**
 * How many of `findings` a fresh approval from `role` would close.
 *
 * Exported so the shared-ownership rule can be asserted without scripting a full
 * review -- a regression here is invisible until a review silently never ends.
 */
export function closeByAnyOwner(findings: readonly Finding[], role: string): number {
  return findings.filter((f) => f.status === "open" && ownedBy(f, role)).length
}

/**
 * Apply a closing pass over the ledger, keeping non-owners untouched.
 *
 * The CLOSED entry is used as-is rather than rebuilt from its id. Rebuilding it
 * (`{ ...f, status: "resolved" }`) silently dropped every other field the closer
 * had set -- and `statusChangedAtRound` was lost that way, so the ledger recorded
 * the status change while its round stayed at the opening value. Whatever a future
 * closer decides belongs on the closed entry, this now keeps.
 */
function closeOwned(ledger: readonly Finding[], closed: readonly Finding[]): Finding[] {
  const byId = new Map(closed.map((f) => [f.id, f]))
  return ledger.map((f) => byId.get(f.id) ?? f)
}

/**
 * Fold one round's reports into the ledger.
 *
 * Order matters: close what the seats are now satisfied with FIRST, then add
 * this round's rows, so a finding that was just closed does not get reopened by
 * the same report that closed it.
 */
export function updateLedger(ledger: Ledger, round: RoundResult): LedgerUpdate {
  const closed = round.verdicts.flatMap((v) => settledBy(v, ledger.findings, round.round))
  const afterClose = closeOwned(ledger.findings, closed)
  // An APPROVED seat's own Findings rows are advisory observations, not open
  // objections. Absorbing them as open blocking entries made a 3/3 APPROVED
  // round report `NO CONSENSUS: 100%` (and added a wasted round in every review
  // where an approving seat listed a Major note). The seat's verdict is the
  // authoritative signal; its findings are already settled by that approval.
  const added = round.verdicts
    .filter((v) => v.verdict !== "APPROVED")
    .reduce<Absorbed>((acc, v) => absorb(acc, v), { findings: afterClose, opened: [] })
  return { findings: added.findings, closed, opened: added.opened }
}

/** The ledger as one seat's report leaves it. */
interface Absorbed {
  readonly findings: readonly Finding[]
  readonly opened: readonly Finding[]
}

/** Fold one seat's rows into the ledger being accumulated. */
function absorb(acc: Absorbed, verdict: ExpertVerdict): Absorbed {
  return parseFindings(verdict.report, verdict.role).reduce<Absorbed>((inner, candidate) => {
    const outcome = matchFinding(candidate, inner.findings)
    const opened = outcome.reused ? inner.opened : [...inner.opened, outcome.finding]
    return { findings: replaceOrAppend(inner.findings, outcome.finding), opened }
  }, acc)
}

/** Keep ledger order stable: replace in place when the id already exists. */
function replaceOrAppend(ledger: readonly Finding[], finding: Finding): Finding[] {
  const index = ledger.findIndex((f) => f.id === finding.id)
  if (index === -1) return [...ledger, finding]
  const next = [...ledger]
  next[index] = finding
  return next
}

/** A persisted/in-memory string made safe for one markdown table cell. */
function safeCell(value: string, max: number): string {
  return value.replace(/[\r\n\t|]+/g, " ").replace(/\s+/g, " ").replace(/`/g, "'").slice(0, max)
}

/** One ledger row in the prompt: what it is, how bad, and whether it is closed. */
function ledgerRow(finding: Finding): string {
  const state = finding.status === "open" ? "OPEN" : finding.status.toUpperCase()
  return `| ${finding.id} | ${finding.severity} | ${state} | ${safeCell(finding.title, 80)} | ${safeCell(finding.location, 120)} | ${safeCell(finding.fix, 60)} |`
}

/**
 * The prompt section a later round receives.
 *
 * Closed rows are listed rather than silently dropped: a seat that reported a
 * problem needs to see that the system recorded it as fixed, otherwise its
 * absence reads as "forgotten" and it re-raises the same issue.
 */
export function ledgerPrompt(ledger: Ledger, mode: ReviewMode = "design"): string {
  if (ledger.findings.length === 0) return ""
  return `\n\n## Finding ledger (${countLine(ledger.findings, mode)})\n\n${tableOf(ledger.findings)}\n\n${LEDGER_INSTRUCTIONS}`
}

/** The heading's parenthetical: how much there is, and how much still blocks. */
function countLine(findings: readonly Finding[], mode: ReviewMode): string {
  const blocking = blockingFindings(findings, mode)
  return `${findings.length} entries, ${blocking.length} still blocking`
}

/** The ledger as a markdown table, one row per finding. */
function tableOf(findings: readonly Finding[]): string {
  const rows = findings.map(ledgerRow).join("\n")
  return `| ID | Severity | State | Description | Location | Fix |\n|---|---|---|---|---|---|\n${rows}`
}

/** What the seat must do with the table; worded once, used by every later round. */
const LEDGER_INSTRUCTIONS =
  `Entries marked RESOLVED or DISPROVED are CLOSED. Do not raise them again: ` +
  `re-raising a closed entry is not a new finding. If a closed entry is still wrong, ` +
  `state it as a NEW row with a different location.\n` +
  `Reply with only the entries that are STILL OPEN and belong to you, using the report's ` +
  `table shape: ID | Severity | Description | Location | Fix (the ledger's State column is ledger-only).`
