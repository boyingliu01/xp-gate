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
function settledBy(verdict: ExpertVerdict, findings: readonly Finding[]): Finding[] {
  if (verdict.verdict !== "APPROVED") return []
  const owned = findings.filter((f) => f.status === "open" && f.seat === verdict.role)
  return owned.map((f) => ({ ...f, status: "resolved" as const, statusChangedAtRound: f.statusChangedAtRound }))
}

/** Apply a closing pass over the ledger, keeping non-owned findings untouched. */
function closeOwned(ledger: readonly Finding[], closed: readonly Finding[]): Finding[] {
  const closedIds = new Set(closed.map((f) => f.id))
  return ledger.map((f) => closedIds.has(f.id) ? { ...f, status: "resolved" as const } : f)
}

/**
 * Fold one round's reports into the ledger.
 *
 * Order matters: close what the seats are now satisfied with FIRST, then add
 * this round's rows, so a finding that was just closed does not get reopened by
 * the same report that closed it.
 */
export function updateLedger(ledger: Ledger, round: RoundResult): LedgerUpdate {
  const closed = round.verdicts.flatMap((v) => settledBy(v, ledger.findings))
  const afterClose = closeOwned(ledger.findings, closed)

  const opened: Finding[] = []
  let working = afterClose
  for (const verdict of round.verdicts) {
    for (const candidate of parseFindings(verdict.report, verdict.role)) {
      const outcome = matchFinding(candidate, working)
      if (!outcome.reused) opened.push(outcome.finding)
      working = replaceOrAppend(working, outcome.finding)
    }
  }
  return { findings: working, closed, opened }
}

/** Keep ledger order stable: replace in place when the id already exists. */
function replaceOrAppend(ledger: readonly Finding[], finding: Finding): Finding[] {
  const index = ledger.findIndex((f) => f.id === finding.id)
  if (index === -1) return [...ledger, finding]
  const next = [...ledger]
  next[index] = finding
  return next
}

/** One ledger row in the prompt: what it is, how bad, and whether it is closed. */
function ledgerRow(finding: Finding): string {
  const state = finding.status === "open" ? "OPEN" : finding.status.toUpperCase()
  return `| ${finding.id} | ${finding.severity} | ${state} | ${finding.title.slice(0, 80)} |`
}

/**
 * The prompt section a later round receives.
 *
 * Closed rows are listed rather than silently dropped: a seat that reported a
 * problem needs to see that the system recorded it as fixed, otherwise its
 * absence reads as "forgotten" and it re-raises the same issue.
 */
export function ledgerPrompt(ledger: Ledger): string {
  if (ledger.findings.length === 0) return ""
  const rows = ledger.findings.map(ledgerRow).join("\n")
  const blocking = blockingFindings(ledger.findings)
  return (
    `\n\n## Finding ledger (${ledger.findings.length} entries, ${blocking.length} still blocking)\n\n` +
    `| ID | Severity | State | Description |\n|---|---|---|---|\n${rows}\n\n` +
    `Entries marked RESOLVED or DISPROVED are CLOSED. Do not raise them again: ` +
    `re-raising a closed entry is not a new finding. If a closed entry is still wrong, ` +
    `state it as a NEW row with a different location.\n` +
    `Reply with only the entries that are STILL OPEN and belong to you, in the same table shape.`
  )
}
