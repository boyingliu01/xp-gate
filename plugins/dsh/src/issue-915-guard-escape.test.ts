/**
 * @test REQ-915 A sprint guard must not be able to jail the session it guards
 * @intent `delphiGuardDecision()` denies every write-class tool while
 *         `.sprint-state/` exists without an APPROVED verdict. `hooks.ts:38-46`
 *         records that this exact deadlock was "observed in practice" and had to
 *         be unblocked by hand -- and the fix was two exceptions
 *         (`delphi-review`, `sprint`) plus a rule that an unrecognised tool is
 *         treated as writable.
 *
 *         #915 reports it again, from a different direction, and three of its
 *         five parts are still live on this tree (the `delphi-review` half no
 *         longer reproduces: it is in `UNGATED_TOOLS` and the existing
 *         deadlock suite passes):
 *
 *           1. `skill` and MCP tools are NOT exempt, so loading a skill is
 *              denied -- and the rule that closes the `bash` hole is exactly
 *              what denies them;
 *           2. there is NO staleness handling. A sprint paused on `wait_uat` a
 *              year ago locks the project forever. The guard exists to stop
 *              SKIPPING the review, not to seal a directory permanently;
 *           3. the denial message tells the reader to run `delphi-review`,
 *              which is not always the escape, and never names the one action
 *              that always works.
 *
 *         A guard that cannot be escaped is not a guard; it is an outage. These
 *         tests pin the escape hatches, not the enforcement.
 * @covers AC-915-01, AC-915-02, AC-915-03, AC-915-04, AC-915-05
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { delphiGuardDecision, mayModifyFiles, sprintStaleness } from "./hooks.js"

let ROOT: string

/** Create a project that looks like a sprint with no recorded verdict. */
function sprintWithoutVerdict(options: { phase?: number; status?: string; pauseReason?: string; ageDays?: number } = {}): void {
  const dir = join(ROOT, ".sprint-state")
  try {
    mkdirSync(dir, { recursive: true })
    writeState(dir, options)
  } catch (err) {
    throw new Error(`fixture could not build .sprint-state: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Write the sprint state file and backdate it when the case asks for an age. */
function writeState(dir: string, options: { phase?: number; status?: string; pauseReason?: string; ageDays?: number }): void {
  const state = {
    id: "sprint-2026-05-13-01",
    phase: options.phase ?? 4,
    status: options.status ?? "paused",
    ...(options.pauseReason === undefined ? {} : { pause_reason: options.pauseReason }),
  }
  const file = join(dir, "sprint-state.json")
  try {
    writeFileSync(file, JSON.stringify(state))
    if (options.ageDays !== undefined) {
      const when = (Date.now() - options.ageDays * 24 * 60 * 60 * 1000) / 1000
      utimesSync(file, when, when)
    }
  } catch (err) {
    throw new Error(`fixture could not write sprint-state.json: ${err instanceof Error ? err.message : String(err)}`)
  }
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), "issue-915-"))
})

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe("#915 the guard must not jail the session", () => {
  it("AC-915-01: a skill load is not a code change and is never gated", () => {
    // The escape hatch that mattered on this machine: the ONLY way out without
    // bash was to load a skill, and that was denied too.
    sprintWithoutVerdict()
    expect(mayModifyFiles("skill")).toBe(false)
    expect(delphiGuardDecision(ROOT, "skill")).toBeUndefined()
  })

  it("AC-915-02: MCP tools cannot write to the workspace and are not gated", () => {
    sprintWithoutVerdict()
    // `mcp_connector_status` is the one the issue reports being denied.
    expect(delphiGuardDecision(ROOT, "mcp_connector_status")).toBeUndefined()
  })

  it("AC-915-03: an abandoned sprint stops jailing the project", () => {
    // The guard exists to stop SKIPPING the review, not to seal a directory for
    // ever. #865 made the pre-commit side treat a zombie sprint as SKIP; the
    // session side never learned the same lesson.
    sprintWithoutVerdict({ status: "paused", pauseReason: "wait_uat", ageDays: 400 })
    expect(delphiGuardDecision(ROOT, "write")).toBeUndefined()
  })

  it("AC-915-04: a FRESH sprint without a verdict is still denied", () => {
    // The reverse judgement, and the one that must not regress: this guard is
    // what stops someone editing code while skipping the design review.
    sprintWithoutVerdict({ ageDays: 0 })
    const decision = delphiGuardDecision(ROOT, "write")
    expect(decision?.kind).toBe("deny")
  })

  it("AC-915-05: the denial names an escape that actually works", () => {
    sprintWithoutVerdict({ ageDays: 0 })
    const reason = delphiGuardDecision(ROOT, "write")?.reason ?? ""

    // "Run delphi-review" alone is the message that made the first deadlock
    // unescapable in the hands of a reader who could not run anything.
    expect(reason).toMatch(/\.sprint-state/)
    expect(reason.toLowerCase()).toMatch(/delete|remove/)
  })

  it("AC-915-05b: a stale sprint is announced rather than silently allowed", () => {
    // #915 asks for advisory, not silence: a reader must know the guard stood
    // down, or a real sprint looks protected when it is not.
    sprintWithoutVerdict({ status: "paused", pauseReason: "wait_uat", ageDays: 400 })
    expect(delphiGuardDecision(ROOT, "write")).toBeUndefined()
    // The notice is part of the contract, so it is reachable without a denial.
    expect(staleSprintNotice(ROOT)).toMatch(/stale/i)
  })
})

/**
 * The notice a stale sprint should produce.
 *
 * Imported directly rather than through `require`: this test file is ESM, and a
 * dynamic require of a TS module resolves to nothing -- which is how the first
 * draft "passed" by returning "" from a helper that never found the function.
 */
function staleSprintNotice(root: string): string {
  return sprintStaleness(root)
}
