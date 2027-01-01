/**
 * Delphi cross-review over an external OpenAI-compatible provider.
 *
 * This is the codified form of the manual run that produced PR #456: three
 * DISTINCT models, each asked the same question independently and anonymously,
 * iterated until the approval ratio clears the consensus threshold.
 *
 * Why a plugin tool rather than a shell one-liner: the DSH tool plane is where
 * a session actually lives, so the mechanism has to be callable from there.
 * DSH's own `tool-subagent` cannot serve this purpose -- subagents inherit one
 * host-configured model, so they cannot guarantee three distinct models, and
 * Delphi's whole value rests on that distinctness.
 *
 * @test REQ-DSH-016
 * @intent 用外部 provider 的多个不同模型做匿名交叉评审并判定共识，
 *         把「多模型交叉评审」固化成 DSH 可调用的机制而非一次性脚本。
 * @covers AC-DSH-016-01
 */

import { DEFAULT_THRESHOLD_PERCENT } from "./delphi-defaults.js"
import { EXPERT_ROLES, isReviewMode } from "./delphi-prompts.js"
import type { ReviewMode } from "./delphi-prompts.js"
import { MAX_TOOL_ROUNDS, REPO_TOOLS, repoToolsAvailable, runRepoTool } from "./delphi-repo-tools.js"
import type { RepoToolCall } from "./delphi-repo-tools.js"
import { DelphiConfigError } from "./delphi-config-error.js"
export { DelphiConfigError } from "./delphi-config-error.js"

/** One expert seat. `model` is the id sent to the provider. */
export interface ExpertSeat {
  readonly id: string
  readonly role: string
  readonly model: string
  /** Reasoning models burn hidden tokens, so seats need independent budgets. */
  readonly maxTokens?: number
  /** Provider name the seat resolves to; informational when transport is attached. */
  readonly provider?: string
  /** Per-seat gateway; absent falls back to DelphiOptions.baseUrl. */
  readonly baseUrl?: string
  /** Per-seat bearer token; absent falls back to DelphiOptions.apiKey. */
  readonly apiKey?: string
}

/** A single expert's parsed verdict for one round. */
export interface ExpertVerdict {
  readonly id: string
  readonly role: string
  readonly requestedModel: string
  readonly resolvedModel: string | null
  readonly verdict: "APPROVED" | "REQUEST_CHANGES" | "INVALID_NO_VERDICT" | "ERROR"
  readonly confidence: number
  /** Only well-formed verdicts may count toward consensus. */
  readonly counted: boolean
  /**
   * Whether this seat's report should hold up consensus (#904).
   *
   * Distinct from `verdict`: a REQUEST_CHANGES whose worst finding is minor is a
   * request for improvement, not a block. `verdict` stays the expert's literal token
   * so the report still shows what they said; this field is what the threshold reads.
   */
  readonly blocksConsensus: boolean
  /** Severity-split concerns, carried into the report rather than dropped. */
  readonly criticalConcerns: readonly string[]
  readonly majorConcerns: readonly string[]
  readonly minorConcerns: readonly string[]
  readonly report: string
  readonly error?: string
}

/** Aggregated outcome of one round. */
export interface RoundResult {
  readonly round: number
  readonly verdicts: readonly ExpertVerdict[]
  readonly validCount: number
  readonly approvals: number
  readonly consensusRatio: number
  readonly reachedConsensus: boolean
}

