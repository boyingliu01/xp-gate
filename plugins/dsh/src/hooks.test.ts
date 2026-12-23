/**
 * @test REQ-DSH-015 sprint-phase writes are gated the way the IDE plugin gates them
 * @intent Verify the pre-execute guard allows non-sprint projects, denies a sprint
 *         that has no APPROVED review, and never throws into the tool path.
 * @covers AC-DSH-015-01 AC-DSH-015-02
 *
 * Mirrors plugins/claude-code/bin/delphi-review-guard.sh, whose degrade rules are
 * already proven: an absent .sprint-state means "not a sprint project", so gating it
 * would punish every ordinary repository that installed the plugin.
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { delphiGuardDecision, recordSprintVerdict } from "./hooks.js"

let dir: string

/** Build a scratch project, optionally with sprint state and a verdict. */
function project(state: "none" | "no-verdict" | "approved" | "rejected"): string {
  const root = mkdtempSync(join(dir, "proj-"))
  if (state === "none") return root
  try {
    mkdirSync(join(root, ".sprint-state"), { recursive: true })
    if (state !== "no-verdict") {
      const verdict = state === "approved" ? "APPROVED" : "REQUEST_CHANGES"
      writeFileSync(
        join(root, ".sprint-state", "delphi-reviewed.json"),
        JSON.stringify({ verdict, timestamp: "2026-10-27T10:00:00.000Z" }),
        "utf8",
      )
    }
  } catch (error) {
    throw new Error(`cannot build scratch project: ${(error as Error).message}`)
  }
  return root
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xp-gate-hooks-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("delphiGuardDecision", () => {
  it("allows a project with no sprint state at all", () => {
    // The plugin is installed repo-wide; gating a non-sprint repo would break it.
    expect(delphiGuardDecision(project("none"), "edit")).toBeUndefined()
  })

  it("denies a sprint whose review has not been recorded", () => {
    expect(delphiGuardDecision(project("no-verdict"), "write")).toBeDefined()
  })

  it("denies a sprint whose review was rejected", () => {
    const decision = delphiGuardDecision(project("rejected"), "edit")
    expect(decision).toBeDefined()
    // The reason has to name the current verdict, or the model cannot act on it.
    expect(decision?.reason).toContain("REQUEST_CHANGES")
  })

  it("allows a sprint once the review is APPROVED", () => {
    expect(delphiGuardDecision(project("approved"), "edit")).toBeUndefined()
  })

  it("ignores read-only tools", () => {
    // Reading is never what the guard protects against.
    expect(delphiGuardDecision(project("rejected"), "read")).toBeUndefined()
    expect(delphiGuardDecision(project("rejected"), "gate-check")).toBeUndefined()
  })

  it("treats a corrupt verdict file as unreviewed rather than crashing", () => {
    const root = project("none")
    try {
      mkdirSync(join(root, ".sprint-state"), { recursive: true })
      writeFileSync(join(root, ".sprint-state", "delphi-reviewed.json"), "{not json", "utf8")
    } catch (error) {
      throw new Error(`cannot corrupt verdict: ${(error as Error).message}`)
    }
    // A parse failure must not surface as a thrown error inside the tool pipeline.
    expect(() => delphiGuardDecision(root, "edit")).not.toThrow()
    expect(delphiGuardDecision(root, "edit")).toBeDefined()
  })
})

/**
 * @test REQ-DSH-015 sprint-phase writes are gated the way the IDE plugin gates them
 * @intent 验证守卫用「只读工具白名单」判定，而不是「已知写工具黑名单」：
 *         黑名单漏掉了 bash，而 shell 一条命令就能改文件，等于这道 HARD-GATE 可绕过。
 * @covers AC-DSH-015-01
 *
 * The listed names are the tools a DSH session actually exposes; `bash` is the
 * one that made the old blacklist bypassable, and the unlisted future tool is
 * the case a blacklist loses by construction.
 */
describe("delphiGuardDecision tool classification", () => {
  /** Read-only: none of these can modify a file, so none may be gated. */
  const READ_ONLY = ["read", "grep", "glob", "read_image", "list_agents"]

  /** Anything that can reach a shell or a file write, plus an unknown future tool. */
  const CAN_WRITE = ["write", "edit", "bash", "pwsh", "str_replace_editor", "some_future_tool"]

  it("never gates the read-only tools", () => {
    const root = project("rejected")
    for (const tool of READ_ONLY) {
      expect(delphiGuardDecision(root, tool), `${tool} must not be gated`).toBeUndefined()
    }
  })

  it("gates every tool that can modify code, including bash", () => {
    const root = project("rejected")
    for (const tool of CAN_WRITE) {
      expect(delphiGuardDecision(root, tool), `${tool} must be gated`).toBeDefined()
    }
  })

  it("still allows everything once the review is APPROVED", () => {
    const root = project("approved")
    for (const tool of CAN_WRITE) {
      expect(delphiGuardDecision(root, tool), `${tool} must pass`).toBeUndefined()
    }
  })

  it("still allows an ordinary repository that has no sprint state", () => {
    const root = project("none")
    // Unknown tools stay ungated outside a sprint: the guard protects the sprint
    // phase, not every repository that installed the plugin.
    for (const tool of [...CAN_WRITE, "some_future_tool"]) {
      expect(delphiGuardDecision(root, tool), `${tool} must pass`).toBeUndefined()
    }
  })
})

/**
 * @test REQ-DSH-015 sprint-phase writes are gated the way the IDE plugin gates them
 * @intent 复现并锁定「门禁自锁」：有 .sprint-state 但没有 verdict 时，
 *         唯一能产生 verdict 的工具 delphi-review 自己也被门禁拦住，
 *         导致仓库永久无法解封。sprint 工具同理。
 * @covers AC-DSH-015-01 AC-DSH-015-03
 *
 * This is the regression that matters most in this file. The allowlist was
 * originally "tools that provably cannot modify a file", which excluded the two
 * tools that END the block — so a sprint with state but no recorded verdict
 * deadlocked, and the only escape was editing `.sprint-state` outside the
 * session. Reproduced against a real install before the fix.
 */
describe("delphiGuardDecision deadlock", () => {
  /** The tools that can clear the block, and therefore must never be blocked. */
  const UNBLOCKERS = ["delphi-review", "sprint"]

  it("never gates the tools that clear the block", () => {
    // "no-verdict" is the deadlocked state: state exists, verdict does not.
    const root = project("no-verdict")
    for (const tool of UNBLOCKERS) {
      expect(delphiGuardDecision(root, tool), `${tool} must not be gated`).toBeUndefined()
    }
  })

  it("still gates code writes in the same state", () => {
    // Exempting the exit must not open the gate itself.
    const root = project("no-verdict")
    for (const tool of ["write", "edit", "bash"]) {
      expect(delphiGuardDecision(root, tool), `${tool} must stay gated`).toBeDefined()
    }
  })

  it("remains usable after a rejected review", () => {
    // A rejection must leave the path to a re-review open.
    const root = project("rejected")
    for (const tool of UNBLOCKERS) {
      expect(delphiGuardDecision(root, tool), `${tool} must not be gated`).toBeUndefined()
    }
  })
})

/**
 * @test REQ-DSH-015 worktrees do not gate each other
 * @intent 复现并锁定「worktree 互锁」：判定只读会话 cwd 下的 .sprint-state，
 *         不看目标文件属于哪个 worktree，导致 A worktree 的未通过评审
 *         拦住 B worktree 的写入（反之亦然）。
 * @covers AC-DSH-015-06
 *
 * `.sprint-state/` is gitignored, so every worktree carries its OWN copy and every
 * sprint runs its review inside its own worktree. Measured against a real session
 * before the fix: with the session cwd in a REQUEST_CHANGES worktree, an edit aimed
 * at a *different* worktree that had already reached APPROVED was still denied --
 * the two sprints jailed each other. Only one could be unblocked at a time, and
 * running a second review made it worse rather than better.
 */
describe("delphiGuardDecision across worktrees", () => {
  /** Build a checkout-shaped directory with a given verdict. */
  function checkout(verdict: "APPROVED" | "REQUEST_CHANGES" | "none"): string {
    const root = mkdtempSync(join(dir, "wt-"))
    if (verdict === "none") return root
    try {
      mkdirSync(join(root, ".sprint-state"), { recursive: true })
      writeFileSync(
        join(root, ".sprint-state", "delphi-reviewed.json"),
        JSON.stringify({ verdict, timestamp: "2026-10-27T10:00:00.000Z" }),
        "utf8",
      )
    } catch (error) {
      throw new Error(`cannot build scratch worktree: ${(error as Error).message}`)
    }
    return root
  }

  it("judges the worktree the file belongs to, not the one the session opened in", () => {
    // The failing worktree opened first; the approved one is the actual target.
    const rejected = checkout("REQUEST_CHANGES")
    const approved = checkout("APPROVED")
    const target = join(approved, "src", "impl.ts")

    expect(
      delphiGuardDecision(rejected, "edit", { path: target }),
      "a write into the APPROVED worktree must not be stopped by another worktree's rejection",
    ).toBeUndefined()

    // And the converse still holds: the rejected worktree stays gated from itself.
    expect(
      delphiGuardDecision(rejected, "edit", { path: join(rejected, "src", "impl.ts") }),
      "the REQUEST_CHANGES worktree must still gate its own writes",
    ).toBeDefined()
  })

  it("does not let an approved worktree authorise writes elsewhere", () => {
    // Without this, the fix would be a hole: opening the session in an approved
    // worktree would unlock every other checkout on disk.
    const approved = checkout("APPROVED")
    const rejected = checkout("REQUEST_CHANGES")

    expect(
      delphiGuardDecision(approved, "edit", { path: join(rejected, "src", "impl.ts") }),
      "an APPROVED verdict must not travel to another worktree",
    ).toBeDefined()
  })

  it("keeps the session cwd as the fallback when the tool names no target", () => {
    // `bash` carries no file_path. It must still be judged against the session's
    // worktree, which is the only root the guard can attribute it to.
    const rejected = checkout("REQUEST_CHANGES")
    expect(delphiGuardDecision(rejected, "bash")).toBeDefined()
  })
})

/**
 * @test REQ-DSH-015 sprint-phase writes are gated the way the IDE plugin gates them
 * @intent Lock the flow-artifact exemptions and the repository-boundary rule:
 *         design docs/phase outputs are writable before review, code and the
 *         verdict file stay gated, and an ancestor checkout's sprint state cannot
 *         leak into a descendant worktree.
 * @covers AC-DSH-015-06 AC-DSH-015-07
 */
describe("delphiGuardDecision flow artifacts and worktree boundary", () => {
  it("allows design documents and phase outputs before the review, while keeping code and the verdict gated", () => {
    const root = project("no-verdict")
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "docs", "plans", "design.md") }),
      "design documents must be writable before the review",
    ).toBeUndefined()
    expect(
      delphiGuardDecision(root, "write", {
        path: join(root, ".sprint-state", "phase-outputs", "requirements-reviewed.json"),
      }),
      "phase reports must be writable before the review",
    ).toBeUndefined()
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
      "source code must stay gated",
    ).toBeDefined()
    expect(
      delphiGuardDecision(root, "write", { path: join(root, ".sprint-state", "delphi-reviewed.json") }),
      "the verdict file must not be forgeable through a normal write tool",
    ).toBeDefined()
  })

  it("stops at the .git boundary so an ancestor checkout's sprint state cannot leak", () => {
    const repo = mkdtempSync(join(dir, "repo-"))
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".sprint-state"), { recursive: true })
    writeFileSync(
      join(repo, ".sprint-state", "sprint-state.json"),
      JSON.stringify({ id: "sprint-parent", phase: 4, status: "in_progress" }),
      "utf8",
    )
    const worktree = join(repo, ".agents", "worktrees", "child")
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, ".git"), "gitdir: /tmp/not-a-real-gitdir\n", "utf8")
    expect(
      delphiGuardDecision(worktree, "write", { path: join(worktree, "src", "impl.ts") }),
      "a child worktree with no .sprint-state must not inherit the parent checkout's guard",
    ).toBeUndefined()
  })

  it("does not apply the session worktree's state to a target worktree that has none", () => {
    const rejected = project("rejected")
    const other = mkdtempSync(join(dir, "other-"))
    writeFileSync(join(other, ".git"), "gitdir: /tmp/not-a-real-gitdir\n", "utf8")
    expect(
      delphiGuardDecision(rejected, "write", { path: join(other, "src", "impl.ts") }),
      "the session's rejected verdict must not gate a different worktree without state",
    ).toBeUndefined()
  })

  it("rejects symlinked docs and phase outputs whose real target is code", () => {
    if (process.platform === "win32") return
    const root = project("no-verdict")
    mkdirSync(join(root, "src"), { recursive: true })
    writeFileSync(join(root, "src", "impl.ts"), "export const x = 1\n", "utf8")
    mkdirSync(join(root, "docs"), { recursive: true })
    symlinkSync(join("..", "src", "impl.ts"), join(root, "docs", "design.md"))
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "docs", "design.md") }),
      "a docs symlink to source code must not inherit the document exemption",
    ).toBeDefined()
    mkdirSync(join(root, ".sprint-state", "phase-outputs"), { recursive: true })
    symlinkSync(
      join("..", "..", "src", "impl.ts"),
      join(root, ".sprint-state", "phase-outputs", "steal.json"),
    )
    expect(
      delphiGuardDecision(root, "write", {
        path: join(root, ".sprint-state", "phase-outputs", "steal.json"),
      }),
      "a phase-output symlink to source code must not inherit the phase-output exemption",
    ).toBeDefined()
  })

  it("rejects hard-linked document aliases to code", () => {
    if (process.platform === "win32") return
    const root = project("no-verdict")
    mkdirSync(join(root, "src"), { recursive: true })
    writeFileSync(join(root, "src", "impl.ts"), "export const x = 1\n", "utf8")
    mkdirSync(join(root, "docs"), { recursive: true })
    linkSync(join(root, "src", "impl.ts"), join(root, "docs", "alias.md"))
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "docs", "alias.md") }),
      "a hard-linked document alias to source code must not inherit the document exemption",
    ).toBeDefined()
  })

  it("does not exempt MDX or backslash path names disguised as phase outputs", () => {
    const root = project("no-verdict")
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "docs", "component.mdx") }),
      ".mdx can contain executable JSX and must stay gated",
    ).toBeDefined()
    if (process.platform !== "win32") {
      expect(
        delphiGuardDecision(root, "write", {
          path: join(root, ".sprint-state", "phase-outputs\\..\\..\\x.json"),
        }),
        "a literal POSIX backslash filename is not inside phase-outputs/",
      ).toBeDefined()
    }
  })
})

