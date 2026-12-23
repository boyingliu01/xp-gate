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
import * as vm from "node:vm"
import { execFileSync } from "node:child_process"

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
const GREP_TIMEOUT_MS = 3000
const GREP_TOTAL_BYTES = 2 * 1024 * 1024
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const READ_MAX_BYTES = 256 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const PROC_FD_DIR = "/proc/self/fd"
const SKIP_DIRS = new Set(["node_modules", ".git", "coverage", "dist", ".stryker-tmp", ".xp-gate", ".worktrees"])
const SENSITIVE_DIRS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".dsh", ".password-store"])
const SENSITIVE_FILES = [
  /^\.env(?:\..*)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.htpasswd$/i,
  /^\.?(?:secrets?|credentials?)(?:\.(?:json|ya?ml|toml|ini|conf|cfg|txt|env|properties|xml))?$/i,
  /(?:secret|credential|api[_-]?key|private[_-]?key|access[_-]?key|token|password|passwd).*\.(?:json|ya?ml|toml|ini|conf|cfg|txt|properties|xml)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|gpg|age|dump)$/i,
]
const PRIVATE_KEY_BLOCK_SOURCE =
  "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
const SECRET_KEY_PREFIX = String.raw`(?:"|')?(?:api[_-]?key|secret[_-]?access[_-]?key|access[_-]?key[_-]?id|client[_-]?secret|secret[_-]?key|access[_-]?key|private[_-]?key|password|passwd|auth[_-]?token|authorization|webhook[_-]?secret|session[_-]?secret|signing[_-]?secret)(?:"|')?\s*[:=]\s*`
const SECRET_TYPE_VALUE = String.raw`(?:string|number|boolean|object|unknown|any|null|undefined|void|never|symbol|bigint|true|false)\b`
/** Secret-shaped values are redacted from every tool response, whatever the filename. */
const SECRET_REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:"|')?authorization(?:"|')?\s*[:=]\s*(?:Basic|Digest)\s+[A-Za-z0-9+/=._~-]{4,}/gi, "[REDACTED AUTH]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [REDACTED]"],
  [
    /\b(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[REDACTED]",
  ],
  [
    /(\b(?:https?|ftp|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|smtps?):\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
    "$1[REDACTED]$3",
  ],
  [
    new RegExp(String.raw`(${SECRET_KEY_PREFIX})"((?:[^"\\\n]|\\.)*)"`, "gi"),
    '$1"[REDACTED]"',
  ],
  [
    new RegExp(String.raw`(${SECRET_KEY_PREFIX})'((?:[^'\\\n]|\\.)*)'`, "gi"),
    "$1'[REDACTED]'",
  ],
  [
    new RegExp(String.raw`(${SECRET_KEY_PREFIX})(?!${SECRET_TYPE_VALUE})([^"'\s,;}\]]+)`, "gi"),
    "$1[REDACTED]",
  ],
]

/** Whether a repository-relative path names a secret-bearing path. */
function isSensitiveRel(rel: string): boolean {
  const parts = rel.split("/").filter(Boolean)
  return parts.some(
    (part) => SENSITIVE_DIRS.has(part) || part === ".git" || SENSITIVE_FILES.some((pattern) => pattern.test(part)),
  )
}

/** Remove secret-shaped values from a tool response. */
function redactSecretText(text: string): string {
  // Collapse a PEM block but preserve its newline count so grep line numbers stay stable.
  let out = text.replace(new RegExp(PRIVATE_KEY_BLOCK_SOURCE, "gi"), (match) => {
    const newlines = match.match(/\n/g)?.length ?? 0
    return `[REDACTED PRIVATE KEY]${"\n".repeat(newlines)}`
  })
  for (const [pattern, replacement] of SECRET_REDACTIONS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** Git-tracked files, or null when `root` is not a readable git repository. */
function trackedRepoFiles(root: string): Set<string> | null {
  try {
    const top = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    const out = execFileSync("git", ["-C", top, "ls-tree", "-r", "--name-only", "-z", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: GIT_MAX_BUFFER,
    })
    const prefix = path.relative(canonicalRoot(top), canonicalRoot(root)).split(path.sep).join("/")
    if (prefix.startsWith("..") || path.isAbsolute(prefix)) return null
    const tracked = new Set<string>()
    for (const raw of out.split("\0")) {
      if (!raw) continue
      const normalized = raw.replace(/\\/g, "/")
      if (prefix === "") tracked.add(normalized)
      else if (normalized.startsWith(`${prefix}/`)) tracked.add(normalized.slice(prefix.length + 1))
    }
    return tracked
  } catch {
    return null
  }
}

/** Files a tool may expose: non-sensitive and tracked by git. */
function allowedRepoFiles(root: string, tracked: Set<string>): string[] {
  return walkRepoFiles(root).filter((rel) => !isSensitiveRel(rel) && tracked.has(rel))
}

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
  const outsideParent = rel === ".." || rel.startsWith(`..${path.sep}`)
  return rel === "" || (!outsideParent && !path.isAbsolute(rel))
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

/**
 * Open and read a file without following symlinks, then verify the opened
 * descriptor's real target on Linux so a swapped parent symlink is caught too.
 */
function readConfined(root: string, abs: string, maxBytes = READ_MAX_BYTES): string {
  // Without descriptor-target verification, a parent-directory symlink swap can
  // escape the repository between resolveInRepo() and openSync(). Fail closed.
  if (process.platform !== "linux" || !fs.existsSync(PROC_FD_DIR)) {
    throw new Error("repository tools require Linux /proc/self/fd descriptor verification")
  }
  const noFollow = fs.constants.O_NOFOLLOW || 0
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0))
  try {
    const opened = fs.realpathSync(`${PROC_FD_DIR}/${fd}`)
    if (!isInside(canonicalRoot(root), opened)) {
      throw new Error("path escapes the repository")
    }
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error("not a regular file")
    if (stat.size > maxBytes) {
      throw new Error("file too large")
    }
    const chunk = Buffer.alloc(READ_CHUNK_BYTES)
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const want = Math.min(chunk.length, maxBytes + 1 - total)
      if (want <= 0) throw new Error("file too large")
      const read = fs.readSync(fd, chunk, 0, want, null)
      if (read === 0) break
      total += read
      if (total > maxBytes) throw new Error("file too large")
      chunks.push(Buffer.from(chunk.subarray(0, read)))
    }
    return Buffer.concat(chunks).toString("utf8")
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // Closing after a completed read/error does not change the outcome.
    }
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
  const rootAbs = path.resolve(root)
  const lexicalAbs = path.resolve(rootAbs, String(args.path))
  const lexicalRel = path.relative(rootAbs, lexicalAbs).split(path.sep).join("/")
  const rel = path.relative(canonicalRoot(root), abs).split(path.sep).join("/")
  if (isSensitiveRel(lexicalRel) || isSensitiveRel(rel)) {
    return `error: ${String(args.path)} is a sensitive path and cannot be read`
  }
  const tracked = trackedRepoFiles(root)
  if (tracked === null) {
    return "error: repository tools require a git worktree with a readable HEAD"
  }
  if (!tracked.has(rel)) {
    return `error: ${String(args.path)} is not tracked by git`
  }
  let text: string
  try {
    text = readConfined(root, abs)
  } catch (err) {
    return `error: cannot read ${String(args.path)}: ${(err as Error).message}`
  }
  text = redactSecretText(text)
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
    if (SKIP_DIRS.has(entry.name) || SENSITIVE_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkRepoFiles(root, full, acc)
    } else if (entry.isFile()) {
      acc.push(path.relative(root, full).split(path.sep).join("/"))
    }
  }
  return acc
}