export interface DelphiOptions {
  /** OpenAI-compatible base URL, e.g. https://host/gpt-proxy */
  readonly baseUrl: string
  /** Bearer token. Callers read this from the environment; never hardcode it. */
  readonly apiKey: string
  readonly seats: readonly ExpertSeat[]
  /** Percent, 0-100. Delphi default is 90. */
  readonly thresholdPercent?: number
  /** Review framing; selects the role/mode prompt and blocking severity. */
  readonly mode?: ReviewMode
  /** Repository root the read-only reviewer tools are confined to. */
  readonly repoRoot?: string
  readonly maxRounds?: number
  /** Per-request ceiling; the caller owns the overall timeout. */
  readonly timeoutMs?: number
  /**
   * Caller cancellation. Aborting it stops the in-flight request immediately and
   * raises TOOL_ABORTED, matching the three gate tools. Without this a cancelled
   * review kept spending money on requests the user had already abandoned.
   */
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

/** Delphi's defining invariant: exactly three seats and a 90% approval bar. */
const REQUIRED_EXPERTS = 3;

const DEFAULT_MAX_TOKENS = 8000;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_TOOL_CALLS_PER_RESPONSE = 8;
const TOOLS_UNAVAILABLE_NOTE = "Repository tools are unavailable in this environment; review from the provided material without claiming tool verification.";

/**
 * Sampling temperature. Low on purpose: reviewers must apply the rubric the same
 * way every round, and creativity in a verdict is noise, not signal.
 */
const REVIEW_TEMPERATURE = 0.2;


const MAX_THRESHOLD_PERCENT = 100

/**
 * Reject a threshold that would let two seats pass a three-seat panel.
 *
 * 90% with three seats means all three must approve; anything lower silently
 * changes the protocol. Validated before any network call.
 */
export function validateThresholdPercent(value: number | undefined): number {
  const threshold = value ?? DEFAULT_THRESHOLD_PERCENT
  if (!Number.isFinite(threshold) || threshold < DEFAULT_THRESHOLD_PERCENT || threshold > MAX_THRESHOLD_PERCENT) {
    throw new DelphiConfigError(
      `Consensus threshold must be between ${DEFAULT_THRESHOLD_PERCENT} and ${MAX_THRESHOLD_PERCENT}; got ${String(value)}.`,
    )
  }
  return threshold
}

/** Validate a runtime review mode; an invalid value must not silently mean design. */
export function validateReviewMode(value: unknown): ReviewMode {
  if (value === undefined) return "design"
  if (!isReviewMode(value)) {
    throw new DelphiConfigError(
      `invalid review mode ${JSON.stringify(value)}; expected design, requirements or code-walkthrough.`,
    )
  }
  return value
}

/**
 * Reject a seat configuration that cannot produce a valid Delphi review.
 * Checked BEFORE any network call so a misconfiguration never looks like a
 * provider failure.
 */
/** Map the retired feasibility role to security; callers may warn when this returns true. */
export function normalizeLegacyRole(role: string): string {
  return role === "feasibility" ? "security" : role
}

export function validateSeats(seats: readonly ExpertSeat[]): void {
  if (seats.length !== REQUIRED_EXPERTS) {
    throw new DelphiConfigError(
      `Delphi requires exactly ${REQUIRED_EXPERTS} experts, got ${seats.length}.`,
    )
  }
  for (const s of seats) {
    if (!s.model || s.model.trim() === "") {
      throw new DelphiConfigError(`Expert "${s.id}" has no model (a local fallback cannot count).`)
    }
    if (s.model.includes("${")) {
      throw new DelphiConfigError(`Expert "${s.id}" model "${s.model}" looks like an unexpanded env var.`)
    }
  }
  const distinct = new Set(seats.map((s) => s.model.trim()))
  if (distinct.size !== REQUIRED_EXPERTS) {
    throw new DelphiConfigError(
      `All ${REQUIRED_EXPERTS} experts must use distinct models; got: ${[...distinct].join(", ")}.`,
    )
  }
  const roles = new Set(seats.map((s) => s.role))
  const missing = EXPERT_ROLES.filter((role) => !roles.has(role))
  if (missing.length > 0) {
    throw new DelphiConfigError(
      `Delphi requires exactly one expert each for ${EXPERT_ROLES.join(", ")}; missing: ${missing.join(", ")} ` +
        `(feasibility is mapped to security for legacy configs; security is the third seat).`,
    )
  }
  const roleList = seats.map((s) => s.role)
  if (new Set(roleList).size !== roleList.length) {
    throw new DelphiConfigError(`Delphi requires exactly one expert per role; got duplicate roles: ${roleList.join(", ")}`)
  }
}

/**
 * The result for a report with no recognisable verdict.
 *
 * Its own function so `parseVerdict` stays inside the 50-line rule (#904 added the
 * severity fields). The one decision it encodes is that no verdict is NOT agreement:
 * `blocksConsensus` is true, unchanged by #904.
 *
 * @param concerns whatever the Findings table yielded, if any
 */
function unparsedVerdict(concerns: {
  criticalConcerns: string[]
  majorConcerns: string[]
  minorConcerns: string[]
}): ReturnType<typeof parseVerdict> {
  return { verdict: "INVALID_NO_VERDICT", confidence: 0, ...concerns, blocksConsensus: true }
}

/**
 * Parse an expert report into a verdict.
 *
 * The verdict token usually sits on the line AFTER a "### VERDICT" heading, so
 * a same-line `VERDICT: X` pattern misses every real report. A report with no
 * recognisable verdict is INVALID, never a guess: inferring approval from prose
 * would let the gate pass on an assumption.
 */
export function parseVerdict(
  text: string,
  mode: ReviewMode = "design",
): {
  verdict: ExpertVerdict["verdict"]
  confidence: number
  /** Severity-split concerns, recovered from the Findings table (#904). */
  criticalConcerns: string[]
  majorConcerns: string[]
  minorConcerns: string[]
  /**
   * Whether this report should hold up consensus.
   *
   * A REQUEST_CHANGES that names NO critical issue is a request for improvement,
   * not a block: "we would ship this with these notes" is what major/minor mean.
   * An INVALID report still blocks -- absence of a verdict is not agreement.
   */
  blocksConsensus: boolean
} {
  const section = /VERDICT[\s\S]{0,120}?\b(APPROVED|REQUEST_CHANGES|PASS_WITH_CAVEATS|BLOCKED)\b/i.exec(text)
  const concerns = parseConcernRows(text)
  if (!section) return unparsedVerdict(concerns)

  const raw = section[1].toUpperCase()
  // PASS_WITH_CAVEATS / BLOCKED are not approvals under the 90% rule.
  const verdict = raw === "APPROVED" ? "APPROVED" : "REQUEST_CHANGES"

  const c = /CONFIDENCE[\s\S]{0,40}?(\d{1,2})/i.exec(text)
  const confidence = c ? Math.min(10, Math.max(0, Number(c[1]))) : 0

  // #904: the severity lists were validated by the runner and then DROPPED here --
  // the tally below only ever saw the verdict token, so a report whose worst item
  // was "normalizeNames key order" blocked exactly like one that found a corrupting
  // migration. Measured on a LimeSurvey sprint: 15 reviews, 0/3 every round, of
  // which only 2-3 carried a genuinely critical item.
  // A REQUEST_CHANGES that lists NO concerns at all is NOT "minor only" -- it is a
  // report that refused without saying why. Treating that as approval would make
  // silence pass, which is the fail-open shape this repository keeps closing.
  //
  // The distinction #904 needs is narrower: when the seat DID enumerate findings and
  // none of them is critical, the dissent is a request for improvement. Absence of a
  // findings table is a different thing from a findings table without critical rows,
  // and only the latter may stop blocking.
  const enumerated = concerns.criticalConcerns.length + concerns.majorConcerns.length + concerns.minorConcerns.length
  const blocksConsensus = verdict === "REQUEST_CHANGES"
    && (enumerated === 0 || countBlockingConcerns(concerns, mode) > 0)
  return { verdict, confidence, ...concerns, blocksConsensus }
}

/**
 * Count the concerns that block consensus in a mode.
 *
 * Requirements/design block only on critical concerns; code walkthrough keeps
 * the stricter standard where major and critical concerns both block.
 */
function countBlockingConcerns(
  concerns: { criticalConcerns: string[]; majorConcerns: string[] },
  mode: ReviewMode,
): number {
  return concerns.criticalConcerns.length
    + (mode === "code-walkthrough" ? concerns.majorConcerns.length : 0)
}

/**
 * Recover the severity of each concern from the Findings table (#904).
 *
 * The seat is asked for a markdown table `ID | Severity | Description | Location |
 * Fix`, or a single NONE row. Severity is read from that column rather than guessed
 * from wording: "critical" vs "major" is the expert's judgement, and paraphrasing it
 * would be inventing one.
 *
 * A row whose severity cell is unrecognised is treated as MAJOR, never critical --
 * an unreadable row must not create a blocker, and it must not be silently dropped
 * either (AC-904-03).
 *
 * @param text the expert's markdown report
 * @returns the concerns split by severity
 */
function parseConcernRows(text: string): {
  criticalConcerns: string[]
  majorConcerns: string[]
  minorConcerns: string[]
} {
  const out = { criticalConcerns: [] as string[], majorConcerns: [] as string[], minorConcerns: [] as string[] }
  for (const line of text.split('\n')) {
    const row = line.trim()
    // A table row and not the header or the `|---|` separator.
    if (!row.startsWith('|') || /^\|[\s|:-]+\|?$/.test(row)) continue
    const cells = row.split('|').map((c) => c.trim()).filter((c) => c !== '')
    if (cells.length < 2) continue
    // `ID | Severity | Description | ...`
    const severity = cells[1] ?? ''
    const description = cells[2] ?? severity
    if (/^(severity|严重度|级别)$/i.test(severity)) continue
    if (/^(none|n\/a|无)$/i.test(severity)) continue
    if (/^(critical|blocker|fatal|严重|致命)$/i.test(severity)) out.criticalConcerns.push(description)
    else if (/^(minor|low|nit|info|trivial|轻微|次要)$/i.test(severity)) out.minorConcerns.push(description)
    else out.majorConcerns.push(description)
  }
  return out
}

interface ChatMessage {
  role: string
  content: string | null
  tool_calls?: RepoToolCall[]
  tool_call_id?: string
}

interface ChatResponse {
  model?: string
  choices?: Array<{
    finish_reason?: string
    message?: { content?: string | null; tool_calls?: RepoToolCall[] }
  }>
}

/** Cleanup for a case where no listener was attached, so there is nothing to undo. */
const NO_CLEANUP = (): void => undefined;

/**
 * Bridge caller cancellation into the controller that also owns the timeout.
 * Bridging rather than racing two signals means one abort path, so the reason a
 * request stopped is never ambiguous.
 */
function linkAbort(controller: AbortController, callerSignal: AbortSignal | undefined): () => void {
  if (!callerSignal) return NO_CLEANUP
  const forwardAbort = () => controller.abort()
  if (callerSignal.aborted) {
    controller.abort()
    return NO_CLEANUP
  }
  callerSignal.addEventListener("abort", forwardAbort, { once: true })
  return () => callerSignal.removeEventListener("abort", forwardAbort)
}

/** Extract the reviewer's text, or explain why there isn't any. */
function readContent(json: ChatResponse, maxTokens: number): {
  content: string
  resolvedModel: string | null
  finishReason: string
} {
  const content = json.choices?.[0]?.message?.content ?? ""
  const finishReason = json.choices?.[0]?.finish_reason ?? "unknown"
  // Empty content is a real failure -- typically a reasoning model that spent its
  // whole budget on hidden tokens. Never let it pass as an empty review.
  if (content.trim() === "") {
    throw new Error(
      `empty content (finish_reason=${finishReason}, max_tokens=${maxTokens}); ` +
        `raise max_tokens if this is a reasoning model`,
    )
  }
  return { content, resolvedModel: json.model ?? null, finishReason }
}

/** Reject a non-2xx answer, keeping the body short enough to read in a verdict. */
async function ensureOk(res: Response): Promise<void> {
  if (res.ok) return
  const body = await res.text().catch(() => "")
  throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`)
}

/** Build the chat-completions request for one seat. */
function buildRequest(
  seat: ExpertSeat,
  messages: readonly ChatMessage[],
  maxTokens: number,
  signal: AbortSignal,
  allowTools: boolean,
  apiKey: string,
): RequestInit {
  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: seat.model,
      messages,
      max_tokens: maxTokens,
      temperature: REVIEW_TEMPERATURE,
      ...(allowTools ? { tools: REPO_TOOLS, tool_choice: "auto" } : {}),
    }),
    signal,
  }
}

/** One HTTP round for a seat, with the timeout owning this request only. */
async function requestChat(
  opts: DelphiOptions,
  seat: ExpertSeat,
  messages: readonly ChatMessage[],
  maxTokens: number,
  allowTools: boolean,
): Promise<ChatResponse> {
  const doFetch = opts.fetchImpl ?? fetch
  const baseUrl = seat.baseUrl ?? opts.baseUrl
  const apiKey = seat.apiKey ?? opts.apiKey
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const unlink = linkAbort(controller, opts.signal)
  const url = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`
  try {
    const res = await doFetch(url, buildRequest(seat, messages, maxTokens, controller.signal, allowTools, apiKey))
    await ensureOk(res)
    return (await res.json()) as ChatResponse
  } finally {
    clearTimeout(timer)
    unlink()
  }
}

/** One provider conversation, with bounded read-only repository tool rounds. */
async function chatOnce(
  opts: DelphiOptions,
  seat: ExpertSeat,
  system: string,
  user: string,
): Promise<{ content: string; resolvedModel: string | null; finishReason: string }> {
  const maxTokens = seat.maxTokens ?? DEFAULT_MAX_TOKENS
  const toolsEnabled = repoToolsAvailable(opts.repoRoot)
  const messages: ChatMessage[] = [
    { role: "system", content: toolsEnabled ? system : system + "\n\n" + TOOLS_UNAVAILABLE_NOTE },
    { role: "user", content: user },
  ]
  for (let step = 0; ; step += 1) {
    const allowTools = toolsEnabled && step < MAX_TOOL_ROUNDS
    const json = await requestChat(opts, seat, messages, maxTokens, allowTools)
    const message = json.choices?.[0]?.message
    const calls = message?.tool_calls ?? []
    if (allowTools && calls.length > 0) {
      messages.push({ role: "assistant", content: message?.content ?? null, tool_calls: calls })
      const limitedCalls = calls.slice(0, MAX_TOOL_CALLS_PER_RESPONSE)
      for (const call of limitedCalls) {
        if (opts.signal?.aborted) {
          const error = new Error("tool call aborted")
          error.name = "AbortError"
          throw error
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id ?? "",
          content: runRepoTool(call, opts.repoRoot ?? ""),
        })
      }
      if (calls.length > limitedCalls.length) {
        for (const call of calls.slice(MAX_TOOL_CALLS_PER_RESPONSE)) {
          messages.push({
            role: "tool",
            tool_call_id: call.id ?? "",
            content: `error: tool call limit exceeded (${MAX_TOOL_CALLS_PER_RESPONSE} per response)`,
          })
        }
      }
      continue
    }
    if (calls.length > 0) {
      throw new Error("model requested more tool rounds than the tool budget allows")
    }
    return readContent(json, maxTokens)
  }
}

