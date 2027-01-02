/**
 * Delphi review orchestration: iterate rounds until consensus or the cap.
 *
 * @test REQ-DSH-016
 * @intent 编排多轮交叉评审：首轮匿名独立评审，后续轮次反馈上一轮汇总，
 *         直到达到共识阈值（默认 90%）或触及轮次上限（默认 5），
 *         并把结果整理成可写成 .code-walkthrough-result.json 的证据。
 * @covers AC-DSH-016-03
 */

import { TOOL_ABORTED } from "@deepseek-ai/dsh-tools"
import { HarnessError } from "@deepseek-ai/dsh-llm"

import type { DelphiOptions, ExpertSeat, ExpertVerdict, RoundResult } from "./delphi.js"
import { runRound, validateReviewMode, validateThresholdPercent } from "./delphi.js"
import type { Finding } from "./delphi-finding.js"
import { blockingFindings } from "./delphi-seats.js"
import { emptyLedger, ledgerPrompt, updateLedger } from "./delphi-ledger.js"
import type { Ledger } from "./delphi-ledger.js"
import { DEFAULT_MAX_ROUNDS } from "./delphi-defaults.js"
import { systemPromptFor } from "./delphi-prompts.js"
import type { ReviewMode } from "./delphi-prompts.js"

/**
 * Raise TOOL_ABORTED once the caller's signal has fired.
 *
 * Deliverance matches the gate tools exactly, so a cancelled review reads as a
 * cancellation in the UI rather than as a provider outage.
 */
function assertNotAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  const error = new HarnessError("tool call aborted", TOOL_ABORTED)
  error.name = "AbortError"
  throw error
}

/** Mirrors delphi.ts; declared here so orchestrators need not import internals. */


export interface ReviewOutcome {
  readonly rounds: readonly RoundResult[]
  readonly consensus: boolean
  readonly finalRatio: number
  readonly totalRounds: number
  readonly mode: ReviewMode
  /** Why the loop ended: consensus, the round cap, stable positions, or seat failures. */
  readonly stopReason: ReviewStopReason
  /**
   * The finding ledger after the last round. Present so the caller can PERSIST
   * what was still open -- without it the review is unobservable and the matcher
   * can never be calibrated against real data (design §2.7).
   */
  readonly findings: readonly Finding[]
}

export type ReviewStopReason = "consensus" | "cap" | "stable" | "infrastructure"

/** Anonymous first round: each seat answers the same question with no peers. */
function roundOnePrompt(
  seat: ExpertSeat,
  subject: string,
  addressed: string,
  ledgerText: string,
): string {
  const prior = [
    addressed ? `What changed since the previous review:\n${addressed}` : "",
    ledgerText,
  ].filter(Boolean).join("\n\n")
  return (
    `You are the ${seat.role.toUpperCase()} expert. Review the material below INDEPENDENTLY. ` +
    `Do not assume other reviewers exist or agree with you.\n\n` +
    `${prior ? `${prior}\n\n` : ""}${subject}\n\n` +
    `Respond with <=300 words under the headings: "### Findings" (a markdown table of ` +
    `ID | Severity | Description | Location | Fix, or a single NONE row), then "### VERDICT" ` +
    `followed by exactly APPROVED or REQUEST_CHANGES, then "### CONFIDENCE" followed by an ` +
    `integer 1-10. Approve only if you would personally ship this.`
  )
}

/**
 * Later rounds: feed back the aggregate so seats can revise their position.
 * Individual reports stay anonymous -- only the tally and the addressed items
 * are shared, which is what keeps the method honest.
 */
function laterRoundPrompt(
  seat: ExpertSeat,
  subject: string,
  previous: RoundResult,
  addressed: string,
  ledgerText: string,
  threshold: number,
): string {
  const tally = previous.verdicts
    .map((v) => `- ${v.role}: ${v.verdict}${v.counted && !v.blocksConsensus && v.verdict === "REQUEST_CHANGES" ? " (non-blocking; counted as approval)" : ""}`)
    .join("\n")

  return (
    `You are the ${seat.role.toUpperCase()} expert. This is ROUND ${previous.round + 1} of a ` +
    `Delphi consensus review. Individual peer reports are anonymous; only this aggregate is shared:\n\n` +
    `${tally}\nApprovals: ${previous.approvals}/${previous.validCount} ` +
    `(threshold ${threshold}%).\n\n` +
    `${addressed ? `What changed since the last round:\n${addressed}\n\n` : ""}` +
    `${ledgerText ? `${ledgerText}\n\n` : ""}` +
    `Re-examine the material and revise or hold your position.\n\n${subject}\n\n` +
    `Respond with <=300 words: "### Round assessment" (2-3 sentences), "### Findings" (the same ` +
    `table shape as round 1: ID | Severity | Description | Location | Fix, or a single NONE row), ` +
    `"### VERDICT" followed by exactly APPROVED or ` +
    `REQUEST_CHANGES, then "### CONFIDENCE" and an integer 1-10.`
  )
}