const GREP_SCRIPT = `(function (files, re, maxHits, preview, read, state) {
  const out = [];
  for (let fi = 0; fi < files.length; fi += 1) {
    const rel = files[fi];
    let text;
    try { text = read(rel); } catch (err) {
      state.skipped.push(rel + ": " + (err && err.message ? err.message : String(err)));
      if (state.exhausted) break;
      continue;
    }
    const lines = text.split("\\n");
    for (let i = 0; i < lines.length && out.length < maxHits; i += 1) {
      if (re.test(lines[i])) {
        out.push(rel + ":" + (i + 1) + ": " + lines[i].trim().slice(0, preview));
      }
    }
    if (out.length >= maxHits) break;
  }
  return out;
})`

interface GrepScan {
  readonly hits: string[]
  readonly skipped: string[]
  readonly exhausted: boolean
}

/** Run grep under a VM timeout so a catastrophic regex cannot stall the host. */
function grepWithTimeout(files: readonly string[], re: RegExp, repoRoot: string): GrepScan | string {
  let totalBytes = 0
  const state = { skipped: [] as string[], exhausted: false }
  const read = (rel: string): string => {
    const abs = resolveInRepo(repoRoot, rel)
    if (!abs) throw new Error("path escapes the repository")
    const remaining = GREP_TOTAL_BYTES - totalBytes
    if (remaining <= 0) {
      state.exhausted = true
      throw new Error("grep byte budget exhausted")
    }
    const raw = readConfined(repoRoot, abs, Math.min(READ_MAX_BYTES, remaining))
    // Count the bytes actually read, before redaction can shrink a PEM block.
    totalBytes += Buffer.byteLength(raw, "utf8")
    return redactSecretText(raw)
  }
  try {
    const out = vm.runInNewContext(
      `${GREP_SCRIPT}(files, re, maxHits, preview, read, state)`,
      { files, re, maxHits: GREP_MAX_HITS, preview: GREP_LINE_PREVIEW, read, state },
      { timeout: GREP_TIMEOUT_MS },
    )
    return { hits: out as string[], skipped: state.skipped, exhausted: state.exhausted }
  } catch (err) {
    const message = (err as Error).message
    return message.includes("timed out")
      ? "error: grep timed out (pattern too expensive)"
      : `error: grep failed: ${message}`
  }
}

