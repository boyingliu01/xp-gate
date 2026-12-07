/**
 * @test REQ-902 the evidence WRITER must produce `reviewed_paths`
 * @intent Gate MW's `validateCoverage` requires `reviewed_paths` as a superset of
 *         the paths a push changes, and before this the writer never produced it
 *         (`plugins/dsh/src/evidence.ts` had no such field at all). Every
 *         functional-branch push was therefore blocked by a field nobody could
 *         generate -- and the gate's own tests hid it, because they hand-built
 *         evidence JSON containing the field instead of calling the writer.
 *
 *         Two properties are load-bearing, and they pull in opposite directions:
 *
 *           1. the field must be EMITTED when the caller says what was read, or
 *              the gate stays unsatisfiable;
 *           2. it must NOT be filled with "every changed path", which would make
 *              the superset check vacuously true -- the fail-open shape
 *              `validateCoverage` exists to prevent.
 *
 *         So an absent list produces an absent field (and the push fails with a
 *         message that now points at a real remedy), never an invented one.
 *
 * @covers AC-902-01 a supplied list is emitted, normalised and de-duplicated
 * @covers AC-902-02 an absent list omits the field rather than inventing coverage
 * @covers AC-902-03 absolute and escaping paths are refused
 */
import { describe, expect, it } from "vitest"
import { buildEvidence } from "./evidence.js"

const seats = [
  { role: "architecture", model: "m1", resolved: "r1" },
  { role: "technical", model: "m2", resolved: "r2" },
  { role: "feasibility", model: "m3", resolved: "r3" },
]

const base = {
  head: "a".repeat(40),
  branch: "feature/x",
  seats,
  verdict: "APPROVED" as const,
  now: new Date("2026-12-04T00:00:00Z"),
}

describe("evidence writer: reviewed_paths (#902)", () => {
  it("AC-902-01: emits a normalised, de-duplicated list", () => {
    const evidence = buildEvidence({ ...base, reviewedPaths: ["./src/a.ts", "src/a.ts", "src/b.ts"] })
    expect(evidence.reviewed_paths).toEqual(["src/a.ts", "src/b.ts"])
  })

  it("AC-902-02: omits the field when nothing was supplied, instead of inventing coverage", () => {
    const evidence = buildEvidence(base)
    expect(evidence.reviewed_paths).toBeUndefined()
    // An empty ARRAY would also be wrong: it reads as "this review read no files".
    expect(Object.keys(evidence)).not.toContain("reviewed_paths")
  })

  it("AC-902-02b: an empty list is treated as absent", () => {
    expect(buildEvidence({ ...base, reviewedPaths: [] }).reviewed_paths).toBeUndefined()
  })

  it("AC-902-03: refuses absolute paths and paths escaping the repository", () => {
    expect(() => buildEvidence({ ...base, reviewedPaths: ["/etc/passwd"] })).toThrow(/repository-relative/)
    expect(() => buildEvidence({ ...base, reviewedPaths: ["../outside.ts"] })).toThrow(/repository-relative/)
  })
})

describe("evidence writer: findings ledger (#878 T7b)", () => {
  it("AC-878-06: a unanimous review carries an (empty) ledger", () => {
    // The gate rejects `consensus_ratio: 1.0` without a ledger. The writer used to
    // omit the field whenever the array was empty, which produced documents its own
    // validator refuses -- the two would have disagreed on every clean review.
    const evidence = buildEvidence(base)
    expect(evidence.consensus_ratio).toBe(1)
    expect(Array.isArray(evidence.findings)).toBe(true)
  })

  it("AC-878-07: a sub-perfect review omits an empty ledger rather than claiming one", () => {
    // Below 1.0, `[]` would claim "nothing was open" while the ratio says otherwise.
    const evidence = buildEvidence({ ...base, consensusRatio: 0.9 })
    expect(evidence.findings).toBeUndefined()
  })

  it("AC-878-08: supplied findings are written as given, above or below 1.0", () => {
    const findings = [
      { id: "F1", seat: "technical", severity: "minor", status: "REJECTED", location: "x.ts", title: "nit" },
    ]
    expect(buildEvidence({ ...base, findings }).findings).toEqual(findings)
    expect(buildEvidence({ ...base, consensusRatio: 0.9, findings }).findings).toEqual(findings)
  })
})
