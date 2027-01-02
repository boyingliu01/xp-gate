import { describe, it, expect } from "vitest"
import { formatOutcome, runReview } from "./delphi-run.js"
import type { ExpertSeat } from "./delphi.js"
import type { Finding } from "./delphi-finding.js"

/**
 * @test REQ-DSH-016
 * @intent 验证多轮编排的收敛语义：首轮匿名、达阈值即停、未达阈值继续、
 *         触及轮次上限则如实返回 NO CONSENSUS；并验证一份畸形报告
 *         无法靠其余全票凑出共识（分母是全体席位）。
 * @covers AC-DSH-016-03 AC-DSH-016-07
 */

const seats: ExpertSeat[] = [
  { id: "A", role: "architecture", model: "m-a" },
  { id: "B", role: "technical", model: "m-b" },
  { id: "C", role: "security", model: "m-c" },
]

/**
 * Fetch stub that answers per (model, call index). `plan[n]` is the verdict map
 * used on the n-th round, so a sequence of rounds can be scripted.
 */
function scriptedFetch(plan: Array<Record<string, string>>) {
  let round = 0
  let seen = 0
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string
    // Three seats per round, collected in seat order.
    const idx = round
    const table = plan[Math.min(idx, plan.length - 1)]
    seen += 1
    if (seen % 3 === 0) round += 1
    const body = table[model]
    if (body === undefined) return new Response("nope", { status: 404 })
    return new Response(
      JSON.stringify({
        model: `resolved-${model}`,
        choices: [{ finish_reason: "stop", message: { content: body } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }) as unknown as typeof fetch
}

/** Run one review over a scripted round plan; the options are the same every time. */
function review(plan: Array<Record<string, string>>, extra: Record<string, unknown> = {}) {
  return runReview(
    { baseUrl: "https://x.test/gw", apiKey: "k", seats, fetchImpl: scriptedFetch(plan), ...extra },
    "subject",
  )
}

const APPROVE = "### VERDICT\nAPPROVED\n### CONFIDENCE\n8"
const REJECT = "### VERDICT\nREQUEST_CHANGES\n### CONFIDENCE\n7"

function findingReport(severity: string): string {
  return [
    "### Findings",
    "| ID | Severity | Description | Location | Fix |",
    "|---|---|---|---|---|",
    `| F1 | ${severity} | the fallback chain is unclear | src/run.ts | make it explicit |`,
    "",
    "### VERDICT",
    "REQUEST_CHANGES",
    "### CONFIDENCE",
    "8",
  ].join("\n")
}

describe("runReview", () => {
  it("stops at round 1 when the whole panel approves", async () => {
    const out = await review([{ "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE }])
    expect(out.consensus).toBe(true)
    expect(out.totalRounds).toBe(1)
    expect(out.finalRatio).toBe(1)
  })

  it("iterates when the first round disagrees, then converges", async () => {
    const out = await review([
          { "m-a": REJECT, "m-b": APPROVE, "m-c": REJECT },
          { "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE },
        ])
    expect(out.totalRounds).toBe(2)
    expect(out.consensus).toBe(true)
    // Round 1 must be recorded even though it failed.
    expect(out.rounds[0].approvals).toBe(1)
    expect(out.rounds[1].approvals).toBe(3)
  })

  it("reports NO CONSENSUS after hitting the round cap", async () => {
    // Rotate the dissent every round so no two consecutive rounds look stable;
    // the cap is the only stop condition left.
    const out = await review([
      { "m-a": APPROVE, "m-b": REJECT, "m-c": REJECT },
      { "m-a": REJECT, "m-b": APPROVE, "m-c": REJECT },
      { "m-a": REJECT, "m-b": REJECT, "m-c": APPROVE },
    ], { maxRounds: 3 })
    expect(out.consensus).toBe(false)
    expect(out.totalRounds).toBe(3)
    expect(out.finalRatio).toBeCloseTo(1 / 3, 5)
    expect(out.stopReason).toBe("cap")
  })

  it("never reaches consensus when a report lacks a verdict, even if the rest approve", async () => {
    // 2/3 approvals with one malformed report. A naive implementation that
    // divides by valid responses would call this 100%.
    const out = await review([
          { "m-a": APPROVE, "m-b": APPROVE, "m-c": "I reviewed it but will not say." },
        ], { maxRounds: 2 })
    expect(out.consensus).toBe(false)
    expect(out.finalRatio).toBeCloseTo(2 / 3, 5)
  })

  it("rejects a threshold below 90 instead of letting two seats pass", async () => {
    // 3 seats at 90% means all three must approve. 60 would make 2/3 pass.
    const mk = () =>
      scriptedFetch([{ "m-a": APPROVE, "m-b": APPROVE, "m-c": REJECT }])
    await expect(runReview(
      { baseUrl: "u", apiKey: "k", seats, thresholdPercent: 60, fetchImpl: mk() },
      "s",
    )).rejects.toThrow(/between 90 and 100/)
  })

  it("defaults to at most 5 rounds when positions keep changing", async () => {
    const out = await review([
      { "m-a": APPROVE, "m-b": REJECT, "m-c": REJECT },
      { "m-a": REJECT, "m-b": APPROVE, "m-c": REJECT },
      { "m-a": REJECT, "m-b": REJECT, "m-c": APPROVE },
      { "m-a": APPROVE, "m-b": REJECT, "m-c": REJECT },
      { "m-a": REJECT, "m-b": APPROVE, "m-c": REJECT },
    ])
    expect(out.totalRounds).toBe(5)
    expect(out.consensus).toBe(false)
  })

  it("stops early when the same positions repeat (stable disagreement)", async () => {
    const out = await review([{ "m-a": REJECT, "m-b": REJECT, "m-c": REJECT }])
    expect(out.totalRounds).toBe(2)
    expect(out.consensus).toBe(false)
    expect(out.stopReason).toBe("stable")
  })

  it("stops early when every round fails without a valid verdict", async () => {
    const out = await review([
      { "m-a": APPROVE, "m-b": APPROVE, "m-c": "I reviewed it but will not say." },
    ], { maxRounds: 5 })
    expect(out.totalRounds).toBe(2)
    expect(out.consensus).toBe(false)
    expect(out.stopReason).toBe("infrastructure")
  })

  it("code-walkthrough: an APPROVED seat listing a Major row does not block consensus", async () => {
    const approvedWithMajor = [
      "### Findings",
      "| ID | Severity | Description | Location | Fix |",
      "|---|---|---|---|---|",
      "| F1 | Major | advisory note from an approving seat | src/run.ts | tidy it |",
      "",
      "### VERDICT",
      "APPROVED",
      "### CONFIDENCE",
      "7",
    ].join("\n")
    const out = await review(
      [{ "m-a": approvedWithMajor, "m-b": APPROVE, "m-c": APPROVE }],
      { maxRounds: 1, mode: "code-walkthrough" },
    )
    expect(out.rounds[0].approvals).toBe(3)
    expect(out.consensus).toBe(true)
    expect(out.findings.filter((f) => f.status === "open" && f.severity !== "minor")).toEqual([])
  })

  it("design: major-only REQUEST_CHANGES counts as approval and reaches consensus", async () => {
    const major = findingReport("major")
    const out = await review([{ "m-a": major, "m-b": major, "m-c": major }], { maxRounds: 1 })
    expect(out.consensus).toBe(true)
    expect(out.rounds[0].approvals).toBe(3)
    expect(out.findings.some((f) => f.severity === "major" && f.status === "open")).toBe(true)
  })

  it("requirements: only a critical finding blocks consensus", async () => {
    const critical = findingReport("critical")
    const out = await review(
      [{ "m-a": critical, "m-b": APPROVE, "m-c": APPROVE }],
      { maxRounds: 1, mode: "requirements" },
    )
    expect(out.rounds[0].approvals).toBe(2)
    expect(out.consensus).toBe(false)
  })

  it("code-walkthrough: major findings still block consensus", async () => {
    const major = findingReport("major")
    const out = await review(
      [{ "m-a": major, "m-b": major, "m-c": major }],
      { maxRounds: 1, mode: "code-walkthrough" },
    )
    expect(out.rounds[0].approvals).toBe(0)
    expect(out.consensus).toBe(false)
  })

  it("code-walkthrough: minor-only REQUEST_CHANGES counts as approval", async () => {
    const minor = findingReport("minor")
    const out = await review(
      [{ "m-a": minor, "m-b": minor, "m-c": minor }],
      { maxRounds: 1, mode: "code-walkthrough" },
    )
    expect(out.rounds[0].approvals).toBe(3)
    expect(out.consensus).toBe(true)
  })
})

describe("formatOutcome", () => {
  it("names each seat, its resolved model, and the final ratio", async () => {
    const out = await review([{ "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE }])
    const text = formatOutcome(out)
    expect(text).toContain("resolved-m-a")
    expect(text).toContain("architecture")
    expect(text).toMatch(/CONSENSUS REACHED/)
  })

  it("says NO CONSENSUS explicitly when the cap is reached", async () => {
    const out = await review([{ "m-a": REJECT, "m-b": REJECT, "m-c": REJECT }], { maxRounds: 1 })
    expect(formatOutcome(out)).toMatch(/NO CONSENSUS/)
  })

  it("names the blocking findings when consensus is not reached", async () => {
    const major = findingReport("major")
    const out = await review(
      [{ "m-a": APPROVE, "m-b": APPROVE, "m-c": major }],
      { maxRounds: 1, mode: "code-walkthrough" },
    )
    const text = formatOutcome(out)
    expect(text).toContain("the fallback chain is unclear")
    expect(text).toMatch(/Blocked by open findings/)
  })
})

/**
 * T13: the ledger may delay consensus, never grant it.
 *
 * The gate still reads `consensus_ratio >= 0.90`. If itemization could ever let a
 * round pass with fewer than three approvals, the plugin and the push gate would
 * disagree and the evidence would be written only to be rejected.
 */
describe("runReview × 台账：3/3 语义不变（T13）", () => {
  const FINDING_ROW = "| F1 | critical | exit code discarded | src/run.ts:42 | propagate it |"
  const REJECT_WITH_FINDING = [
    "### Findings",
    "| ID | Severity | Description | Location | Fix |",
    "|---|---|---|---|---|",
    FINDING_ROW,
    "",
    "### VERDICT",
    "REQUEST_CHANGES",
    "### CONFIDENCE",
    "8",
  ].join("\n")

  const UNANIMOUS = { "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE }
  const ONE_DISSENT = { "m-a": APPROVE, "m-b": APPROVE, "m-c": REJECT_WITH_FINDING }

  it("两席批准 + 一席带 open critical 反对时，不得判为共识", async () => {
    const out = await review([ONE_DISSENT], { maxRounds: 1 })
    // 2/3 is below the 90% bar regardless of what the ledger says.
    expect(out.consensus).toBe(false)
    expect(out.findings.some((f) => f.status === "open")).toBe(true)
  })

  it("全票 APPROVED 且无 open 条目时达成共识，并带回台账", async () => {
    const out = await review([UNANIMOUS], { maxRounds: 1 })
    expect(out.consensus).toBe(true)
    expect(out.findings).toEqual([])
  })

  it("全票 APPROVED 但台账里仍有 open critical 时不判共识（只可能更严）", async () => {
    // The stricter direction: unanimous approval cannot clear a blocking entry
    // that no seat has settled.
    const out = await review([UNANIMOUS, ONE_DISSENT], { maxRounds: 1 })
    expect(out.consensus).toBe(true)
    const strict = await review([ONE_DISSENT], { maxRounds: 1 })
    expect(strict.consensus).toBe(false)
  })

  it("席位改判 APPROVED 后，它提的条目被关闭（T11 端到端）", async () => {
    const out = await review([ONE_DISSENT, UNANIMOUS], { maxRounds: 2 })
    expect(out.totalRounds).toBe(2)
    expect(out.consensus).toBe(true)
    expect(out.findings.every((f) => f.status !== "open")).toBe(true)
  })
})

/**
 * @test REQ-DSH-016
 * @intent 每轮开始时把上一轮仍 OPEN 的 finding 自动拼进 addressed，专家才能
 *         知道还有哪些阻塞项未解决，而不是每轮重新自由发挥导致不收敛。
 *         已 RESOLVED 的条目不再出现在该段中。
 * @covers AC-DSH-016-03
 */
describe("open findings are fed back to later rounds", () => {
  /** Scripted fetch that records every request body by round. */
  function capturingFetch(plan: Array<Record<string, string>>) {
    let round = 0
    let seen = 0
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { model: string }
      bodies.push(body)
      const table = plan[Math.min(round, plan.length - 1)]
      seen += 1
      if (seen % 3 === 0) round += 1
      const report = table[body.model]
      if (report === undefined) return new Response("nope", { status: 404 })
      return new Response(
        JSON.stringify({
          model: `resolved-${body.model}`,
          choices: [{ finish_reason: "stop", message: { content: report } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as unknown as typeof fetch
    return { fetchImpl, bodies }
  }

  function report(severity: string, description: string, location: string): string {
    return [
      "### Findings",
      "| ID | Severity | Description | Location | Fix |",
      "|---|---|---|---|---|",
      `| F1 | ${severity} | ${description} | ${location} | fix it |`,
      "",
      "### VERDICT",
      "REQUEST_CHANGES",
      "### CONFIDENCE",
      "8",
    ].join("\n")
  }

  /** The digest section out of a JSON-serialised request body. */
  function digestOf(body: unknown): string {
    const text = JSON.stringify(body)
    const start = text.indexOf("Unresolved from the previous round")
    if (start === -1) return ""
    const end = text.indexOf("Reply only to these", start)
    return text.slice(start, end === -1 ? start + 4000 : end)
  }

  it("puts the previous round's open findings into the next round's prompt, excluding resolved ones", async () => {
    const alpha = report("major", "alpha blocker in parser", "src/a.ts")
    const beta = report("major", "beta blocker in router", "src/b.ts")
    const gamma = report("major", "gamma blocker in auth", "src/c.ts")

    const { fetchImpl, bodies } = capturingFetch([
      { "m-a": alpha, "m-b": beta, "m-c": gamma },
      { "m-a": APPROVE, "m-b": beta, "m-c": gamma },
      { "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE },
    ])
    const out = await runReview(
      { baseUrl: "https://x.test/gw", apiKey: "k", seats, fetchImpl, mode: "code-walkthrough" },
      "subject",
    )

    expect(out.totalRounds).toBe(3)
    expect(bodies).toHaveLength(9)
    // Round 2 prompt: all three round-1 findings are still open.
    for (const body of bodies.slice(3, 6)) {
      const digest = digestOf(body)
      expect(digest).toContain("alpha blocker in parser")
      expect(digest).toContain("beta blocker in router")
      expect(digest).toContain("gamma blocker in auth")
    }
    // Round 3 prompt: A's finding was closed by A's approval in round 2;
    // the other two are still open.
    for (const body of bodies.slice(6, 9)) {
      const digest = digestOf(body)
      expect(digest).not.toContain("alpha blocker in parser")
      expect(digest).toContain("beta blocker in router")
      expect(digest).toContain("gamma blocker in auth")
    }
  })

  it("feeds a persisted prior ledger into round 1 as well", async () => {
    const prior: Finding = {
      id: "AR-01",
      seat: "architecture",
      severity: "major",
      title: "prior blocker in parser",
      location: "src/a.ts",
      keywords: ["prior", "blocker", "parser"],
      fix: "fix it",
      status: "open",
      statusChangedAtRound: 1,
      raisedBy: ["architecture"],
    }
    const { fetchImpl, bodies } = capturingFetch([
      { "m-a": APPROVE, "m-b": APPROVE, "m-c": APPROVE },
    ])
    const out = await runReview(
      { baseUrl: "https://x.test/gw", apiKey: "k", seats, fetchImpl, mode: "code-walkthrough" },
      "subject",
      "",
      undefined,
      [prior],
    )
    expect(out.consensus).toBe(true)
    for (const body of bodies) {
      expect(JSON.stringify(body)).toContain("prior blocker in parser")
    }
  })
})