/**
 * The still-open findings a later round must be told about.
 *
 * Without this the panel only gets the caller's `addressed` text; on a review
 * run without that parameter every round re-derived its own problems from
 * scratch and the same blocking items kept resurfacing. Feeding the open
 * ledger entries back gives the seats a concrete list to answer.
 */
function openFindingsDigest(ledger: Ledger): string {
  const open = ledger.findings.filter((f) => f.status === "open")
  if (open.length === 0) return ""
  const lines = open.map((f) =>
    `- [${f.id}] ${f.severity} @ ${f.location.replace(/[\r\n|]+/g, " ")} — ${f.title.replace(/[\r\n|]+/g, " ").slice(0, 120)}`,
  )
  return [
    "Unresolved from the previous round (still OPEN in the ledger):",
    ...lines,
    "Reply only to these; do not re-raise entries marked RESOLVED or DISPROVED.",
  ].join("\n")
}

/**
 * Run a full review. Round 1 is anonymous; each later round sees the aggregate
 * plus whatever the caller says was addressed, then re-votes.
 */
export async function runReview(
  opts: DelphiOptions,
  subject: string,
  addressed = "",
  signal?: AbortSignal,
  priorFindings?: readonly Finding[],
): Promise<ReviewOutcome> {
  const threshold = validateThresholdPercent(opts.thresholdPercent)
  const mode = validateReviewMode(opts.mode)
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS
  const rounds: RoundResult[] = []
  // A round swallows per-seat failures into ERROR verdicts, so cancellation has to
  // be checked around them: otherwise an abort would surface as three ERROR seats and
  // the review would grind on through every remaining round.
  const effective: DelphiOptions = { ...opts, signal, mode }
  assertNotAborted(signal)
  let ledger: Ledger = priorFindings && priorFindings.length > 0
    ? { findings: priorFindings, round: 0 }
    : emptyLedger()
  let previousSignature: string | null = null
  let previousFailureSignature = ""
  let previousValidCount = -1

  for (let n = 1; n <= maxRounds; n++) {
    const roundAddressed = n === 1
      ? addressed
      : [addressed, openFindingsDigest(ledger)].filter(Boolean).join("\n\n")
    const result = await nextRound({ effective, rounds, subject, addressed: roundAddressed, ledger, n, signal })
    rounds.push(result.round)
    ledger = result.ledger
    if (reachedConsensus(result.round, opts.seats.length, threshold, ledger, mode)) {
      return outcomeOf(rounds, true, result.round, opts.seats.length, ledger, mode, "consensus")
    }
    const failureSignature = failureSignatureOf(result.round)
    const zeroValid = result.round.validCount === 0 && previousValidCount === 0
    if (n > 1 && (zeroValid || (failureSignature !== "" && failureSignature === previousFailureSignature))) {
      return outcomeOf(rounds, false, result.round, opts.seats.length, ledger, mode, "infrastructure")
    }
    const signature = roundSignature(result.round, ledger, mode)
    if (n > 1 && signature === previousSignature) {
      return outcomeOf(rounds, false, result.round, opts.seats.length, ledger, mode, "stable")
    }
    previousSignature = signature
    previousFailureSignature = failureSignature
    previousValidCount = result.round.validCount
  }
  const last = rounds[rounds.length - 1]
  return outcomeOf(rounds, false, last, opts.seats.length, ledger, mode, "cap")
}

/** Non-counted seats and their reasons; a repeated set means the panel is broken, not divided. */
function failureSignatureOf(round: RoundResult): string {
  return round.verdicts
    .filter((v) => !v.counted)
    .map((v) => `${v.role}:${v.verdict}:${v.error ?? ""}`)
    .sort()
    .join("|")
}

/** Votes plus still-blocking entries; identical across rounds means positions are stable. */
function roundSignature(round: RoundResult, ledger: Ledger, mode: ReviewMode): string {
  const votes = round.verdicts
    .map((v) => `${v.role}:${v.verdict}:${v.counted ? 1 : 0}:${v.blocksConsensus ? 1 : 0}:${v.error ?? ""}`)
    .sort()
    .join("|")
  const blocking = blockingFindings(ledger.findings, mode)
    .map((f) => `${f.id}:${f.status}:${f.severity}`)
    .sort()
    .join(",")
  return `${votes}::${blocking}`
}

/**
 * Run one round and fold its report into the ledger.
 *
 * The ledger from the round before is what a later round argues against: closed
 * entries are shown as CLOSED rather than silently dropped, so a seat can see its
 * finding was recorded as fixed instead of forgotten.
 */
async function nextRound(input: {
  effective: DelphiOptions
  rounds: readonly RoundResult[]
  subject: string
  addressed: string
  ledger: Ledger
  n: number
  signal: AbortSignal | undefined
}): Promise<{ round: RoundResult; ledger: Ledger }> {
  const { effective, rounds, subject, addressed, ledger, n, signal } = input
  const previous = rounds[rounds.length - 1]
  const mode = effective.mode ?? "design"
  const threshold = validateThresholdPercent(effective.thresholdPercent)
  const system = (seat: ExpertSeat) => systemPromptFor(seat.role, mode, Boolean(effective.repoRoot))
  const result = previous
    ? await runRound(effective, n, system, (seat) =>
        laterRoundPrompt(seat, subject, previous, addressed, ledgerPrompt(ledger, mode), threshold),
      )
    : await runRound(effective, 1, system, (seat) => roundOnePrompt(seat, subject, addressed, ledgerPrompt(ledger, mode)))

  assertNotAborted(signal)
  return { round: result, ledger: { ...updateLedger(ledger, result), round: n } }
}

