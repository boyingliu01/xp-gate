import { describe, it, expect } from "vitest"

import { blockingFindings, releaseSeats } from "./delphi-seats.js"
import type { SeatState } from "./delphi-seats.js"
import type { Finding } from "./delphi-finding.js"

/**
 * @test REQ-DSH-016 条目化只改变"何时停止询问"，不改变"什么叫通过"
 * @intent 两个规则，一个共同的不变量：**台账不能把门禁变松**。
 *
 *         席位释放是为了省掉无意义的重问，但它极易被写成"跳过即通过"——
 *         那会让一个 REQUEST_CHANGES 的席位凭空消失。召回则相反：没有它，
 *         被释放的席位永远不知道别的席位后来发现了什么。
 *
 *         阻断判定也一样：minor 与 disproved 不得阻断，否则一个已被实测
 *         推翻的问题可以永远拖住评审。
 * @covers AC-DSH-016-03
 */

/** A finding with the fields these rules read; everything else is filler. */
function finding(overrides: Partial<Finding>): Finding {
  return {
    id: "TC-01",
    seat: "technical",
    severity: "critical",
    title: "t",
    location: "src/a.ts",
    keywords: ["alpha", "bravo"],
    fix: "f",
    status: "open",
    statusChangedAtRound: 1,
    ...overrides,
  }
}

/** A seat that approved, released or not. */
function seat(overrides: Partial<SeatState> = {}): SeatState {
  return { seat: "architecture", verdict: "APPROVED", released: false, ...overrides }
}

describe("blockingFindings：按模式区分阻塞级别", () => {
  it("design/requirements 只有 open critical 阻断，major/minor 不阻断", () => {
    const findings = [
      finding({ id: "A", severity: "critical" }),
      finding({ id: "B", severity: "major" }),
      finding({ id: "C", severity: "minor" }),
    ]
    expect(blockingFindings(findings, "design").map((f) => f.id)).toEqual(["A"])
    expect(blockingFindings(findings, "requirements").map((f) => f.id)).toEqual(["A"])
  })

  it("code-walkthrough 保留更严的代码标准：open critical 与 major 都阻断", () => {
    const findings = [
      finding({ id: "A", severity: "critical" }),
      finding({ id: "B", severity: "major" }),
      finding({ id: "C", severity: "minor" }),
    ]
    expect(blockingFindings(findings, "code-walkthrough").map((f) => f.id)).toEqual(["A", "B"])
  })

  it("minor 不阻断", () => {
    expect(blockingFindings([finding({ severity: "minor" })], "design")).toHaveLength(0)
    expect(blockingFindings([finding({ severity: "minor" })], "code-walkthrough")).toHaveLength(0)
  })

  it("disproved 的 critical 不阻断——已被实测推翻的问题不能永远拖住评审", () => {
    expect(blockingFindings([finding({ status: "disproved" })], "design")).toHaveLength(0)
  })

  it("resolved 的 critical 不阻断", () => {
    expect(blockingFindings([finding({ status: "resolved" })], "design")).toHaveLength(0)
  })

  it("空台账没有任何阻断", () => {
    expect(blockingFindings([], "design")).toHaveLength(0)
  })
})

describe("releaseSeats：释放只省重问，绝不放行", () => {
  it("T5: REQUEST_CHANGES 的席位不会被释放，也不会变成 APPROVED", () => {
    // The one shape this mechanism must never produce: skipping a dissent.
    const [out] = releaseSeats([seat({ verdict: "REQUEST_CHANGES" })], [])
    expect(out.verdict).toBe("REQUEST_CHANGES")
    expect(out.released).toBe(false)
  })

  it("T4: APPROVED 且无 open 条目时释放，票型不变", () => {
    const [out] = releaseSeats([seat()], [])
    expect(out.released).toBe(true)
    expect(out.verdict).toBe("APPROVED")
  })

  it("T4: 有 open critical 时不释放", () => {
    const [out] = releaseSeats([seat()], [finding({ severity: "critical", status: "open" })])
    expect(out.released).toBe(false)
  })

  it("T9: 出现新 open critical 时，已释放的席位被召回", () => {
    const [out] = releaseSeats([seat({ released: true })], [finding({ status: "open" })])
    expect(out.released).toBe(false)
  })

  it("T9b: major 升到 critical 同样触发召回", () => {
    // Severity only escalates, so a finding that became critical mid-review is
    // exactly the case a released seat must be brought back for.
    const escalated = finding({ severity: "critical", statusChangedAtRound: 2 })
    expect(releaseSeats([seat({ released: true })], [escalated])[0].released).toBe(false)
  })

  it("只有 minor 或已关闭条目时，释放照常", () => {
    const harmless = [
      finding({ id: "A", severity: "minor", status: "open" }),
      finding({ id: "B", severity: "critical", status: "disproved" }),
    ]
    expect(releaseSeats([seat()], harmless)[0].released).toBe(true)
  })

  it("多个席位各自独立判定，不会因为一个席位有问题就全部召回", () => {
    const seats = [seat(), seat({ seat: "technical", verdict: "REQUEST_CHANGES" })]
    const out = releaseSeats(seats, [])
    expect(out.map((s) => s.released)).toEqual([true, false])
  })

  it("释放不修改输入对象", () => {
    const input = seat({ released: false })
    releaseSeats([input], [])
    expect(input.released).toBe(false)
  })
})