/** `grep`: search repository files with an optional glob filter. */
function toolGrep(args: Record<string, unknown>, root: string): string {
  const { re, error } = grepPattern(args.pattern)
  if (error || !re) return error ?? "error: pattern is required"
  const repoRoot = canonicalRoot(root)
  const tracked = trackedRepoFiles(root)
  if (tracked === null) {
    return "error: repository tools require a git worktree with a readable HEAD"
  }
  const files = allowedRepoFiles(repoRoot, tracked).filter((rel) => {
    const base = rel.split("/").pop() ?? rel
    return matchesGlob(base, args.glob) || matchesGlob(rel, args.glob)
  })
  const result = grepWithTimeout(files, re, repoRoot)
  if (typeof result === "string") return result
  const sections: string[] = []
  if (result.hits.length > 0) sections.push(result.hits.join("\n"))
  if (result.skipped.length > 0) {
    const shown = result.skipped.slice(0, 10).join("; ")
    const more = result.skipped.length > 10 ? `; ... (+${result.skipped.length - 10} more)` : ""
    const budget = result.exhausted ? " (byte budget exhausted)" : ""
    sections.push(`warning: grep incomplete — skipped ${result.skipped.length} file(s)${budget}: ${shown}${more}`)
  }
  return sections.length > 0 ? sections.join("\n") : "no matches"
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
  if (isSensitiveRel(relDir)) return `error: ${String(args.dir)} is a sensitive path`
  const tracked = trackedRepoFiles(root)
  if (tracked === null) {
    return "error: repository tools require a git worktree with a readable HEAD"
  }
  const out: string[] = []
  for (const rel of allowedRepoFiles(repoRoot, tracked)) {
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
