/**
 * Read-only repository access for DSH Delphi experts.
 *
 * The CLI runner has had `read_file`, `grep` and `list_files` since #ENH;
 * the DSH plugin only sent the pasted `subject`, so its experts could not
 * verify a referenced file, function or auth path. This module gives the DSH
 * chat loop the same three read-only tools, confined to the repository root:
 * every model-supplied path is resolved inside `root` and refused otherwise.
 *
 * @test REQ-DSH-016
 * @intent 让 DSH 的三席评审能像 CLI runner 一样只读查证仓库事实，
 *         避免材料切片导致“代码不存在”的误判；所有路径限制在仓库根内。
 * @covers AC-DSH-016-01
 */
import * as fs from "node:fs"
import * as path from "node:path"

/** One OpenAI-compatible tool call as it arrives in an assistant message. */
export interface RepoToolCall {
  readonly id?: string
  readonly type?: string
  readonly function?: {
    readonly name?: string
    readonly arguments?: string
  }
}

/** OpenAI-compatible function-tool definitions offered to each seat. */
export const REPO_TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a file from the repository, optionally a line range. Use this when the diff references code you cannot see.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repository-relative path" },
          start_line: { type: "integer", description: "First line (1-based). Omit for the whole file." },
          end_line: { type: "integer", description: "Last line, inclusive." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search the repository for a regular expression, returning matching lines with file and line number.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for" },
          glob: { type: "string", description: "Optional file glob, e.g. \"*.cjs\"" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List repository files under a directory, or matching a glob.",
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Repository-relative directory" },
          glob: { type: "string", description: "Optional glob filter, e.g. \"delphi-*.cjs\"" },
        },
        required: ["dir"],
      },
    },
  },
] as const

const MAX_TOOL_ROUNDS = 8
const GREP_MAX_HITS = 200
const LIST_MAX_FILES = 500
const GREP_LINE_PREVIEW = 200
const SKIP_DIRS = new Set(["node_modules", ".git", "coverage", "dist", ".stryker-tmp", ".xp-gate", ".worktrees"])

/** Canonical repository root, so a symlinked path component cannot widen it. */
function canonicalRoot(root: string): string {
  try {
    return fs.realpathSync(path.resolve(root))
  } catch {
    return path.resolve(root)
  }
}

/** True when `target` is the root or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** Resolve a model-supplied path inside `root`, or null when it escapes. */
export function resolveInRepo(root: string, relPath: unknown): string | null {
  if (typeof relPath !== "string" || relPath === "") return null
  const repoRoot = path.resolve(root)
  const abs = path.resolve(repoRoot, relPath)
  if (!isInside(repoRoot, abs)) return null
  // Existing targets are checked after following symlinks, so a link inside the
  // repository cannot expose a file outside it (e.g. a committed symlink to a
  // credential file). Missing targets stay lexical so the tool reports "cannot
  // read" rather than a misleading escape error.
  try {
    const real = fs.realpathSync(abs)
    return isInside(canonicalRoot(root), real) ? real : null
  } catch {
    return abs
  }
}

/** The valid 1-based line range for a file, clamping to its length. */
function lineRange(args: Record<string, unknown>, lineCount: number): { start: number; end: number } {
  const start = Number.isInteger(args.start_line) ? Math.max(1, args.start_line as number) : 1
  const end = Number.isInteger(args.end_line) ? Math.min(lineCount, args.end_line as number) : lineCount
  return { start, end }
}

/** `read_file`: bounded line read inside the repository. */
function toolReadFile(args: Record<string, unknown>, root: string): string {
  const abs = resolveInRepo(root, args.path)
  if (!abs) return `error: ${String(args.path)} is outside the repository`
  let text: string
  let fd: number | undefined
  try {
    // Read through a descriptor opened with O_NOFOLLOW as a second layer against
    // a symlink swapped in after realpathSync.
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    text = fs.readFileSync(fd, "utf8")
  } catch (err) {
    return `error: cannot read ${String(args.path)}: ${(err as Error).message}`
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Best-effort close; the read result/error is already determined.
      }
    }
  }
  const lines = text.split("\n")
  const { start, end } = lineRange(args, lines.length)
  if (end < start) return `error: end_line ${end} is before start_line ${start}`
  return lines.slice(start - 1, end).join("\n")
}

