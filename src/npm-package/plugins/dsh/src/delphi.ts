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

/** One expert seat. `model` is the id sent to the provider. */
export interface ExpertSeat {
  readonly id: string
  readonly role: string
  readonly model: string
  /** Reasoning models burn hidden tokens, so seats need independent budgets. */
  readonly maxTokens?: number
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

/**
 * Sampling temperature. Low on purpose: reviewers must apply the rubric the same
 * way every round, and creativity in a verdict is noise, not signal.
 */
const REVIEW_TEMPERATURE = 0.2;

/** Raised when the configured seats cannot satisfy the Delphi invariants. */
export class DelphiConfigError extends Error {}

/**
 * Reject a seat configuration that cannot produce a valid Delphi review.
 * Checked BEFORE any network call so a misconfiguration never looks like a
 * provider failure.
 */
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
export function parseVerdict(text: string): {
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
  const blocksConsensus = verdict === "REQUEST_CHANGES" && (enumerated === 0 || concerns.criticalConcerns.length > 0)
  return { verdict, confidence, ...concerns, blocksConsensus }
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

interface ChatResponse {
  model?: string
  choices?: Array<{ finish_reason?: string; message?: { content?: string } }>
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
  opts: DelphiOptions,
  seat: ExpertSeat,
  system: string,
  user: string,
  maxTokens: number,
  signal: AbortSignal,
): RequestInit {
  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: seat.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
      temperature: REVIEW_TEMPERATURE,
    }),
    signal,
  }
}

/** One provider call. Throws on transport failure or empty content. */
async function chatOnce(
  opts: DelphiOptions,
  seat: ExpertSeat,
  system: string,
  user: string,
): Promise<{ content: string; resolvedModel: string | null; finishReason: string }> {
  const doFetch = opts.fetchImpl ?? fetch
  const controller = new AbortController()
  const maxTokens = seat.maxTokens ?? DEFAULT_MAX_TOKENS
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const unlink = linkAbort(controller, opts.signal)
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`

  try {
    const request = buildRequest(opts, seat, system, user, maxTokens, controller.signal)
    const res = await doFetch(url, request)
    await ensureOk(res)
    return readContent((await res.json()) as ChatResponse, maxTokens)
  } finally {
    clearTimeout(timer)
    unlink()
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
): ExpertVerdict {
  const parsed = parseVerdict(answer.content)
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
  system: string,
  buildPrompt: (seat: ExpertSeat) => string,
): Promise<RoundResult> {
  const settled = await Promise.allSettled(
    opts.seats.map(async (seat) => {
      const r = await chatOnce(opts, seat, system, buildPrompt(seat))
      return { seat, ...r }
    }),
  )

  const verdicts: ExpertVerdict[] = settled.map((s, i) => {
    const seat = opts.seats[i]
    return s.status === "fulfilled"
      ? answeredVerdict(seat, s.value)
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
  const approvals = counted.filter((v) => !v.blocksConsensus).length
  // Consensus is measured over VALID responses: a malformed report is not a
  // dissent, but it cannot be counted as agreement either.
  const ratio = counted.length === 0 ? 0 : approvals / counted.length
  const threshold = opts.thresholdPercent ?? DEFAULT_THRESHOLD_PERCENT

  return {
    round,
    verdicts,
    validCount: counted.length,
    approvals,
    consensusRatio: ratio,
    reachedConsensus: counted.length === REQUIRED_EXPERTS && ratio * 100 >= threshold,
  }
}
