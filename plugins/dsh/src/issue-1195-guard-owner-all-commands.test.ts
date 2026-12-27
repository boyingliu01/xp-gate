/**
 * @test REQ-1195
 * @intent A sprint whose `.sprint-state/sprint-state.json` is (re)created by a
 *         sprint subcommand OTHER than `sprint-init` — e.g. `phase-transition`
 *         run from the main workspace cwd — must still carry
 *         `guard_owner_session_id`, otherwise the guard locks every session.
 * @covers AC-1195-01, AC-1195-02
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { claimSprintOwner } from "./hooks.js"

let ROOT: string

function stateDir(): string {
  return join(ROOT, ".sprint-state")
}

function writeState(extra: Record<string, unknown> = {}): void {
  mkdirSync(stateDir(), { recursive: true })
  writeFileSync(join(stateDir(), "sprint-state.json"), JSON.stringify({ id: "sprint-x", phase: 4, status: "in_progress", ...extra }))
}

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), "issue-1195-"))
})

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe("#1195 owner claim covers non-init sprint state", () => {
  it("claimSprintOwner attaches the owner to state recreated by phase-transition", () => {
    writeState({ phase: 4, outputs: { design: "docs/x.md" } })
    expect(claimSprintOwner(ROOT, "session-A")).toBe(true)
    const parsed = JSON.parse(readFileSync(join(stateDir(), "sprint-state.json"), "utf8"))
    expect(parsed.guard_owner_session_id).toBe("session-A")
    expect(parsed.outputs.design).toBe("docs/x.md")
    expect(parsed.phase).toBe(4)
  })

  it("re-claiming the same state keeps the latest session id", () => {
    writeState()
    claimSprintOwner(ROOT, "session-A")
    claimSprintOwner(ROOT, "session-B")
    const parsed = JSON.parse(readFileSync(join(stateDir(), "sprint-state.json"), "utf8"))
    expect(parsed.guard_owner_session_id).toBe("session-B")
  })
})