/** Compile the grep pattern, or return an error message. */
function grepPattern(pattern: unknown): { re?: RegExp; error?: string } {
  if (typeof pattern !== "string" || pattern === "") return { error: "error: pattern is required" }
  try {
    return { re: new RegExp(pattern) }
  } catch (err) {
    return { error: `error: invalid regular expression: ${(err as Error).message}` }
  }
}

/** `*.cjs` / `delphi-*` style matching, without pulling in a glob dependency. */
function minimatchLike(name: string, glob: string): boolean {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`).test(name)
}

function matchesGlob(name: string, glob: unknown): boolean {
  return typeof glob !== "string" || glob === "" || minimatchLike(name, glob)
}

/** Repo files the tools may touch, skipping vendored and generated trees. */
function walkRepoFiles(root: string, dir: string = root, acc: string[] = []): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkRepoFiles(root, full, acc)
    } else if (entry.isFile()) {
      acc.push(path.relative(root, full).split(path.sep).join("/"))
    }
  }
  return acc
}

/** Append one file's regex matches to `out`, up to the global hit cap. */
function grepOneFile(root: string, rel: string, re: RegExp, out: string[]): void {
  let text: string
  try {
    text = fs.readFileSync(path.join(root, rel), "utf8")
  } catch {
    return
  }
  const lines = text.split("\n")
  for (let i = 0; i < lines.length && out.length < GREP_MAX_HITS; i += 1) {
    if (re.test(lines[i])) out.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, GREP_LINE_PREVIEW)}`)
  }
}

/** `grep`: search repository files with an optional glob filter. */
function toolGrep(args: Record<string, unknown>, root: string): string {
  const { re, error } = grepPattern(args.pattern)
  if (error || !re) return error ?? "error: pattern is required"
  const repoRoot = canonicalRoot(root)
  const out: string[] = []
  for (const rel of walkRepoFiles(repoRoot)) {
    if (!matchesGlob(rel, args.glob)) continue
    if (out.length >= GREP_MAX_HITS) break
    grepOneFile(repoRoot, rel, re, out)
  }
  return out.length > 0 ? out.join("\n") : "no matches"
}

/** Whether a repo-relative file is under the listed directory. */
function inListedDir(rel: string, relDir: string): boolean {
  if (relDir === "") return true
  return rel === relDir || rel.startsWith(`${relDir}/`)
}

/** `list_files`: enumerate files under a repository directory. */
function toolListFiles(args: Record<string, unknown>, root: string): string {
  const abs = resolveInRepo(root, args.dir ?? ".")
  if (!abs) return `error: ${String(args.dir)} is outside the repository`
  const repoRoot = canonicalRoot(root)
  const relDir = path.relative(repoRoot, abs).split(path.sep).join("/")
  const out: string[] = []
  for (const rel of walkRepoFiles(repoRoot)) {
    if (!inListedDir(rel, relDir)) continue
    if (!matchesGlob(rel.split("/").pop() ?? rel, args.glob)) continue
    out.push(rel)
    if (out.length >= LIST_MAX_FILES) break
  }
  return out.length > 0 ? out.join("\n") : "no files"
}

/** Execute one tool call inside `root`; always returns text for the API. */
export function runRepoTool(call: RepoToolCall, root: string): string {
  let args: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(call.function?.arguments || "{}")
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>
    }
  } catch {
    return `error: could not parse the arguments as JSON: ${call.function?.arguments ?? "(none)"}`
  }
  try {
    switch (call.function?.name) {
      case "read_file":
        return toolReadFile(args, root)
      case "grep":
        return toolGrep(args, root)
      case "list_files":
        return toolListFiles(args, root)
      default:
        return `error: unknown tool ${call.function?.name}`
    }
  } catch (err) {
    return `error: tool failed: ${(err as Error).message}`
  }
}

export { MAX_TOOL_ROUNDS }
