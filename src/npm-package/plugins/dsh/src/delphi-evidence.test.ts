import { describe, it, expect } from "vitest"

import { validateEvidence } from "./delphi-evidence.js"

/**
 * @test REQ-DSH-016 证伪证据必须由系统实测支撑，不接受"我测过了"
 * @intent 这是整套机制里唯一能被用来给自己放行的地方：编排者既提出条目、
 *         又想让它消失。所以三种证据都读**系统观察到的值**（退出码、实际文本、
 *         符号是否找到），而不是调用者写下的结论。
 *
 *         共同规则只有一条：**"没测"不等于"证伪"**。超时、没跑、读不到，
 *         一律判为证伪不成立——与仓库里每个门禁对"未检查"的态度一致。
 * @covers AC-DSH-016-03
 */

/** A refusal, asserted with its reason so a silent pass cannot hide here. */
function expectRefused(evidence: unknown, reasonPart: RegExp): void {
  const verdict = validateEvidence(evidence)
  expect(verdict.ok).toBe(false)
  expect(verdict.reason).toMatch(reasonPart)
}

describe("validateEvidence：自由文本与未知形态一律拒绝", () => {
  it("自由文本不是证据", () => {
    expectRefused("我测过了，不成立", /structured object/)
  })

  it("null 不是证据", () => {
    expectRefused(null, /structured object/)
  })

  it("未知 kind 被拒绝，而不是被当成通过", () => {
    expectRefused({ kind: "vibes" }, /unknown evidence kind/)
  })
})

describe("command 证据：只有真的跑了且退出码相符才算", () => {
  it("退出码不符时证伪不成立", () => {
    expectRefused({ kind: "command", command: "exit 1", expectExit: 0, actualExit: 1 }, /did not match/)
  })

  it("超时是「未执行」，不是「证伪成立」", () => {
    expectRefused({ kind: "command", command: "sleep 60", expectExit: 0, timedOut: true }, /timed out/)
  })

  it("系统没有记录退出码时证伪不成立", () => {
    expectRefused({ kind: "command", command: "x", expectExit: 0 }, /no exit code/)
  })

  it("空命令被拒绝", () => {
    expectRefused({ kind: "command", command: "  ", expectExit: 0, actualExit: 0 }, /non-empty/)
  })

  it("退出码相符时证伪成立", () => {
    const verdict = validateEvidence({ kind: "command", command: "true", expectExit: 0, actualExit: 0 })
    expect(verdict.ok).toBe(true)
  })
})

describe("file 证据：只有系统读到的文本里真有那个模式才算", () => {
  const base = { kind: "file", path: "src/x.ts", lineRange: [1, 10], expectPattern: "needle" }

  it("模式不匹配时证伪不成立", () => {
    expectRefused({ ...base, actualText: "haystack without it" }, /does not contain/)
  })

  it("系统没读到文本时证伪不成立", () => {
    expectRefused(base, /read no text/)
  })

  it("非法正则被拒绝，而不是静默不匹配", () => {
    expectRefused({ ...base, expectPattern: "([", actualText: "x" }, /valid non-empty regular expression/)
  })

  it("模式匹配时证伪成立", () => {
    const verdict = validateEvidence({ ...base, actualText: "a needle in it" })
    expect(verdict.ok).toBe(true)
  })
})

describe("commit 证据：只有系统在该 commit 里找到符号才算", () => {
  const base = { kind: "commit", commit: "abc123", path: "src/x.ts", symbol: "findBody" }

  it("符号没找到时证伪不成立", () => {
    expectRefused({ ...base, symbolFound: false }, /not found/)
  })

  it("系统没有给出查找结果时证伪不成立", () => {
    expectRefused(base, /not found/)
  })

  it("空符号被拒绝", () => {
    expectRefused({ ...base, symbol: "", symbolFound: true }, /non-empty/)
  })

  it("符号存在时证伪成立", () => {
    const verdict = validateEvidence({ ...base, symbolFound: true })
    expect(verdict.ok).toBe(true)
  })
})
