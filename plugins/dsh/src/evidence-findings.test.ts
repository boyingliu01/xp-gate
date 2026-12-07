/**
 * @test REQ-DSH-016 the review's ledger is RECORDED, never validated
 * @intent 最小落盘的存在理由只有一个：让匹配器可以被真实评审数据观察和校准。
 *         所以它必须满足两条相反的要求——**写得出来**，且**绝不能改变门禁判定**。
 *
 *         一旦 findings 参与校验，省略这个字段就成了绕过检查的路径（设计
 *         §10.1(c) 记录过这个漏洞）。因此这里的测试同时钉住"能写"和"不参与"。
 * @covers AC-DSH-016-03
 */

import { describe, expect, it } from "vitest"
import { buildEvidence } from "./evidence.js"

const HEAD = "b".repeat(40)
const BRANCH = "sprint/2026-12-01-01"
const NOW = new Date("2026-12-01T10:00:00.000Z")

const SEATS = [
  { role: "architecture", model: "g-deepseek-v4-pro", resolved: "deepseek-v4-pro-ga" },
  { role: "technical", model: "g-qwen3.7-max", resolved: "qwen3.7-max" },
  { role: "feasibility", model: "g-minimax-m3", resolved: "MiniMax-M3" },
]

const OPEN_CRITICAL = {
  id: "TC-01",
  seat: "technical",
  severity: "critical",
  status: "open",
  location: "src/run.ts",
  title: "exit code discarded",
}

/** Build approved evidence, optionally carrying a ledger. */
function approved(findings?: ReadonlyArray<typeof OPEN_CRITICAL>) {
  return buildEvidence({
    head: HEAD,
    branch: BRANCH,
    seats: SEATS,
    verdict: "APPROVED",
    now: NOW,
    ...(findings === undefined ? {} : { findings }),
  })
}

describe("findings 落盘：写得出来，且不改变判定", () => {
  it("带台账时写出 findings，字段逐一保留", () => {
    const evidence = approved([OPEN_CRITICAL])
    expect(evidence.findings).toHaveLength(1)
    expect(evidence.findings?.[0]).toMatchObject({ id: "TC-01", status: "open", severity: "critical" })
  })

  it("不传台账、全票通过时必须写出空台账（#878 T7b）", () => {
    // THIS REVERSES an earlier assertion, deliberately.
    //
    // The old reasoning was sound: "nothing recorded" and "nothing was ever
    // reported" are different facts, and `[]` claims the second. But the gate
    // cannot tell them apart either -- so an evidence file could claim
    // `consensus_ratio: 1.0` and omit the array, and the anti-forgery check was
    // bypassed by deleting the evidence it examines (caught at R3 by the technical
    // seat, #878).
    //
    // A unanimous review now states the fact it is asserting: the panel produced no
    // entries. The writer and the validator must agree, or every clean review emits
    // a document its own gate refuses.
    expect(approved()).toHaveProperty("findings")
    expect(approved().findings).toEqual([])
  })

  it("空台账在 1.0 时同样写出空数组", () => {
    expect(approved([]).findings).toEqual([])
  })

  it("低于 1.0 时，空台账仍然缺席而不是空数组", () => {
    // Below 1.0 the ratio already admits something was open; writing `[]` there
    // would claim the opposite, so the original reasoning survives where it applies.
    const evidence = buildEvidence({
      head: HEAD,
      branch: BRANCH,
      seats: SEATS,
      verdict: "APPROVED",
      now: NOW,
      consensusRatio: 0.9,
    })
    expect(evidence).not.toHaveProperty("findings")
  })

  it("台账里的 open critical 不会让 buildEvidence 拒绝出证", () => {
    // Deliberate: the ledger is diagnostic. If it could block here, a review that
    // the panel genuinely approved would lose its evidence for a formatting
    // reason -- and the gate would learn to trust a field it never validated.
    const evidence = approved([OPEN_CRITICAL, { ...OPEN_CRITICAL, id: "AR-02", severity: "major" }])
    expect(evidence.verdict).toBe("APPROVED")
    expect(evidence.consensus_ratio).toBe(1)
  })

  it("门禁校验的那些字段不受台账存在与否影响", () => {
    const strip = (e: { findings?: unknown }) => ({ ...e, findings: undefined })
    expect(strip(approved([OPEN_CRITICAL]))).toEqual(strip(approved()))
  })
})
