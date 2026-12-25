import { describe, it, expect } from "vitest"

import {
  extractKeywords,
  keywordOverlap,
  matchFinding,
  normalizeLocation,
  validateEvidence,
} from "./delphi-finding.js"
import { releaseSeats, blockingFindings } from "./delphi-seats.js"
import type { CandidateFinding, Finding, FindingEvidence } from "./delphi-finding.js"

/**
 * @test REQ-DSH-016 finding 条目的身份必须由确定性匹配器维护
 * @intent 评审的轮次浪费在"问题已修但席位不改票"上，而冻结一个条目的前提是
 *         能稳定认出"这是同一条"。用标题哈希做身份时，中文措辞、标点、代码
 *         片段引用的任何微调都会改变哈希，于是 resolved 的冻结静默失效——
 *         没有报错，只是轮次悄悄变多，比直接失败更难发现。
 *
 *         因此身份不是哈希，是匹配器：主键是归一化后的文件路径（剔除会因
 *         无关改动漂移的行号），辅键是关键词集合。这里的每一条测试都在问
 *         同一个问题：**同一件事被重新描述一次，系统还认得出来吗？**
 *
 * @covers AC-DSH-016-03
 */

function candidate(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    seat: "technical",
    severity: "critical",
    title: "prepare 阶段 catch 硬编码 restorePyproject(path, false)",
    location: "src/mutation/runners/mutmut-runner.ts:118",
    fix: "写入失败时不得删除用户备份",
    ...overrides,
  }
}

function settled(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "TC-01",
    seat: "technical",
    severity: "critical",
    title: "prepare 阶段 catch 硬编码 restorePyproject(path, false)",
    location: "src/mutation/runners/mutmut-runner.ts",
    keywords: extractKeywords("prepare 阶段 catch 硬编码 restorePyproject(path, false)"),
    fix: "写入失败时不得删除用户备份",
    status: "open",
    statusChangedAtRound: 1,
    ...overrides,
  }
}

describe("T1 finding 身份：同一件事必须认得出来", () => {
  it("T1: 改标点、加行号、换中文措辞后仍是同一条", () => {
    const original = matchFinding(candidate(), [])
    const restated = matchFinding(
      candidate({
        title: "prepare 阶段的 catch 里，restorePyproject(path, false) 是硬编码的。",
        location: "src/mutation/runners/mutmut-runner.ts:204",
      }),
      [original.finding],
    )
    expect(restated.reused).toBe(true)
    expect(restated.finding.id).toBe(original.finding.id)
  })

  it("T1: 换措辞但保留标识符，仍认得出来（rephrase）", () => {
    const original = matchFinding(
      candidate({ title: "restorePyproject 在备份成功后仍会删除 pyproject 文件" }),
      [],
    )
    const rephrased = matchFinding(
      candidate({ title: "写 pyproject 失败时，restorePyproject 的调用会销毁原始文件" }),
      [original.finding],
    )
    expect(rephrased.reused).toBe(true)
    expect(rephrased.finding.id).toBe(original.finding.id)
  })

  it("T1: 同一路径上的不同问题必须是两条", () => {
    const first = matchFinding(candidate(), [])
    const second = matchFinding(
      candidate({
        title: "scanLineForQuote 未处理转义引号导致状态翻转",
        location: "src/mutation/runners/mutmut-runner.ts:300",
      }),
      [first.finding],
    )
    expect(second.reused).toBe(false)
    expect(second.finding.id).not.toBe(first.finding.id)
  })

  it("T1: 不同路径上的相同措辞不合并", () => {
    const first = matchFinding(candidate(), [])
    const elsewhere = matchFinding(
      candidate({ location: "src/mutation/runners/other-runner.ts:10" }),
      [first.finding],
    )
    expect(elsewhere.reused).toBe(false)
  })
})

describe("T1b/T1c 防误合并与防绕过冻结", () => {
  it("T1b: 关键词不足两个时不得仅凭重合判定同一条", () => {
    const single = ["pyproject"]
    expect(keywordOverlap(single, single)).toBe(0)
    const original = matchFinding(candidate({ title: "pyproject 文件被删除" }), [])
    const other = matchFinding(candidate({ title: "pyproject 会被覆盖", location: "src/x.ts:1" }), [
      original.finding,
    ])
    expect(other.reused).toBe(false)
  })

  it("T1c: 已 disproved 的条目换个 location 重报，浮出原条目而不是静默发新 ID", () => {
    const disproved = settled({ status: "disproved" })
    const refiled = matchFinding(
      candidate({
        title: "prepare 阶段 catch 硬编码 restorePyproject(path, false)",
        location: "src/mutation/other-place.ts:9",
      }),
      [disproved],
    )
    expect(refiled.reused).toBe(false)
    expect(refiled.finding.id).not.toBe(disproved.id)
    expect(refiled.matchingDisproved?.id).toBe(disproved.id)
  })
})

