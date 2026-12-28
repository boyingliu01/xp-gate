/**
 * @test REQ-DSH-016
 * @intent The wiring claim of the evidenceDir fix is behavioural: a review whose
 *         evidenceDir names another tree must hand DelphiOptions.repoRoot THAT
 *         tree, so the read-only reviewer tools are enabled against the code
 *         being reviewed. Pure helper tests cannot prove this.
 * @covers AC-DSH-016-01
 */

import { describe, it, expect, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { reviewOptions, type ReviewRequest } from "./index.js"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "xp-wiring-"))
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

const settings = {
  baseUrl: "https://gw.example/gpt-proxy",
  apiKey: "${TEST_KEY}",
  seats: [
    { role: "architecture", model: "a-model" },
    { role: "technical", model: "b-model" },
    { role: "security", model: "c-model" },
  ],
}

function request(evidenceDir: string | undefined, cwd: string): ReviewRequest {
  return {
    addressed: "",
    maxRounds: undefined,
    cwd,
    mode: "code-walkthrough",
    resolveApiKey: async (name) => (name === "TEST_KEY" ? "resolved-key" : undefined),
    signal: undefined,
    writeEvidence: false,
    reviewedPaths: undefined,
    evidenceDir,
    settings,
  }
}

describe("reviewOptions wiring", () => {
  it("hands DelphiOptions.repoRoot the evidenceDir tree, not the session cwd", async () => {
    const tree = makeRepo()
    const { options } = await reviewOptions(request(tree, "/repo/session"), async () => "k")
    expect(options.repoRoot).toBe(tree)
  })

  it("falls back to the session cwd when evidenceDir is absent", async () => {
    const { options } = await reviewOptions(request(undefined, "/repo/session"), async () => "k")
    expect(options.repoRoot).toBe("/repo/session")
  })

  it("falls back to the session cwd when evidenceDir does not exist", async () => {
    const { options } = await reviewOptions(request("/definitely/not/here/xyz", "/repo/session"), async () => "k")
    expect(options.repoRoot).toBe("/repo/session")
  })
})