/** A seat that failed to answer. Its silence is never counted as agreement. */
function failedVerdict(seat: ExpertSeat, reason: unknown): ExpertVerdict {
  return {
    id: seat.id,
    role: seat.role,
    requestedModel: seat.model,
    resolvedModel: null,
    verdict: "ERROR",
    confidence: 0,
    counted: false,
    // A seat that did not answer is not agreement; it is also not a critical
    // finding. It is already excluded from the tally by `counted: false`, so this
    // flag only has to avoid CLAIMING a block it never assessed.
    blocksConsensus: true,
    criticalConcerns: [],
    majorConcerns: [],
    minorConcerns: [],
    report: "",
    error: reason instanceof Error ? reason.message : String(reason),
  }
}

/** A seat that answered: parse its verdict and keep the report as evidence. */
function answeredVerdict(
  seat: ExpertSeat,
  answer: { content: string; resolvedModel: string | null },
  mode: ReviewMode = "design",
): ExpertVerdict {
  const parsed = parseVerdict(answer.content, mode)
  const { verdict, confidence } = parsed
  return {
    id: seat.id,
    role: seat.role,
    requestedModel: seat.model,
    resolvedModel: answer.resolvedModel,
    verdict,
    confidence,
    counted: verdict !== "INVALID_NO_VERDICT",
    blocksConsensus: parsed.blocksConsensus,
    criticalConcerns: parsed.criticalConcerns,
    majorConcerns: parsed.majorConcerns,
    minorConcerns: parsed.minorConcerns,
    report: answer.content,
  }
}

