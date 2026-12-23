/**
 * @test REQ-DSH-016
 * @intent 验证 DSH 席位拿到的只读仓库工具：read_file/grep/list_files 与模型工具
 *         调用循环，并且所有路径都被限制在仓库根内；未提供 repoRoot 时不发 tools。
 * @covers AC-DSH-016-01 AC-DSH-016-08
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { runRound } from "./delphi.js"
import type { ExpertSeat } from "./delphi.js"
import { REPO_TOOLS, resolveInRepo, runRepoTool } from "./delphi-repo-tools.js"

const seats: ExpertSeat[] = [
  { id: "A", role: "architecture", model: "m-a" },
  { id: "B", role: "technical", model: "m-b" },
  { id: "C", role: "security", model: "m-c" },
]

const APPROVED = "### VERDICT\nAPPROVED\n### CONFIDENCE\n8"

/** A disposable repository with one readable file. */
function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "ds-delphi-tools-"))
  mkdirSync(join(root, "src"), { recursive: true })
  writeFileSync(join(root, "src", "note.txt"), "line one\nneedle-token\nline three\n", "utf8")
  writeFileSync(join(root, "src", "other.ts"), "export const auth = 'bearer'\n", "utf8")
  return root
}

function toolCall(name: string, args: unknown) {
  return {
    function: { name, arguments: JSON.stringify(args) },
  }
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("delphi repo tools", () => {
  it("read_file/grep/list_files work inside the repository", () => {
    const root = makeRepo()
    tempDirs.push(root)
    expect(runRepoTool(toolCall("read_file", { path: "src/note.txt", start_line: 2, end_line: 2 }), root))
      .toBe("needle-token")
    expect(runRepoTool(toolCall("grep", { pattern: "needle", glob: "*.txt" }), root))
      .toContain("src/note.txt:2: needle-token")
    expect(runRepoTool(toolCall("list_files", { dir: "src", glob: "*.txt" }), root))
      .toBe("src/note.txt")
    expect(REPO_TOOLS.map((tool) => tool.function.name)).toEqual(["read_file", "grep", "list_files"])
  })

  it("refuses paths outside the repository and invalid arguments", () => {
    const root = makeRepo()
    tempDirs.push(root)
    expect(resolveInRepo(root, "../outside")).toBeNull()
    expect(runRepoTool(toolCall("read_file", { path: "../outside" }), root)).toContain("outside the repository")
    expect(runRepoTool(toolCall("grep", { pattern: "[" }), root)).toContain("invalid regular expression")
    expect(runRepoTool({ function: { name: "grep", arguments: "{" } }, root)).toContain("could not parse")
  })

  it.skipIf(process.platform === "win32")("rejects symlinks that escape the repository", () => {
    const root = makeRepo()
    const outside = mkdtempSync(join(tmpdir(), "ds-delphi-outside-"))
    tempDirs.push(root, outside)
    writeFileSync(join(outside, "secret.txt"), "outside-secret\n", "utf8")
    symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape.txt"))
    symlinkSync(outside, join(root, "src", "escape-dir"))
    expect(runRepoTool(toolCall("read_file", { path: "src/escape.txt" }), root)).toContain(
      "outside the repository",
    )
    expect(runRepoTool(toolCall("list_files", { dir: "src/escape-dir" }), root)).toContain(
      "outside the repository",
    )
    expect(runRepoTool(toolCall("grep", { pattern: "outside-secret" }), root)).toBe("no matches")
  })

  it("offers the tools to each seat in repoRoot mode and feeds results back", async () => {
    const root = makeRepo()
    tempDirs.push(root)
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        model: string
        messages: Array<{ role: string; content: string | null }>
      }
      bodies.push(body as unknown as Record<string, unknown>)
      const hasToolResult = body.messages.some((m) => m.role === "tool")
      if (!hasToolResult) {
        return new Response(JSON.stringify({
          model: `r-${body.model}`,
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{
                id: "call-1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "src/note.txt" }) },
              }],
            },
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify({
        model: `r-${body.model}`,
        choices: [{ finish_reason: "stop", message: { content: APPROVED } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const result = await runRound(
      { baseUrl: "https://u.test", apiKey: "k", seats, repoRoot: root, fetchImpl },
      1,
      (seat) => `SYSTEM:${seat.role}`,
      (seat) => `TASK:${seat.role}`,
    )

    expect(result.approvals).toBe(3)
    expect(result.reachedConsensus).toBe(true)
    expect(bodies).toHaveLength(6)
    expect(bodies.every((b) => Array.isArray(b.tools))).toBe(true)
    const toolResults = bodies
      .flatMap((b) => (b.messages as Array<{ role: string; content: string | null }>))
      .filter((m) => m.role === "tool")
    expect(toolResults).toHaveLength(3)
    expect(toolResults.every((m) => m.content?.includes("needle-token"))).toBe(true)
  })

  it("does not send tool definitions when repoRoot is absent", async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({
        model: "r",
        choices: [{ finish_reason: "stop", message: { content: APPROVED } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch
    await runRound(
      { baseUrl: "https://u.test", apiKey: "k", seats, fetchImpl },
      1,
      "sys",
      () => "task",
    )
    expect(bodies).toHaveLength(3)
    expect(bodies.every((b) => !("tools" in b))).toBe(true)
  })
})
