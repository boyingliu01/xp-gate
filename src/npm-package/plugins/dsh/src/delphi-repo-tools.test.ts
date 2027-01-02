/**
 * @test REQ-DSH-016
 * @intent 验证 DSH 席位拿到的只读仓库工具：read_file/grep/list_files 与模型工具
 *         调用循环，并且所有路径都被限制在仓库根内；未提供 repoRoot 时不发 tools。
 * @covers AC-DSH-016-01 AC-DSH-016-08
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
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
function gitCommit(root: string, message: string): void {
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
      message,
    ],
    { cwd: root },
  )
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "ds-delphi-tools-"))
  mkdirSync(join(root, "src"), { recursive: true })
  writeFileSync(join(root, "src", "note.txt"), "line one\nneedle-token\nline three\n", "utf8")
  writeFileSync(join(root, "src", "other.ts"), "export const auth = 'bearer'\n", "utf8")
  execFileSync("git", ["init", "-q"], { cwd: root })
  execFileSync("git", ["add", "src/note.txt", "src/other.ts"], { cwd: root })
  gitCommit(root, "fixture")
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

describe.skipIf(process.platform !== "linux")("delphi repo tools", () => {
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
    writeFileSync(join(root, "..hidden.txt"), "dot-dot name\n", "utf8")
    execFileSync("git", ["add", "..hidden.txt"], { cwd: root })
    gitCommit(root, "add hidden")
    expect(runRepoTool(toolCall("read_file", { path: "..hidden.txt" }), root)).toContain("dot-dot name")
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

  it("restricts git repositories to tracked non-sensitive paths", () => {
    const root = makeRepo()
    tempDirs.push(root)
    writeFileSync(join(root, "src", ".env"), "API_KEY=secret\n", "utf8")
    writeFileSync(join(root, "src", "secrets.json"), '{"api_key":"secret"}\n', "utf8")
    writeFileSync(join(root, "src", "credentials.yaml"), "password: secret\n", "utf8")
    writeFileSync(join(root, "src", "untracked.txt"), "untracked-secret\n", "utf8")
    execFileSync("git", ["add", "src/.env", "src/secrets.json", "src/credentials.yaml"], { cwd: root })
    gitCommit(root, "add sensitive")
    expect(runRepoTool(toolCall("read_file", { path: "src/.env" }), root)).toContain("sensitive path")
    expect(runRepoTool(toolCall("read_file", { path: "src/secrets.json" }), root)).toContain("sensitive path")
    expect(runRepoTool(toolCall("read_file", { path: "src/credentials.yaml" }), root)).toContain("sensitive path")
    expect(runRepoTool(toolCall("read_file", { path: ".git/config" }), root)).toContain("sensitive path")
    expect(runRepoTool(toolCall("read_file", { path: "src/untracked.txt" }), root)).toContain("not tracked")
    expect(runRepoTool(toolCall("read_file", { path: "src/note.txt" }), root)).toContain("needle-token")
    expect(runRepoTool(toolCall("grep", { pattern: "untracked-secret" }), root)).toBe("no matches")
    expect(runRepoTool(toolCall("grep", { pattern: "API_KEY" }), root)).toBe("no matches")
    expect(runRepoTool(toolCall("grep", { pattern: "api_key" }), root)).toBe("no matches")
    expect(runRepoTool(toolCall("list_files", { dir: "src" }), root)).not.toContain("untracked.txt")
  })

  it("bounds adversarial grep regex execution time", () => {
    const root = makeRepo()
    tempDirs.push(root)
    writeFileSync(join(root, "src", "redos.txt"), `${"a".repeat(80)}!\n`, "utf8")
    execFileSync("git", ["add", "src/redos.txt"], { cwd: root })
    gitCommit(root, "add redos")
    const started = Date.now()
    const result = runRepoTool(toolCall("grep", { pattern: "^(a+)+$" }), root)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(result).toContain("timed out")
  })

  it("fails closed when repoRoot is not a git worktree", () => {
    const root = mkdtempSync(join(tmpdir(), "ds-delphi-nongit-"))
    tempDirs.push(root)
    writeFileSync(join(root, "a.txt"), "hello\n", "utf8")
    expect(runRepoTool(toolCall("read_file", { path: "a.txt" }), root)).toContain("git worktree")
    expect(runRepoTool(toolCall("list_files", { dir: "." }), root)).toContain("git worktree")
    expect(runRepoTool(toolCall("grep", { pattern: "hello" }), root)).toContain("git worktree")
  })

  it("tracks files when repoRoot is a subdirectory of the git worktree", () => {
    const root = makeRepo()
    tempDirs.push(root)
    const sub = join(root, "src")
    expect(runRepoTool(toolCall("read_file", { path: "note.txt" }), sub)).toContain("needle-token")
    expect(runRepoTool(toolCall("list_files", { dir: "." }), sub)).toContain("note.txt")
    expect(runRepoTool(toolCall("grep", { pattern: "needle" }), sub)).toContain("note.txt")
  })

  it("blocks sensitive directories and redacts secret-shaped content", () => {
    const root = makeRepo()
    tempDirs.push(root)
    mkdirSync(join(root, "src", "secrets"), { recursive: true })
    writeFileSync(join(root, "src", "secrets", "api.json"), '{"api_key":"nested-secret"}\n', "utf8")
    const secret = ["sk", "live", "ABCDEFGH", "12345678"].join("-")
    const dbPassword = ["super", "secret"].join("")
    const bearerToken = ["abcdef", "1234567890"].join("")
    writeFileSync(
      join(root, "src", "config.js"),
      `export const apiKey = '${secret}'\nexport const db = 'postgres://user:${dbPassword}@db.local/app'\nexport const header = "Authorization: Bearer ${bearerToken}"\n`,
      "utf8",
    )
    execFileSync("git", ["add", "src/secrets/api.json", "src/config.js"], { cwd: root })
    gitCommit(root, "add secrets")
    expect(runRepoTool(toolCall("read_file", { path: "src/secrets/api.json" }), root)).toContain("sensitive path")
    expect(runRepoTool(toolCall("grep", { pattern: "nested-secret" }), root)).toBe("no matches")
    expect(runRepoTool(toolCall("list_files", { dir: "src" }), root)).not.toContain("secrets")
    const read = runRepoTool(toolCall("read_file", { path: "src/config.js" }), root)
    expect(read).not.toContain(secret)
    expect(read).not.toContain(dbPassword)
    expect(read).not.toContain(bearerToken)
    expect(read).toContain("[REDACTED]")
    const grep = runRepoTool(toolCall("grep", { pattern: "apiKey" }), root)
    expect(grep).not.toContain(secret)
    expect(grep).toContain("[REDACTED]")
  })

  it("caps large reads and grep scans and redacts PEM blocks before grep", () => {
    const root = makeRepo()
    tempDirs.push(root)
    writeFileSync(join(root, "src", "large.txt"), "x".repeat(300 * 1024), "utf8")
    const pemHeader = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")
    const pemFooter = ["-----END", "PRIVATE", "KEY-----"].join(" ")
    const pemBody = ["MIIE", "FAKEBODY", "123456"].join("")
    const pem = `${pemHeader}\n${pemBody}\n${pemFooter}\nconst after = 1\n`
    writeFileSync(join(root, "src", "pem.txt"), pem, "utf8")
    execFileSync("git", ["add", "src/large.txt", "src/pem.txt"], { cwd: root })
    gitCommit(root, "add size and pem")
    expect(runRepoTool(toolCall("read_file", { path: "src/large.txt" }), root)).toContain("too large")
    const grepPem = runRepoTool(toolCall("grep", { pattern: "PRIVATE" }), root)
    expect(grepPem).not.toContain(pemBody)
    expect(grepPem).toContain("[REDACTED PRIVATE KEY]")
    expect(grepPem).toContain("incomplete")
    const skipped = runRepoTool(toolCall("grep", { pattern: "zzz-no-match" }), root)
    expect(skipped).toContain("incomplete")
    expect(skipped).toContain("skipped")
    expect(skipped).not.toBe("no matches")
    expect(runRepoTool(toolCall("read_file", { path: "src/pem.txt" }), root)).not.toContain(pemBody)
  })

  it("redacts JSON and quoted credentials with spaces", () => {
    const root = makeRepo()
    tempDirs.push(root)
    const jsonSecret = ["hunter", "22"].join("")
    const spaced = ["correct", "horse", "battery"].join(" ")
    writeFileSync(join(root, "src", "cred.json"), `{"password": "${jsonSecret}", "note": "ok"}\n`, "utf8")
    writeFileSync(join(root, "src", "quoted.txt"), `password: "${spaced}"\n`, "utf8")
    execFileSync("git", ["add", "src/cred.json", "src/quoted.txt"], { cwd: root })
    gitCommit(root, "add quoted creds")
    const readJson = runRepoTool(toolCall("read_file", { path: "src/cred.json" }), root)
    expect(readJson).not.toContain(jsonSecret)
    expect(readJson).toContain("[REDACTED]")
    const readQuoted = runRepoTool(toolCall("read_file", { path: "src/quoted.txt" }), root)
    expect(readQuoted).not.toContain(spaced)
    expect(readQuoted).toContain("[REDACTED]")
    const grep = runRepoTool(toolCall("grep", { pattern: "password" }), root)
    expect(grep).not.toContain(jsonSecret)
    expect(grep).not.toContain(spaced)
    expect(grep).toContain("[REDACTED]")
  })

  it("keeps TypeScript annotations and redacts escaped quoted values", () => {
    const root = makeRepo()
    tempDirs.push(root)
    writeFileSync(
      join(root, "src", "types.ts"),
      "type Cfg = { password: string; apiKey: string; secretKey: string }\n",
      "utf8",
    )
    const escaped = String.raw`{"password": "a\"hidden-tail"}` + "\n"
    writeFileSync(join(root, "src", "escaped.json"), escaped, "utf8")
    execFileSync("git", ["add", "src/types.ts", "src/escaped.json"], { cwd: root })
    gitCommit(root, "add types and escaped")
    const readTypes = runRepoTool(toolCall("read_file", { path: "src/types.ts" }), root)
    expect(readTypes).toContain("password: string")
    expect(readTypes).toContain("apiKey: string")
    expect(readTypes).toContain("secretKey: string")
    expect(readTypes).not.toContain("[REDACTED]")
    const readEscaped = runRepoTool(toolCall("read_file", { path: "src/escaped.json" }), root)
    expect(readEscaped).not.toContain("hidden-tail")
    expect(readEscaped).toContain("[REDACTED]")
  })

  it("redacts compound cloud credential names, short values and auth schemes", () => {
    const root = makeRepo()
    tempDirs.push(root)
    const awsKeyId = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("")
    const awsSecret = ["awsSecret", "Value123456"].join("")
    const shortPass = ["abc", "12"].join("")
    const basic = ["dXNlcj", "pwYXNz"].join("")
    writeFileSync(
      join(root, "src", "cloud.txt"),
      `AWS_SECRET_ACCESS_KEY=${awsSecret}\nAWS_ACCESS_KEY_ID=${awsKeyId}\npassword=${shortPass}\nauthorization: Basic ${basic}\n`,
      "utf8",
    )
    execFileSync("git", ["add", "src/cloud.txt"], { cwd: root })
    gitCommit(root, "add cloud creds")
    const text = runRepoTool(toolCall("read_file", { path: "src/cloud.txt" }), root)
    expect(text).not.toContain(awsSecret)
    expect(text).not.toContain(awsKeyId)
    expect(text).not.toContain(shortPass)
    expect(text).not.toContain(basic)
    expect(text).toContain("[REDACTED]")
    expect(text).toContain("[REDACTED AUTH]")
  })

  it("reads committed HEAD content even when the working-tree path is non-regular", () => {
    const root = makeRepo()
    tempDirs.push(root)
    const rel = "src/fifo.txt"
    writeFileSync(join(root, rel), "placeholder\n", "utf8")
    execFileSync("git", ["add", rel], { cwd: root })
    gitCommit(root, "add fifo placeholder")
    rmSync(join(root, rel))
    execFileSync("mkfifo", [join(root, rel)])
    const result = runRepoTool(toolCall("read_file", { path: rel }), root)
    expect(result).toBe("placeholder\n")
  })

  it("reports grep byte-budget exhaustion instead of a false no-match", async () => {
    const root = makeRepo()
    tempDirs.push(root)
    execFileSync("git", ["rm", "--cached", "-q", "src/note.txt", "src/other.ts"], { cwd: root })
    const big = `${"x".repeat(255 * 1024)}\n`
    const bulkFiles: string[] = []
    for (let i = 0; i < 9; i += 1) {
      const rel = `src/bulk-${i}.txt`
      writeFileSync(join(root, rel), big, "utf8")
      bulkFiles.push(rel)
    }
    // Add the match after the budget is consumed; budget must report incomplete,
    // not a false "no matches".
    writeFileSync(join(root, "src", "zz-match.txt"), "MAGIC\n", "utf8")
    bulkFiles.push("src/zz-match.txt")
    execFileSync("git", ["add", ...bulkFiles], { cwd: root })
    gitCommit(root, "add bulk")
    const result = runRepoTool(toolCall("grep", { pattern: "MAGIC" }), root)
    expect(result).toContain("incomplete")
    expect(result).toContain("byte budget exhausted")
    expect(result).not.toBe("no matches")
    expect(result).not.toContain("MAGIC\n")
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

  it("forces a final no-tool answer after the tool-round budget instead of failing the seat", async () => {
    const root = makeRepo()
    tempDirs.push(root)
    let toolRequests = 0
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string | null }>
        tools?: unknown[]
      }
      if (body.tools !== undefined) {
        toolRequests += 1
        return new Response(JSON.stringify({
          model: "r",
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{
                id: "call-loop",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "src/note.txt" }) },
              }],
            },
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response(JSON.stringify({
        model: "r",
        choices: [{ finish_reason: "stop", message: { content: APPROVED } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as unknown as typeof fetch

    const result = await runRound(
      { baseUrl: "https://u.test", apiKey: "k", seats, repoRoot: root, fetchImpl },
      1,
      "sys",
      () => "task",
    )
    expect(toolRequests).toBeGreaterThan(0)
    expect(result.verdicts.every((v) => v.verdict === "APPROVED")).toBe(true)
    expect(result.verdicts.every((v) => v.error === undefined)).toBe(true)
    expect(result.verdicts.every((v) => v.fallback !== undefined)).toBe(true)
  })
})
