/**
 * @test REQ-904 a REQUEST_CHANGES carrying no critical issue must not block consensus
 * @intent Measured on a LimeSurvey sprint (issue #904): 15 expert reviews across three
 *         design revisions, every round 0/3 against a 90% threshold. The designs
 *         progressed from "add a column" to a fully executable contract -- function
 *         signatures, SQL, exception-handling pseudocode -- and every round still
 *         produced 8-15 NEW blocking items, each finer than the last.
 *
 *         Of 30 reviews, only 2-3 carried a genuinely critical issue; the rest were
 *         major/minor. They blocked all the same, because the tally counted only the
 *         verdict token:
 *
 *             const approvals = counted.filter((v) => v.verdict === "APPROVED").length
 *
 *         THE EXPERT ALREADY TOLD US THE SEVERITY. Each report carries
 *         `critical_issues` / `major_concerns` / `minor_concerns`, and
 *         `delphi-model-validation.cjs` validates all three -- then `parseVerdict`
 *         returns only `{ verdict, confidence }` and the lists are dropped at the
 *         boundary. The information was collected, checked, and thrown away.
 *
 *         THE RULE THIS ADDS. A REQUEST_CHANGES that names NO critical issue is a
 *         request for improvement, not a block. It counts as approval for the
 *         threshold while its concerns still reach the report -- "we would ship this
 *         with these notes" is exactly what major/minor means.
 *
 *         WHAT MUST NOT CHANGE: a critical issue still blocks, and a report with no
 *         recognisable verdict is still INVALID rather than a guess. The gate must
 *         get EASIER TO SATISFY, never easier to fool.
 *
 * @covers AC-904-01 REQUEST_CHANGES with no critical issue counts as approval
 * @covers AC-904-02 REQUEST_CHANGES with a critical issue still blocks
 * @covers AC-904-03 the concerns are still carried into the verdict record
 * @covers AC-904-04 anti-vacuity: an unparseable report stays INVALID, never approval
 * @covers AC-904-05 code-walkthrough keeps Major blocking; minor-only does not block
 */
import { describe, expect, it } from "vitest"

import { parseVerdict } from "./delphi.js"
import { parseFindings } from "./delphi-findings-parse.js"

/**
 * A report in the shape the seats actually emit.
 *
 * The prompt asks for `### Findings` as a markdown table of
 * `ID | Severity | Description | Location | Fix`, or a single NONE row. The fixture
 * must match THAT shape: an earlier version of this helper put the reason in the ID
 * column, so the test failed against a correct parser and would have "proved"
 * nothing either way.
 */
function report(
  verdict: string,
  sections: { critical?: string[]; major?: string[]; minor?: string[] } = {},
): string {
  const rows = [
    ...(sections.critical ?? []).map((d, i) => `| C${i + 1} | critical | ${d} | design.md | fix it |`),
    ...(sections.major ?? []).map((d, i) => `| M${i + 1} | major | ${d} | design.md | consider |`),
    ...(sections.minor ?? []).map((d, i) => `| N${i + 1} | minor | ${d} | design.md | optional |`),
  ]
  return [
    "### Findings",
    "| ID | Severity | Description | Location | Fix |",
    "|---|---|---|---|---|",
    ...(rows.length > 0 ? rows : ["| - | - | NONE | - | - |"]),
    "### VERDICT",
    verdict,
    "### CONFIDENCE",
    "7",
  ].join("\n")
}