/**
 * Run ONE round. All seats are asked concurrently and never see each other's
 * output, which is what makes the round anonymous.
 */
export async function runRound(
  opts: DelphiOptions,
  round: number,
  system: string | ((seat: ExpertSeat) => string),
  buildPrompt: (seat: ExpertSeat) => string,
): Promise<RoundResult> {
  const mode = validateReviewMode(opts.mode)
  const threshold = validateThresholdPercent(opts.thresholdPercent)
  const settled = await Promise.allSettled(
    opts.seats.map(async (seat) => {
      const seatSystem = typeof system === "function" ? system(seat) : system
      const r = await chatOnce(opts, seat, seatSystem, buildPrompt(seat))
      return { seat, ...r }
    }),
  )

  const verdicts: ExpertVerdict[] = settled.map((s, i) => {
    const seat = opts.seats[i]
    return s.status === "fulfilled"
      ? answeredVerdict(seat, s.value, mode)
      : failedVerdict(seat, s.reason)
  })

  const counted = verdicts.filter((v) => v.counted)
  // #904: approval means "did not BLOCK", not "said APPROVED". Reading the literal
  // token made a report whose worst item was `normalizeNames key order` weigh the
  // same as one that found a migration corrupting other languages -- measured at 15
  // consecutive 0/3 rounds on a design that had already reached executable contract.
  //
  // An INVALID report is still `counted: false` (see the interface), so this cannot
  // turn a missing verdict into agreement.
  // Non-blocking REQUEST_CHANGES counts as approval in design/requirements;
  // code-walkthrough blocks on major and critical. Mirrors CLI isApprovedVoteForMode.
  const approvals = counted.filter((v) => v.counted && !v.blocksConsensus).length
  // Consensus is measured over VALID responses: a malformed report is not a
  // dissent, but it cannot be counted as agreement either.
  const ratio = counted.length === 0 ? 0 : approvals / counted.length

  return {
    round,
    verdicts,
    validCount: counted.length,
    approvals,
    consensusRatio: ratio,
    reachedConsensus: counted.length === REQUIRED_EXPERTS && ratio * 100 >= threshold,
  }
}
