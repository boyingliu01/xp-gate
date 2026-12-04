import { describe, it, expect } from "vitest"

import { closeByAnyOwner, emptyLedger, ledgerPrompt, updateLedger } from "./delphi-ledger.js"
import { matchFinding } from "./delphi-finding.js"
import type { Finding } from "./delphi-finding.js"
import type { RoundResult } from "./delphi.js"
import type { ExpertVerdict } from "./delphi.js"

/**
 * @test REQ-DSH-016 条目台账必须在轮次之间保住"这条已关闭"
 * @intent A 类问题的根因是二值表决表达不了"还是那批旧问题、已经关了"。
 *         台账把这句话变成事实：一轮结束时，席位说 APPROVED 的、它自己提的
 *         条目就被关闭；下一轮的 prompt 明确告诉它"CLOSED 的别再说一遍"。
 *
 *         这里钉住的是 T11/T12 的端到端语义：已修的不再重复阻断，
 *         驳回的可冻结。
 * @covers AC-DSH-016-03
 */

const ROW = "| F1 | critical | exit code discarded | src/run.ts:42 | propagate it |"

/** A seat report carrying one finding row. */
function report(row: string = ROW): string {
  return [
    "### Findings",
    "| ID | Severity | Description | Location | Fix |",
    "|---|---|---|---|---|",
    row,
    "",
    "### VERDICT",
    "REQUEST_CHANGES",
  ].join("\n")
}

/** A seat's verdict for one round. */
function verdict(role: string, v: string, body: string): ExpertVerdict {
  return {
    id: role,
    role,
    requestedModel: `m-${role}`,
    resolvedModel: `r-${role}`,
    verdict: v as "APPROVED" | "REQUEST_CHANGES",
    confidence: 8,
    counted: true,
    // #904: derived from the body, so this fixture keeps agreeing with the producer.
    blocksConsensus: v !== "APPROVED" && /\|\s*critical\s*\|/i.test(body),
    criticalConcerns: [] as readonly string[],
    majorConcerns: [] as readonly string[],
    minorConcerns: [] as readonly string[],
    report: body,
  }
}

/** One round built from the given verdicts. */
function round(n: number, verdicts: ExpertVerdict[]): RoundResult {
  const approvals = verdicts.filter((v) => v.verdict === "APPROVED").length
  return {
    round: n,
    verdicts,
    validCount: verdicts.length,
    approvals,
    consensusRatio: approvals / verdicts.length,
    reachedConsensus: false,
  }
}

describe("T11/T12 台账：已修的不再重复阻断，驳回的可冻结", () => {
  it("T11: 席位改判 APPROVED 后，它自己提的条目被关闭", () => {
    // Round 1: technical raises a finding. Round 2: technical approves.
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    expect(first.findings).toHaveLength(1)
    expect(first.findings[0].status).toBe("open")

    const second = updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [verdict("technical", "APPROVED", "### Findings\nNONE")]),
    )
    expect(second.closed).toHaveLength(1)
    expect(second.findings[0].status).toBe("resolved")
  })

  it("T11: 关闭的条目在后续轮仍然在台账里，不会被悄悄删掉", () => {
    // Dropping it would make a seat that raised it think it was forgotten.
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const second = updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [verdict("technical", "APPROVED", "### Findings\nNONE")]),
    )
    expect(second.findings.map((f) => f.status)).toContain("resolved")
  })

  it("T11: 另一个席位说 APPROVED 不会关掉别人提的条目", () => {
    // Only the seat that RAISED a finding can settle it -- otherwise one
    // agreeable seat could silently clear another's objection.
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const second = updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [
        verdict("technical", "REQUEST_CHANGES", ""),
        verdict("architecture", "APPROVED", "### Findings\nNONE"),
      ]),
    )
    expect(second.findings[0].status).toBe("open")
  })

  it("T12: 同一席位下一轮重提同一条时，复用原 ID 而不是新建", () => {
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const second = updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [
        verdict(
          "technical",
          "REQUEST_CHANGES",
          report("| F9 | critical | the exit code from the command is discarded | src/run.ts:77 | keep it |"),
        ),
      ]),
    )
    expect(second.opened).toHaveLength(0)
    expect(second.findings).toHaveLength(1)
  })

  it("两个席位在同一路径报同一个问题时合并为一条，seat 记为 multi", () => {
    const only = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const merged = updateLedger(
      { findings: only.findings, round: 1 },
      round(2, [verdict("architecture", "REQUEST_CHANGES", report())]),
    )
    expect(merged.findings).toHaveLength(1)
    expect(merged.findings[0].seat).toBe("multi")
  })
})

describe("台账 prompt：把 CLOSED 说清楚，否则席位会重提", () => {
  it("空台账不产生 prompt 段", () => {
    expect(ledgerPrompt(emptyLedger())).toBe("")
  })

  it("prompt 里列出 OPEN 与 RESOLVED 两种状态", () => {
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const second = updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [verdict("technical", "APPROVED", "### Findings\nNONE")]),
    )
    const prompt = ledgerPrompt({ findings: second.findings, round: 2 })
    expect(prompt).toContain("RESOLVED")
    expect(prompt).toMatch(/Do not raise them again/)
  })

  it("prompt 报出仍在阻断的条目数", () => {
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const prompt = ledgerPrompt({ findings: first.findings, round: 1 })
    expect(prompt).toContain("1 still blocking")
  })
})

describe("台账与匹配器的一致性", () => {
  it("台账里的 id 由匹配器分配，报告的 ID 列被忽略", () => {
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    // The seat wrote "F1"; the ledger must use its own prefix scheme.
    expect(first.findings[0].id).toBe("TC-01")
  })

  it("匹配器对手写台账条目也能复用（同一路径同一描述）", () => {
    const ledger = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", report())]))
    const again = matchFinding(
      {
        seat: "technical",
        severity: "critical",
        title: "exit code discarded",
        location: "src/run.ts:42",
        fix: "propagate it",
      },
      ledger.findings,
    )
    expect(again.reused).toBe(true)
  })
})

/**
 * T16: a finding two seats raised must still be closable.
 *
 * The first review batch made `seat` become "multi" when two seats report the
 * same defect. This module then closed by `f.seat === verdict.role`, and "multi"
 * equals no role -- so a shared finding could NEVER be settled. Measured: it
 * stays open forever, blocks consensus forever, and the review loops until the
 * round cap. The panel found it 0/3 across five rounds.
 */
describe("T16 multi 条目必须能被关闭", () => {
  /** One report carrying the same finding, so the second seat makes it multi. */
  const SHARED = report()

  /** Round 1 from technical, round 2 from architecture: one shared id. */
  function sharedFinding(): readonly Finding[] {
    const first = updateLedger(emptyLedger(), round(1, [verdict("technical", "REQUEST_CHANGES", SHARED)]))
    return updateLedger(
      { findings: first.findings, round: 1 },
      round(2, [verdict("architecture", "REQUEST_CHANGES", SHARED)]),
    ).findings
  }

  it("两个席位报同一条后，任一原席位批准即可关闭", () => {
    const merged = sharedFinding()
    expect(merged).toHaveLength(1)
    expect(merged[0].seat).toBe("multi")
    expect(closeByAnyOwner(merged, "technical")).toBe(1)
  })

  it("multi 条目在没有任何原席位批准时保持 open", () => {
    expect(closeByAnyOwner(sharedFinding(), "feasibility")).toBe(0)
  })

  it("两个原席位都记录在 raisedBy 里，不只是先到的那个", () => {
    expect(sharedFinding()[0].raisedBy).toEqual(["technical", "architecture"])
  })
})