describe("severity-aware consensus (#904)", () => {
  it("AC-904-01: REQUEST_CHANGES naming only major/minor concerns counts as approval", () => {
    const parsed = parseVerdict(report("REQUEST_CHANGES", {
      major: ["the fallback chain should be explicit"],
      minor: ["normalizeNames key order"],
    }))

    expect(parsed.verdict).toBe("REQUEST_CHANGES")
    // The blocking judgement is what the threshold reads.
    expect(parsed.blocksConsensus).toBe(false)
  })

  it("AC-904-02: REQUEST_CHANGES naming a critical issue still blocks", () => {
    const parsed = parseVerdict(report("REQUEST_CHANGES", {
      critical: ["the migration would corrupt other languages"],
      minor: ["naming"],
    }))

    expect(parsed.blocksConsensus).toBe(true)
  })

  it("AC-904-03: the concerns survive into the verdict record", () => {
    // Dropping them is what caused this issue: the information existed in the
    // report and was discarded at the parse boundary.
    const parsed = parseVerdict(report("REQUEST_CHANGES", {
      major: ["fallback chain"],
      minor: ["key order"],
    }))

    expect(parsed.majorConcerns).toContain("fallback chain")
    expect(parsed.minorConcerns).toContain("key order")
  })

  it("AC-904-03b: REQUEST_CHANGES with NO findings table still blocks", () => {
    // The narrow reading of #904 matters here. "Refused without saying why" is not
    // "only minor concerns": treating a bare refusal as approval would let silence
    // pass the gate, and the seat that says least would be the easiest to satisfy.
    const parsed = parseVerdict("### VERDICT\nREQUEST_CHANGES\n### CONFIDENCE\n7")

    expect(parsed.verdict).toBe("REQUEST_CHANGES")
    expect(parsed.blocksConsensus).toBe(true)
  })

  it("AC-904-04: a report with no verdict stays INVALID and never approves", () => {
    // Anti-vacuity: making non-critical dissent count requires a verdict to exist.
    const parsed = parseVerdict("This design looks fine to me overall.")

    expect(parsed.verdict).toBe("INVALID_NO_VERDICT")
    expect(parsed.blocksConsensus).not.toBe(false)
  })

  it("code-walkthrough: a major-only REQUEST_CHANGES still blocks consensus", () => {
    // Pre-push code review keeps the stricter code bar: 2026-12-23 decision.
    const parsed = parseVerdict(report("REQUEST_CHANGES", {
      major: ["the status branch can observe a stale pod"],
    }), "code-walkthrough")

    expect(parsed.verdict).toBe("REQUEST_CHANGES")
    expect(parsed.blocksConsensus).toBe(true)
  })

  it("code-walkthrough: a minor-only REQUEST_CHANGES counts as approval; critical blocks", () => {
    const minorOnly = parseVerdict(report("REQUEST_CHANGES", {
      minor: ["prefer a named constant"],
    }), "code-walkthrough")
    expect(minorOnly.blocksConsensus).toBe(false)

    const withCritical = parseVerdict(report("REQUEST_CHANGES", {
      critical: ["the token can be replayed"],
    }), "code-walkthrough")
    expect(withCritical.blocksConsensus).toBe(true)
  })

  it("uses the same header-aware columns and severity aliases as the ledger", () => {
    const sixColumns = [
      "### Findings",
      "| ID | Severity | State | Description | Location | Fix |",
      "|---|---|---|---|---|---|",
      "| F1 | fatal | OPEN | the token can be replayed | src/auth.ts | rotate it |",
      "### VERDICT",
      "REQUEST_CHANGES",
      "### CONFIDENCE",
      "8",
    ].join("\n")
    const parsed = parseVerdict(sixColumns)
    expect(parsed.blocksConsensus).toBe(true)
    expect(parsed.criticalConcerns).toContain("the token can be replayed")
    expect(parseFindings(sixColumns, "security")[0].severity).toBe("critical")

    const nitReport = report("REQUEST_CHANGES", { minor: ["prefer a named constant"] })
      .replace("| minor |", "| nit |")
    expect(parseVerdict(nitReport).blocksConsensus).toBe(false)
    expect(parseVerdict(nitReport).minorConcerns).toContain("prefer a named constant")
    expect(parseFindings(nitReport, "technical")[0].severity).toBe("minor")
  })
})