/**
 * @test REQ-DSH-015 delphi-review records the APPROVED verdict on consensus
 * @intent The guard requires .sprint-state/delphi-reviewed.json, but no DSH tool
 *         wrote it; a completed consensus review must record the verdict so the
 *         sprint can proceed, and a non-consensus review must not.
 * @covers AC-DSH-015-08
 */
describe("recordSprintVerdict", () => {
  const outcome = (consensus: boolean, finalRatio: number, totalRounds = 2) => ({
    consensus,
    finalRatio,
    totalRounds,
  })

  it("does not write a verdict when consensus is not reached", () => {
    const root = project("no-verdict")
    expect(recordSprintVerdict(root, outcome(false, 0.66))).toBe("skipped")
    expect(() =>
      readFileSync(join(root, ".sprint-state", "delphi-reviewed.json"), "utf8"),
    ).toThrow()
    expect(delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") })).toBeDefined()
  })

  it("writes the APPROVED record with the required fields and unlocks the guard", () => {
    const root = project("no-verdict")
    expect(recordSprintVerdict(root, outcome(true, 1, 3))).toBe("written")
    const record = JSON.parse(
      readFileSync(join(root, ".sprint-state", "delphi-reviewed.json"), "utf8"),
    ) as Record<string, unknown>
    expect(record).toMatchObject({
      mode: "design",
      verdict: "APPROVED",
      consensus_ratio: 1,
      rounds: 3,
    })
    expect(typeof record.timestamp).toBe("string")
    expect(Number.isNaN(Date.parse(String(record.timestamp)))).toBe(false)
    expect(delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") })).toBeUndefined()
  })

  it("writes nothing when the directory is not a sprint", () => {
    const root = project("none")
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("skipped")
  })

  it("reports a failed write instead of claiming success", () => {
    const root = project("no-verdict")
    mkdirSync(join(root, ".sprint-state", "delphi-reviewed.json"), { recursive: true })
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("write-failed")
  })

  it("invalidates an existing approved verdict when a re-review has no consensus", () => {
    const root = project("no-verdict")
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("written")
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
    ).toBeUndefined()
    expect(recordSprintVerdict(root, outcome(false, 0.66))).toBe("invalidated")
    expect(() =>
      readFileSync(join(root, ".sprint-state", "delphi-reviewed.json"), "utf8"),
    ).toThrow()
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
    ).toBeDefined()
  })

  it("fails closed when an existing approval cannot be revoked", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return
    const root = project("no-verdict")
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("written")
    const stateDir = join(root, ".sprint-state")
    const verdictFile = join(stateDir, "delphi-reviewed.json")
    chmodSync(verdictFile, 0o444)
    chmodSync(stateDir, 0o555)
    try {
      expect(recordSprintVerdict(root, outcome(false, 0.5))).toBe("revoke-failed")
      expect(
        existsSync(join(root, ".xp-gate", "delphi-review-revoked")),
        "a durable revocation marker must survive process-local state",
      ).toBe(true)
      expect(
        delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
        "a stale APPROVED verdict that cannot be revoked must not unlock the guard",
      ).toBeDefined()
    } finally {
      chmodSync(stateDir, 0o755)
      chmodSync(verdictFile, 0o644)
    }
  })

  it("fails closed for a dangling .sprint-state symlink instead of skipping", () => {
    if (process.platform === "win32") return
    const root = project("none")
    symlinkSync(join(dir, "missing-state-target"), join(root, ".sprint-state"))
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
      "a dangling state symlink must be detected and denied",
    ).toBeDefined()
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("write-failed")
    expect(recordSprintVerdict(root, outcome(false, 0.5))).toBe("revoke-failed")
  })

  it("fails closed when .xp-gate is not a real directory", () => {
    if (process.platform === "win32") return
    const root = project("no-verdict")
    const outsideXp = join(dir, "external-xp")
    mkdirSync(outsideXp, { recursive: true })
    symlinkSync(outsideXp, join(root, ".xp-gate"))
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
      "a symlinked .xp-gate must not be trusted for revocation state",
    ).toBeDefined()
  })

  it("refuses to honor or write through symlinked or hardlinked verdicts", () => {
    if (process.platform === "win32") return
    const root = project("no-verdict")
    const outside = join(dir, "outside-approved.json")
    writeFileSync(
      outside,
      JSON.stringify({ verdict: "APPROVED", timestamp: new Date().toISOString() }),
      "utf8",
    )
    symlinkSync(outside, join(root, ".sprint-state", "delphi-reviewed.json"))
    expect(
      delphiGuardDecision(root, "write", { path: join(root, "src", "impl.ts") }),
      "an APPROVED verdict reached through a symlink must not be honored",
    ).toBeDefined()
    expect(recordSprintVerdict(root, outcome(true, 1))).toBe("write-failed")
    expect(JSON.parse(readFileSync(outside, "utf8")).verdict).toBe("APPROVED")

    const hard = project("no-verdict")
    const outsideHard = join(dir, "hard-approved.json")
    writeFileSync(
      outsideHard,
      JSON.stringify({ verdict: "APPROVED", timestamp: new Date().toISOString() }),
      "utf8",
    )
    linkSync(outsideHard, join(hard, ".sprint-state", "delphi-reviewed.json"))
    expect(
      delphiGuardDecision(hard, "write", { path: join(hard, "src", "impl.ts") }),
      "an APPROVED verdict reached through a hardlink must not be honored",
    ).toBeDefined()

    const symlinkedState = project("none")
    const externalState = join(dir, "external-state")
    mkdirSync(externalState, { recursive: true })
    writeFileSync(
      join(externalState, "delphi-reviewed.json"),
      JSON.stringify({ verdict: "APPROVED", timestamp: new Date().toISOString() }),
      "utf8",
    )
    symlinkSync(externalState, join(symlinkedState, ".sprint-state"))
    expect(
      delphiGuardDecision(symlinkedState, "write", { path: join(symlinkedState, "src", "impl.ts") }),
      "a symlinked .sprint-state directory must not be honored",
    ).toBeDefined()
    expect(recordSprintVerdict(symlinkedState, outcome(true, 1))).toBe("write-failed")
  })
})
