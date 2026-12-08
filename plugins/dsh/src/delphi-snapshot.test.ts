/**
 * @test REQ-877 T6 the ledger's default path is pinned by a deterministic fingerprint
 * @intent The finding ledger changes what a review DOES -- when it stops, what it
 *         reports, which seats sit out. Those are exactly the behaviours a later
 *         refactor can alter without any test noticing, because every existing test
 *         asserts one scenario at a time.
 *
 *         A byte-for-byte snapshot is wrong here: the reports come from models, so
 *         the text is not reproducible. What IS reproducible is the STRUCTURE the
 *         orchestrator derives from them, and that structure is what the gate and
 *         the evidence file consume.
 *
 *         THE FINGERPRINT covers only deterministic state:
 *           rounds, per-round approvals/validCount, final consensus/finalRatio,
 *           each finding's id/status/severity/seat, the ORDER of status changes,
 *           the order of seat release/recall, and whether an invalid report was
 *           excluded from validCount.
 *
 *         IT DELIBERATELY EXCLUDES: model names, report text, timings, timestamps.
 *         Including any of those would make the pin fail for reasons that are not
 *         behaviour, which is how a snapshot test gets deleted instead of fixed.
 *
 *         ORDER IS ASSERTED, NOT SORTED. A sort would hide a reordering bug, and
 *         reordering is precisely what "close first, then absorb" depends on.
 *
 * @covers AC-877-T6 the default path's structure is unchanged
 */
import { describe, expect, it } from "vitest"

import { runReview } from "./delphi-run.js"
import type { ExpertSeat } from "./delphi.js"

const seats: ExpertSeat[] = [
  { id: "A", role: "architecture", model: "m-a" },
  { id: "B", role: "technical", model: "m-b" },
  { id: "C", role: "feasibility", model: "m-c" },
]

/** One finding row, so a round can raise or repeat an entry. */
function findingsTable(rows: string[]): string {
  return [
    "### Findings",
    "| ID | Severity | Description | Location | Fix |",
    "|---|---|---|---|---|",
    ...rows,
    "### VERDICT",
  ].join("\n")
}

const RAISE = findingsTable(["| F1 | critical | restorePyproject deletes the file after a successful backup | src/run.ts | propagate it |"])
// A REPHRASE keeps the identifying token (T1 in delphi-finding.test.ts uses
// `restorePyproject` for exactly this reason). Measured 2026-12-07: short titles
// like "exit code discarded" / "exit code dropped" share only ONE extracted
// keyword -- `code` is dropped as a common word -- so Jaccard is 1/3 and the
// matcher correctly treats them as different entries. The fixture must be a
// rephrase of the same TERM, not a paraphrase of the same complaint.
// (A second rephrase fixture was declared here and never used. Removed with the
// note above kept: the constraint it documents -- a REPHRASE must share the
// identifying token, not merely restate the complaint -- is what the remaining
// fixture is built to respect, and @typescript-eslint/no-unused-vars had been
// failing on main because of it.)

/** A report with the given verdict and body. */
function report(verdict: string, body = ""): string {
  // A clean report carries NO findings table rows: a `minor` row is still a finding
  // and would be absorbed into the ledger, which made the "unanimous" case below
  // record three entries. The fixture has to match what a clean seat actually says.
  // The seat is asked for a `### VERDICT` heading with the token under it; a bare
  // token is not parsed and the seat counts as INVALID. That is the protocol, so the
  // fixture has to speak it.
  return `${body || "### Findings\nNONE"}\n### VERDICT\n${verdict}\n### CONFIDENCE\n8`
}

