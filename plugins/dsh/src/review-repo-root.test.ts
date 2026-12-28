/**
 * @test REQ-DSH-016
 * @intent A review of a tree other than the session cwd (the temporary clone or
 *         worktree a code walkthrough actually runs in) must point the read-only
 *         reviewer tools at THAT tree. Using the session cwd left the experts
 *         with no tools at all whenever the walkthrough ran from a clone, which
 *         is how a fresh clone reported `repoToolsAvailable === false`.
 * @covers AC-DSH-016-01
 */

import { describe, it, expect, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { reviewRepoRoot, reviewSprintTargetNote, reviewToolsNote, reviewVerdictNote } from "./review-repo-root.js"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A disposable git worktree with a readable HEAD. */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "xp-review-root-"))
  tempDirs.push(root)
  mkdirSync(join(root, "src"), { recursive: true })
  writeFileSync(join(root, "src", "note.txt"), "hello\n", "utf8")
  execFileSync("git", ["init", "-q"], { cwd: root })
  execFileSync("git", ["add", "src/note.txt"], { cwd: root })
  execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=Fixture",
      "commit",
      "-qm",
      "fixture",
    ],
    { cwd: root },
  )
  return root
}

describe("reviewRepoRoot", () => {
  it("prefers evidenceDir over the session cwd when evidenceDir names a directory", () => {
    const tree = makeRepo()
    expect(reviewRepoRoot({ evidenceDir: tree, cwd: "/repo/session" })).toBe(tree)
  })

  it("falls back to the session cwd when evidenceDir is absent or blank", () => {
    expect(reviewRepoRoot({ evidenceDir: undefined, cwd: "/repo/session" })).toBe("/repo/session")
    expect(reviewRepoRoot({ evidenceDir: "   ", cwd: "/repo/session" })).toBe("/repo/session")
  })

  it("falls back to the session cwd when evidenceDir does not exist", () => {
    expect(reviewRepoRoot({ evidenceDir: "/definitely/not/here/xyz", cwd: "/repo/session" })).toBe(
      "/repo/session",
    )
  })

  it("resolves a relative evidenceDir against the session cwd", () => {
    const base = mkdtempSync(join(tmpdir(), "xp-review-base-"))
    tempDirs.push(base)
    const child = join(base, "clone")
    mkdirSync(child)
    expect(reviewRepoRoot({ evidenceDir: "clone", cwd: base })).toBe(child)
  })
})

describe("reviewToolsNote", () => {
  it("stays silent when the repository tools can run", () => {
    const tree = makeRepo()
    expect(reviewToolsNote(tree, undefined, "/repo/session")).toBe("")
  })

  it("names the resolved root and the remedy when it is not a readable git worktree", () => {
    const tree = mkdtempSync(join(tmpdir(), "xp-review-nongit-"))
    tempDirs.push(tree)
    const note = reviewToolsNote(tree, undefined, "/repo/session")
    expect(note).toContain(tree)
    expect(note).toContain("not a readable git worktree")
    expect(note).toContain("evidenceDir")
  })

  it("reports the missing root instead of claiming the tools ran", () => {
    const note = reviewToolsNote(undefined, undefined, "/repo/session")
    expect(note).toContain("no repository root")
  })
})

describe("reviewToolsNote with an explicit evidenceDir", () => {
  it("reports a broken evidenceDir instead of silently verifying the wrong tree", () => {
    const tree = makeRepo()
    const note = reviewToolsNote(tree, "/definitely/not/here/xyz", "/repo/session")
    expect(note).toContain("evidenceDir")
    expect(note).toContain("does not exist")
    expect(note).toContain("/repo/session")
  })

  it("is silent about a valid evidenceDir that resolves to a readable worktree", () => {
    const tree = makeRepo()
    expect(reviewToolsNote(tree, tree, "/repo/session")).toBe("")
  })
})

describe("reviewVerdictNote", () => {
  it("names the locked guard when a verdict write failed", () => {
    const note = reviewVerdictNote("write-failed")
    expect(note).toContain("SPRINT VERDICT NOT WRITTEN")
  })

  it("stays silent for a clean record", () => {
    expect(reviewVerdictNote("written")).toBe("")
  })
})

describe("reviewToolsNote fallback wording", () => {
  it("says the tools point at the fallback tree when cwd is a readable worktree", () => {
    const tree = makeRepo()
    const note = reviewToolsNote(tree, "/definitely/not/here/xyz", tree)
    expect(note).toContain("point at that fallback tree")
  })

  it("says the tools were unavailable when the fallback cwd is not a git worktree", () => {
    const plain = mkdtempSync(join(tmpdir(), "xp-review-plain-"))
    tempDirs.push(plain)
    const note = reviewToolsNote(plain, "/definitely/not/here/xyz", plain)
    expect(note).toContain("not a readable git worktree")
    expect(note).toContain("unavailable")
  })
})

describe("reviewSprintTargetNote", () => {
  it("warns when a non-consensus review did not remove a prior verdict", () => {
    const note = reviewSprintTargetNote("skipped", "/tmp/clone", false)
    expect(note).toContain("/tmp/clone")
    expect(note).toContain("may still be open")
  })

  it("names the target tree when a consensus review skipped the verdict", () => {
    const note = reviewSprintTargetNote("skipped", "/tmp/clone", true)
    expect(note).toContain("/tmp/clone")
    expect(note).toContain("skipped")
  })

  it("is silent when the verdict was written or failed loudly", () => {
    expect(reviewSprintTargetNote("written", "/tmp/clone", true)).toBe("")
    expect(reviewSprintTargetNote("write-failed", "/tmp/clone", true)).toBe("")
  })
})