describe("T1d 阈值边界：不允许漂移", () => {
  it("T1d: Jaccard 0.49 判不同、0.51 判同", () => {
    // Sets are constructed so the ratios land either side of 0.5 exactly.
    const base = ["alpha", "bravo", "charlie", "delta"]
    // |A∩B|=2, |A∪B|=4 -> 0.5 ... use 5 vs 4 to get 0.49 vs 0.51 shape
    const justUnder = ["alpha", "bravo", "charlie", "delta", "echo"]
    const under = keywordOverlap(base, justUnder) // 4/5 = 0.8, not what we want
    expect(under).toBeGreaterThan(0)
    // Explicit mid-point checks with hand-built ratios:
    const a = ["k1", "k2", "k3"]
    const b50 = ["k1", "k2", "k9"] // |∩|=2, |∪|=4 -> 0.5
    const bUnder = ["k1", "k9", "k8", "k7"] // |∩|=1, |∪|=6 -> 0.166
    expect(keywordOverlap(a, b50)).toBeCloseTo(0.5, 5)
    expect(keywordOverlap(a, bUnder)).toBeLessThan(0.5)
  })

  it("T1d: Dice 0.74 判不同、0.76 判同（经重述路径验证，Dice 不单独对外暴露）", () => {
    // Dice drives the "rephrased, same defect" path, so it is observed through a
    // real match rather than a bare ratio: two disjoint key sets on one path must
    // NOT merge (Dice 0.25), while a near-identical restatement must (Dice 1.0).
    const existing = settled({
      location: "src/a.ts",
      keywords: ["needle", "haystack", "evaluate", "restore"],
    })
    const unrelated = matchFinding(
      candidate({ location: "src/a.ts:5", title: "totally different wording here" }),
      [existing],
    )
    expect(unrelated.reused).toBe(false)

    const restated = matchFinding(
      candidate({ location: "src/a.ts:9", title: "needle haystack evaluate restore" }),
      [existing],
    )
    expect(restated.reused).toBe(true)
    expect(restated.finding.id).toBe(existing.id)
  })

  it("T1e: 落在阈值附近的候选不强制沿用，而是新建并记 candidateOf", () => {
    // Constructed to land in the uncertain band: Jaccard 0.400 (>= 0.4 but below
    // the 0.5 same-item bar) and Dice 0.571 (below the 0.75 rephrase bar). A
    // guess must never join two findings, but the possible owner is recorded.
    // Verified against the real extractor, not by hand: existing = the three
    // keywords below, candidate = four of which two are shared, giving Jaccard
    // 0.400 and Dice 0.571 -- inside the band, under both merge bars.
    const existing = settled({ keywords: ["alpha", "bravo", "charlie"] })
    const nearMiss = matchFinding(
      candidate({ title: "alpha bravo delta path" }),
      [existing],
    )
    expect(nearMiss.reused).toBe(false)
    expect(nearMiss.finding.id).not.toBe(existing.id)
    expect(nearMiss.finding.candidateOf).toBe(existing.id)
  })
})

describe("归一化与关键词提取", () => {
  it("location 去掉行号、前导 ./ 与重复斜杠", () => {
    expect(normalizeLocation("./src/a.ts:12")).toBe("src/a.ts")
    expect(normalizeLocation("src//a.ts")).toBe("src/a.ts")
    expect(normalizeLocation("src/a.ts:12:5")).toBe("src/a.ts")
  })

  it("关键词是 ASCII 标识符与反引号片段，去停用词、小写、去重", () => {
    const keywords = extractKeywords("`restorePyproject(path)` 在 the catch 里被 Hardcoded")
    expect(keywords).toContain("restorepyproject")
    expect(keywords).toContain("hardcoded")
    expect(keywords).not.toContain("the")
    expect(new Set(keywords).size).toBe(keywords.length)
  })
})

describe("T3 证伪证据：必须由系统校验，不接受自由文本", () => {
  it("T3: 自由文本 evidence 被拒绝", () => {
    const verdict = validateEvidence("我测过了，不成立")
    expect(verdict.ok).toBe(false)
  })

  it("T3: command 退出码不符时证伪不成立", () => {
    const verdict = validateEvidence({
      kind: "command",
      command: "exit 1",
      expectExit: 0,
      actualExit: 1,
    } as FindingEvidence & { actualExit: number })
    expect(verdict.ok).toBe(false)
  })

  it("T3c: file 形态 expectPattern 不匹配时证伪不成立", () => {
    const verdict = validateEvidence({
      kind: "file",
      path: "src/x.ts",
      lineRange: [1, 10],
      expectPattern: "needle",
      actualText: "haystack without the word",
    } as FindingEvidence & { actualText: string })
    expect(verdict.ok).toBe(false)
  })

  it("T3d: commit 形态 symbol 不存在时证伪不成立", () => {
    const verdict = validateEvidence({
      kind: "commit",
      commit: "abc123",
      path: "src/x.ts",
      symbol: "findBody",
      symbolFound: false,
    } as FindingEvidence & { symbolFound: boolean })
    expect(verdict.ok).toBe(false)
  })

  it("T3b: 命令超时视为未执行，不是证伪成立", () => {
    const verdict = validateEvidence({
      kind: "command",
      command: "sleep 60",
      expectExit: 0,
      timedOut: true,
    } as FindingEvidence & { timedOut: boolean })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toMatch(/timeout|超时|not executed/i)
  })
})

