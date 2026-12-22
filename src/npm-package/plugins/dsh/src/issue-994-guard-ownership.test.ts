/**
 * @test REQ-994
 * @intent #994: a sprint owned by session A must not jail an unrelated session B
 *         that merely shares the same directory. The guard records the owning
 *         session id at sprint-init and only denies calls from that session.
 *         Backward compatible: a sprint with no owner field still guards every
 *         session (the safe side).
 * @covers AC-994-01, AC-994-02, AC-994-03, AC-994-04
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { delphiGuardDecision, claimSprintOwner, mayModifyFiles } from "./hooks.js"

let ROOT: string

function stateDir(): string {
  return join(ROOT, ".sprint-state")
}

function writeState(extra: Record<string, unknown> = {}): void {
  try {
    mkdirSync(stateDir(), { recursive: true })
    writeFileSync(join(stateDir(), "sprint-state.json"), JSON.stringify({ id: "sprint-x", phase: 4, status: "in_progress", ...extra }))
  } catch (err) {
    throw new Error(`cannot write sprint state in ${stateDir()}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), "issue-994-"))
})

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe("#994 sprint guard session ownership", () => {
  it("AC-994-01: the owning session is still denied without a verdict", () => {
    writeState({ guard_owner_session_id: "session-A" })
    const decision = delphiGuardDecision(ROOT, "write", undefined, "session-A")
    expect(decision?.kind).toBe("deny")
  })

  it("AC-994-02: a different session sharing the directory is allowed", () => {
    writeState({ guard_owner_session_id: "session-A" })
    expect(delphiGuardDecision(ROOT, "write", undefined, "session-B")).toBeUndefined()
  })

  it("AC-994-03: no owner field keeps the backward-compatible guard", () => {
    writeState() // no guard_owner_session_id
    expect(delphiGuardDecision(ROOT, "write", undefined, "session-B")?.kind).toBe("deny")
  })

  it("AC-994-04: claimSprintOwner merges the owner id without losing CLI fields", () => {
    writeState({ phase: 2 })
    expect(claimSprintOwner(ROOT, "session-A")).toBe(true)
    const parsed = JSON.parse(readFileSync(join(stateDir(), "sprint-state.json"), "utf8"))
    expect(parsed.guard_owner_session_id).toBe("session-A")
    expect(parsed.phase).toBe(2)
    expect(parsed.id).toBe("sprint-x")
  })

  it("AC-994-04: claimSprintOwner is a no-op when no state file exists", () => {
    expect(claimSprintOwner(ROOT, "session-A")).toBe(false)
    expect(mayModifyFiles("write")).toBe(true)
  })
})
