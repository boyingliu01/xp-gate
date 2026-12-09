/**
 * @test REQ-915 The exemption registry is validated, and normalisation cannot
 *       produce another tool's identity
 * @intent Sprint sprint-2026-12-08-01, design
 *         `docs/plans/2026-12-08-dsh-guard-hardening-design.md` (revision 4).
 *
 *         Revision 1 of that design proposed dropping namespace prefixes before
 *         the lookup. All three Delphi seats rejected it for the same reason:
 *         dropping a prefix is not injective, so `xp-gate/skill` would inherit
 *         the exemption meant for `skill` and any MCP server registering that
 *         name would bypass the guard.
 *
 *         The invariants these tests pin (R0, I1-I4 in the design):
 *
 *           R0  every registry entry is canonical, slash-free and unique —
 *               ENFORCED at load, not assumed;
 *           I1  `x` is exempt iff `canonical(x)` is a registry entry;
 *           I2  two names collide under `canonical` only if they differ by
 *               ASCII case or leading/trailing space/tab;
 *           I3  every `/`-containing name is gated, whatever its prefix —
 *               a consequence of R0, not a list of cases;
 *           I4  a non-string is never exempt.
 *
 *         AC-915-07 is the one that matters if a future "simplification"
 *         reintroduces prefix-dropping: it samples the adversarial forms, and
 *         I3 covers the rest by construction.
 * @covers AC-915-06, AC-915-07, AC-915-08, AC-915-08b, AC-915-09
 */
import { describe, it, expect } from "vitest"

import { mayModifyFiles, ungatedToolNames } from "./hooks.js"

/** Names that must stay gated: borrowed prefixes and capitalisations. */
const ADVERSARIAL_GATED = [
  "Bash",
  "bash",
  "xp-gate/bash",
  "read/bash",
  "skill/bash",
  "a/b/c/skill",
  "xp-gate/skill",
  "read/exec",
]

describe("#915 canonical registry", () => {
  it("AC-915-06: case and surrounding whitespace do not change the verdict", () => {
    // `Skill` and `SKILL` were GATED before this change -- the deadlock #915
    // reports, reachable through a capital letter.
    expect(mayModifyFiles("Skill")).toBe(false)
    expect(mayModifyFiles("SKILL")).toBe(false)
    expect(mayModifyFiles(" DelPhi-Review ")).toBe(false)
    expect(mayModifyFiles("\tSprint\t")).toBe(false)
  })

  it("AC-915-07: a prefix or a capital cannot borrow an exemption", () => {
    for (const name of ADVERSARIAL_GATED) {
      expect(mayModifyFiles(name), `${name} must stay gated`).toBe(true)
    }
  })

  it("AC-915-08: an unrecognised tool is still treated as writable", () => {
    expect(mayModifyFiles("some_new_tool")).toBe(true)
    expect(mayModifyFiles("")).toBe(true)
  })

  it("AC-915-08b: a non-string is never exempt", () => {
    // `String(name)` was revision 1's coercion bug: it turns ["bash"] into "bash".
    for (const weird of [["bash"], null, undefined, {}, 42, true]) {
      expect(mayModifyFiles(weird as unknown), `${String(weird)} must stay gated`).toBe(true)
    }
  })

  it("AC-915-09: the registry is canonical, slash-free, unique and sorted", () => {
    const names = ungatedToolNames()
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      expect(name).toBe(name.trim().toLowerCase())
      expect(name).not.toContain("/")
    }
    expect(new Set(names).size).toBe(names.length)
    expect([...names]).toEqual([...names].sort())
  })

  it("AC-915-09c: mutating the returned list cannot widen the guard", () => {
    // AR-01 from the code walkthrough: a frozen array still hands out the same
    // reference, and a caller that casts it can push into the list the guard
    // reads. A copy makes that impossible.
    const names = ungatedToolNames() as string[]
    try {
      names.push("bash")
    } catch {
      // A frozen array would throw; either way the guard must be unaffected.
    }
    expect(mayModifyFiles("bash")).toBe(true)
    expect(ungatedToolNames()).not.toContain("bash")
  })

  it("AC-915-09b: the exported list is the one the comparison uses", () => {
    // Anti-drift: a second list is what lets the two disagree.
    for (const name of ungatedToolNames()) {
      expect(mayModifyFiles(name), `${name} is listed but gated`).toBe(false)
    }
  })
})