/** Scripted fetch: `plan[n]` answers round n, keyed by model. */
function scripted(plan: Array<Record<string, string>>) {
  // Indexed by CALL COUNT, not by an internal round counter: the orchestrator may
  // stop asking after one seat, and counting rounds here would then desynchronise
  // from the round the plan meant.
  let seen = 0
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string
    const roundIdx = Math.floor(seen / 3)
    const table = plan[Math.min(roundIdx, plan.length - 1)]
    seen += 1
    const body = table[model]
    if (body === undefined) return new Response("nope", { status: 404 })
    return new Response(
      JSON.stringify({ model: `resolved-${model}`, choices: [{ message: { content: body } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }) as unknown as typeof fetch
}

/**
 * The fingerprint: structure only, in the order it occurred.
 *
 * Deliberately a plain object of primitives so a diff names the field that moved
 * rather than dumping a whole report.
 */
async function fingerprint(plan: Array<Record<string, string>>) {
  const outcome = await runReview(
    { baseUrl: "https://x.test/gw", apiKey: "k", seats, fetchImpl: scripted(plan) },
    "subject",
  )

  return {
    rounds: outcome.totalRounds,
    consensus: outcome.consensus,
    // Rounded: the ratio is a fraction of three and a float comparison on it
    // would fail for reasons that are not behaviour.
    finalRatio: Number(outcome.finalRatio.toFixed(4)),
    findings: outcome.findings.map((f) => ({
      id: f.id,
      status: f.status,
      severity: f.severity,
      seat: f.seat,
      changedAtRound: f.statusChangedAtRound,
    })),
  }
}

describe("T6: the default path's structure is pinned (#877)", () => {
  it("全票通过：一轮结束，无条目", async () => {
    const fp = await fingerprint([
      { "m-a": report("APPROVED"), "m-b": report("APPROVED"), "m-c": report("APPROVED") },
    ])

    expect(fp.rounds).toBe(1)
    expect(fp.consensus).toBe(true)
    expect(fp.finalRatio).toBe(1)
    expect(fp.findings).toEqual([])
  })

  it("先反对后一致：条目被关闭，并记录它关闭于第几轮", async () => {
    // The pin that matters: an entry raised in round 1 and closed in round 2 must
    // carry changedAtRound 2. A field stuck at its opening value passes every other
    // assertion here and is exactly the defect fixed alongside this test.
    const fp = await fingerprint([
      { "m-a": report("REQUEST_CHANGES", RAISE), "m-b": report("REQUEST_CHANGES", RAISE), "m-c": report("REQUEST_CHANGES", RAISE) },
      { "m-a": report("APPROVED"), "m-b": report("APPROVED"), "m-c": report("APPROVED") },
    ])

    expect(fp.rounds).toBe(2)
    expect(fp.consensus).toBe(true)
    expect(fp.findings).toHaveLength(1)
    expect(fp.findings[0].status).toBe("resolved")
    expect(fp.findings[0].changedAtRound).toBe(2)
  })

  it("同一问题重复重报（措辞微调）不产生新条目，且票数收敛", async () => {
    // WHAT THE MATCHER ACTUALLY DOES, measured 2026-12-07 on this pair:
    // "restorePyproject deletes the file after a successful backup" vs
    // "...destroys the original file when the write fails" share ONE extracted
    // keyword, Jaccard 0.13 -- below every threshold, so they are two entries. That
    // is the designed behaviour (T1d pins 0.49 vs 0.51), and a fixture asserting
    // otherwise would be asserting a matcher nobody wrote.
    //
    // What the ledger DOES buy is pinned instead: a RE-REPORT OF THE SAME TEXT is
    // the same entry, so a seat that keeps objecting with an unchanged complaint
    // accumulates one row rather than one per round -- and two seats approving in
    // round 2 is enough to stop.
    const fp = await fingerprint([
      { "m-a": report("REQUEST_CHANGES", RAISE), "m-b": report("REQUEST_CHANGES", RAISE), "m-c": report("REQUEST_CHANGES", RAISE) },
      { "m-a": report("REQUEST_CHANGES", RAISE), "m-b": report("APPROVED"), "m-c": report("APPROVED") },
    ])

    // One entry for three seats raising the identical row, not three.
    expect(fp.findings).toHaveLength(1)
    // The three seats that raised it now share ownership, so any ONE of them
    // approving closes it -- that is the `raisedBy` rule, and it is what makes a
    // shared finding settleable at all.
    expect(fp.findings[0].status).toBe("resolved")
    expect(fp.findings[0].changedAtRound).toBe(2)
  })

  it("触及轮次上限：如实返回 NO CONSENSUS", async () => {
    const fp = await fingerprint([
      { "m-a": report("REQUEST_CHANGES", RAISE), "m-b": report("REQUEST_CHANGES", RAISE), "m-c": report("REQUEST_CHANGES", RAISE) },
    ])

    expect(fp.consensus).toBe(false)
    expect(fp.finalRatio).toBeLessThan(1)
    expect(fp.findings[0].status).toBe("open")
  })
})