/** Assemble the outcome from the rounds collected so far. */
function outcomeOf(
  rounds: readonly RoundResult[],
  consensus: boolean,
  last: RoundResult | undefined,
  seats: number,
  ledger: Ledger,
  mode: ReviewMode,
  stopReason: ReviewStopReason,
): ReviewOutcome {
  return {
    rounds,
    consensus,
    finalRatio: last ? last.approvals / seats : 0,
    totalRounds: rounds.length,
    findings: ledger.findings,
    mode,
    stopReason,
  }
}

/**
 * Both conditions, and the gate's is the binding one.
 *
 * The ratio is still `approvals / seats` against the same 90% bar -- this
 * change must never make a review EASIER to pass than the gate expects. What it
 * adds is the ledger's second condition: a round cannot be called consensus while
 * a mode-blocking finding is still open. Design/requirements block only on
 * critical; code-walkthrough blocks on major and critical. That can only ever
 * make the bar stricter, never looser.
 */
function reachedConsensus(
  result: RoundResult,
  seats: number,
  threshold: number,
  ledger: Ledger,
  mode: ReviewMode,
): boolean {
  const ratio = result.approvals / seats * 100
  if (ratio < threshold) return false
  return blockingFindings(ledger.findings, mode).length === 0
}

/** Human-readable transcript for the tool result. */
/**
 * Reduce a seat's raw report to the part worth reading (#670).
 *
 * The seat was asked for `### Findings` / `### VERDICT` / `### CONFIDENCE`; the
 * verdict and confidence are already on the tally line above, so repeating them
 * here only makes the block longer. What the caller cannot get anywhere else is
 * the Findings table, which is why the report is trimmed down to it.
 */
function findingsExcerpt(report: string): string {
  const text = report.trim()
  if (text === "") return ""
  // Split on the section headings the prompt asks for; no regex escaping needed,
  // which keeps this readable and avoids a silently-mangled character class.
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^#{1,3}\s*Findings\s*$/i.test(line))
  if (start === -1) {
    // No Findings heading: keep everything before VERDICT rather than returning
    // nothing on an unexpected format.
    const stop = lines.findIndex((line) => /^#{1,3}\s*VERDICT/i.test(line))
    return (stop === -1 ? lines : lines.slice(0, stop)).join("\n").trim()
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,3}\s*[A-Z]/i.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start + 1, end).join("\n").trim()
}

/**
 * One seat's tally line, plus its findings when this is the final round (#670).
 *
 * Only the final round expands: printing every round's full report would bury the
 * conclusion under five historical copies, and what the caller needs is "what is
 * still wrong", not a transcript.
 */
function verdictLines(v: ExpertVerdict, expand: boolean): string[] {
  const model = v.resolvedModel ? `${v.requestedModel} -> ${v.resolvedModel}` : v.requestedModel
  const note = v.error ? ` (${v.error})` : ""
  const fallback = v.fallback ? ` [fallback: ${v.fallback}]` : ""
  const lines = [`- [${v.role}] ${v.id} (${model}): ${v.verdict} confidence=${v.confidence}${note}${fallback}`]
  if (!expand) return lines
  const excerpt = findingsExcerpt(v.report)
  if (excerpt === "") return lines
  for (const line of excerpt.split(/\r?\n/)) lines.push(`    ${line}`)
  return lines
}

export function formatOutcome(outcome: ReviewOutcome): string {
  const lines: string[] = []
  const lastRound = outcome.rounds.length
  for (const r of outcome.rounds) {
    lines.push(`## Round ${r.round} — approvals ${r.approvals}/${r.validCount} valid`)
    const expand = r.round === lastRound
    for (const v of r.verdicts) lines.push(...verdictLines(v, expand))
    lines.push("")
  }
  if (outcome.consensus) {
    lines.push(`CONSENSUS REACHED: ${(outcome.finalRatio * 100).toFixed(0)}% after ${outcome.totalRounds} round(s).`)
  } else {
    const suffix = outcome.stopReason === "stable"
      ? " (stable disagreement; stopped early)"
      : outcome.stopReason === "infrastructure"
        ? " (infrastructure failure; stopped early)"
        : " (cap reached)"
    lines.push(`NO CONSENSUS: ${(outcome.finalRatio * 100).toFixed(0)}% after ${outcome.totalRounds} round(s)${suffix}.`)
    const blocking = blockingFindings(outcome.findings, outcome.mode)
    if (blocking.length > 0) {
      lines.push("", "Blocked by open findings:")
      for (const f of blocking) {
        lines.push(`- [${f.id}] ${f.severity} (${f.seat}) @ ${f.location} — ${f.title}`)
      }
    }
  }
  return lines.join("\n")
}
