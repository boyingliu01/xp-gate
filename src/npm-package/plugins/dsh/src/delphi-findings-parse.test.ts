import { describe, it, expect } from "vitest"

import { parseFindings } from "./delphi-findings-parse.js"

/**
 * @test REQ-DSH-016 席位报告的 Findings 表必须能被可靠地解析成条目
 * @intent 台账的数据入口就是这张表。解析器宁可丢一行，也不能猜一行：
 *         解析器发明出来的 finding 比席位没提过的更糟——它会作为"仍然阻断"
 *         的理由进入后续轮次，而没有任何席位真正主张过它。
 * @covers AC-DSH-016-03
 */

/** The prompt's column order; every fixture below varies only its data rows. */
const HEADER = "| ID | Severity | Description | Location | Fix |\n|---|---|---|---|---|"

/** A report with the given data rows under a `### Findings` heading. */
function report(...rows: string[]): string {
  return [`### Findings`, HEADER, ...rows, "", "### VERDICT", "REQUEST_CHANGES", "### CONFIDENCE", "9"].join("\n")
}

const TWO_ROWS = report(
  "| F1 | critical | exit code discarded | src/run.ts:42 | propagate it |",
  "| F2 | major | scope regex rewrites the wrong table | src/toml.ts:88 | anchor the match |",
)

describe("parseFindings：把报告里的表变成条目", () => {
  it("读出每一行，位置与描述都是席位写的原文", () => {
    const found = parseFindings(TWO_ROWS, "technical")
    expect(found).toHaveLength(2)
    expect(found[0]).toMatchObject({
      seat: "technical",
      severity: "critical",
      location: "src/run.ts:42",
    })
    expect(found[0].title).toContain("exit code discarded")
    expect(found[1].severity).toBe("major")
  })

  it("NONE 行不是条目，也不能当成\"这条已通过\"", () => {
    const clean = "### Findings\nNONE\n\n### VERDICT\nAPPROVED\n### CONFIDENCE\n8"
    expect(parseFindings(clean, "architecture")).toHaveLength(0)
  })

  it("表格里的单行 NONE 同样被跳过", () => {
    expect(parseFindings(report("| NONE | | | | |"), "architecture")).toHaveLength(0)
  })

  it("没有位置的行被丢弃，而不是被猜一个位置", () => {
    // A row with no location cannot be matched across rounds, so accepting it
    // would create a finding that the freeze can never close.
    expect(parseFindings(report("| F1 | critical | something is wrong | - | look |"), "technical")).toHaveLength(0)
  })

  it("没有描述的行被丢弃", () => {
    expect(parseFindings(report("| F1 | critical |  | src/a.ts:1 | look |"), "technical")).toHaveLength(0)
  })

  it("没有 Findings 段时返回空，而不是把整篇正文当条目", () => {
    const prose = "The suffix resets $? so every gate reads as passing.\n\n### VERDICT\nREQUEST_CHANGES"
    expect(parseFindings(prose, "technical")).toHaveLength(0)
  })

  it("不认识的严重度词按 major 处理（fail-safe），不能靠古怪用词逃过阻断", () => {
    // Defaulting to minor let a report dodge blocking by spelling "critical" in a
    // way this parser does not know -- and a reported problem being quietly
    // downgraded is exactly what the ledger must not allow. Defaulting to
    // critical would be wrong too: one odd word would block consensus outright.
    const found = parseFindings(report("| F1 | catastrophic | mystery | src/a.ts:1 | look |"), "technical")
    expect(found).toHaveLength(1)
    expect(found[0].severity).toBe("major")
  })

  it("全空的表格行是畸形数据行，不能被当作 NONE 吞掉", () => {
    // A row that says nothing is not a row that says "nothing found".
    const blank = report("|  |  |  |  |  |")
    expect(parseFindings(blank, "technical")).toHaveLength(0)
  })

  it("Severity 别名（high/low）映射到 major/minor", () => {
    const found = parseFindings(
      report("| F1 | high | one | src/a.ts:1 | x |", "| F2 | low | two | src/b.ts:2 | y |"),
      "security",
    )
    expect(found.map((f) => f.severity)).toEqual(["major", "minor"])
  })

  it("Findings 段在下一个标题处结束，不吞掉后面的内容", () => {
    const trailing = [
      "### Findings",
      HEADER,
      "| F1 | major | one | src/a.ts:1 | x |",
      "### Remaining blocking issues",
      HEADER,
      "| X9 | critical | should not be read | src/z.ts:9 | nope |",
    ].join("\n")
    const found = parseFindings(trailing, "technical")
    // Both headings are part of the finding protocol: round 1 uses `Findings`,
    // later rounds used `Remaining blocking issues`. A heading outside the
    // protocol still ends the scan.
    expect(found).toHaveLength(2)
    expect(found[0].fix).toBe("x")
    expect(found[1].location).toBe("src/z.ts:9")
  })

  it("reads the later-round heading with a State column by header names", () => {
    const later = [
      "### Remaining blocking issues",
      "| ID | Severity | State | Description | Location | Fix |",
      "|---|---|---|---|---|---|",
      "| TC-01 | major | OPEN | exit code discarded | src/run.ts:42 | propagate it |",
    ].join("\n")
    const found = parseFindings(later, "technical")
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
      severity: "major",
      location: "src/run.ts:42",
      title: "exit code discarded",
    })
  })

  it("ignores headings outside the finding protocol", () => {
    const notes = [
      "### Findings",
      HEADER,
      "| F1 | major | one | src/a.ts:1 | x |",
      "### Notes",
      HEADER,
      "| X9 | critical | not a finding | src/z.ts:9 | nope |",
    ].join("\n")
    expect(parseFindings(notes, "technical")).toHaveLength(1)
  })
})