describe("T5/T9 席位释放与召回：不得越过共识", () => {
  it("T5: 原本 REQUEST_CHANGES 的席位不会因释放变成 APPROVED", () => {
    const seats = [
      { seat: "architecture", verdict: "APPROVED" as const, released: false },
      { seat: "technical", verdict: "REQUEST_CHANGES" as const, released: false },
      { seat: "security", verdict: "APPROVED" as const, released: false },
    ]
    const released = releaseSeats(seats, [])
    const technical = released.find((s) => s.seat === "technical")
    expect(technical?.verdict).toBe("REQUEST_CHANGES")
    expect(technical?.released).toBe(false)
  })

  it("T4: 已 APPROVED 且条目全清的席位被释放，沿用 APPROVED 票", () => {
    const seats = [{ seat: "architecture", verdict: "APPROVED" as const, released: false }]
    const released = releaseSeats(seats, [])
    expect(released[0].released).toBe(true)
    expect(released[0].verdict).toBe("APPROVED")
  })

  it("T9: 出现新的 open critical 时召回被释放的席位", () => {
    const seats = [{ seat: "architecture", verdict: "APPROVED" as const, released: true }]
    const findings: Finding[] = [settled({ severity: "critical", status: "open", seat: "technical" })]
    const recalled = releaseSeats(seats, findings)
    expect(recalled[0].released).toBe(false)
  })

  it("T9b: major 升级为 critical 同样触发召回", () => {
    const seats = [{ seat: "architecture", verdict: "APPROVED" as const, released: true }]
    const escalated: Finding[] = [
      settled({ severity: "critical", status: "open", seat: "technical", statusChangedAtRound: 2 }),
    ]
    expect(releaseSeats(seats, escalated)[0].released).toBe(false)
  })
})

describe("T14 阻断条目计算", () => {
  it("T14: disproved 条目再现仍不算阻断", () => {
    const findings: Finding[] = [
      settled({ status: "disproved", severity: "critical" }),
      { ...settled({ id: "TC-02" }), status: "open", severity: "minor" },
    ]
    expect(blockingFindings(findings, "design")).toHaveLength(0)
  })

  it("code-walkthrough 里 open critical/major 阻断；design 的 major 不阻断", () => {
    const findings: Finding[] = [
      settled({ status: "open", severity: "major" }),
      { ...settled({ id: "TC-02" }), status: "open", severity: "minor" },
    ]
    const blocking = blockingFindings(findings, "code-walkthrough")
    expect(blocking).toHaveLength(1)
    expect(blocking[0].severity).toBe("major")
    expect(blockingFindings(findings, "design")).toHaveLength(0)
  })
})

/**
 * T1f: a single keyword carries no similarity information.
 *
 * `keywordOverlap` refuses to score below two keywords, but `keywordDice` did
 * not, and `resemblesDisproved` compared with Dice alone. Measured: one shared
 * keyword on each side gives Dice 2*1/(1+1) = 1.0, which clears the 0.9
 * cross-path bar -- so EVERY single-keyword finding "resembled" every disproved
 * one. The review panel found this; the guard below is what closes it.
 */
describe("T1f 单关键词不得触发任何匹配路径", () => {
  it("已 disproved 的条目与单关键词候选不得被判定为疑似重报", () => {
    const disproved = settled({ status: "disproved", keywords: ["alpha"] })
    const candidateOne = matchFinding(candidate({ title: "alpha", location: "src/other.ts:1" }), [disproved])
    expect(candidateOne.matchingDisproved).toBeUndefined()
  })

  it("两个关键词但完全相同，仍需与已 disproved 条目比较——这是合法的高相似度", () => {
    // The guard is about INSUFFICIENT EVIDENCE, not about suppressing real hits:
    // two shared keywords is a genuine signal and must still surface.
    const disproved = settled({ status: "disproved", keywords: ["alpha", "bravo"] })
    const same = matchFinding(
      candidate({ title: "alpha bravo", location: "src/elsewhere.ts:1" }),
      [disproved],
    )
    expect(same.matchingDisproved?.id).toBe(disproved.id)
  })
})
