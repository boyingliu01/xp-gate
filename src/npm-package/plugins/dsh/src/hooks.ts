/**
 * DSH-native hooks: the delphi-review guard and the save-time principles check.
 *
 * @test REQ-DSH-015 sprint-phase writes are gated the way the IDE plugin gates them
 * @intent Port the Claude Code guard and save-check to DSH's own pre/post-execute
 *         seams, keeping the degrade rules that made them safe there.
 * @covers AC-DSH-015-01
 *
 * Degrade semantics are copied from plugins/claude-code/bin/delphi-review-guard.sh,
 * which has been in use long enough to have settled them:
 *
 *   no .sprint-state   -> ALLOW  (not a sprint project; gating it would punish every
 *                                 ordinary repo that installed the plugin)
 *   state, no verdict  -> DENY   (sprint is open, review not done)
 *   verdict != APPROVED-> DENY   (reason names the actual verdict)
 *   APPROVED           -> ALLOW
 *
 * The guard only ever inspects state. It must not throw: a throw inside pre-execute
 * aborts the tool call, which is a worse failure than letting an edit through.
 */

import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

/**
 * Tools the sprint guard must never block. Everything else is gated.
 *
 * This is an ALLOWLIST on purpose. The guard used to name the write tools
 * instead (`write`, `edit`, `str_replace_editor`), which let `bash` through —
 * one shell command writes a file, so the guard was bypassable by the very tool
 * a model reaches for first. A write-blacklist loses again on every new
 * file-touching tool; an allowlist loses only by being too strict, which
 * surfaces as an over-eager denial rather than a silent hole.
 *
 * Membership is NOT "cannot write" — it is "cannot be used to sidestep this
 * guard". Two groups qualify:
 *
 *  1. Tools that cannot modify a file at all (read, grep, todo_write, ...).
 *  2. Tools that ARE the guard's exit. `delphi-review` runs the review this
 *     guard waits for, and `sprint`/`phase-transition` update the sprint state
 *     that carries the verdict. Gating them is a deadlock: the only way to
 *     satisfy the guard is to call a tool the guard rejects. Observed in
 *     practice — a repository with `.sprint-state/` but no verdict could not
 *     run `delphi-review` (or anything else) again, and had to be unblocked by
 *     hand-editing the state directory outside the session.
 *
 * Exempting `delphi-review` does not open a hole. It does not accept a caller-
 * supplied verdict; it runs the three seats and derives one. The gate still
 * stands between a model and the code until that review actually returns
 * APPROVED, which is the behaviour it was built to enforce.
 */
/**
 * The exemption list, before validation.
 *
 * An entry here means "this tool cannot modify the workspace, so the design-review
 * guard has nothing to say about it". Everything else is treated as writable.
 */
/** ASCII delta from uppercase to lowercase, and the directory walk bound. */
const ASCII_LOWER_DELTA = 32;
const MAX_DIR_WALK_DEPTH = 64;

const RAW_UNGATED: readonly string[] = [
  "read",
  "read_image",
  "grep",
  "glob",
  "todo_write",
  "ask_user_question",
  "list_agents",
  "present",
  // XP-Gate's report tools only read: `xp-gate check/principles/arch` report to
  // stdout, and the one file they ever write is a temp file list under the OS
  // temp directory (gate-runner's --all path), never the workspace.
  "gate-check",
  "gate-principles",
  "gate-arch",
  // The guard's own exit. See the block comment above: without these the guard
  // cannot be satisfied in a sprint that has state but no recorded verdict.
  "delphi-review",
  "sprint",
  // #915: a skill LOAD is not a code change, and MCP tooling reports on
  // external services the guard has no opinion about. Denying them widened a
  // design-review guard into "the session is unusable": the escape hatch a
  // caught operator reaches for first is the one this list must not close.
  // The `bash` hole stays closed, because `bash` is not on this list and the
  // "unrecognised means writable" rule still applies to it.
  "skill",
  "mcp_connector_status",
]

/**
 * Sentinel for any input that is not a string.
 *
 * Contains a NUL, so no tool can be named it, and `assertCanonical` refuses any
 * registry entry equal to it. Under I1 that makes every non-string input gated.
 */
const SENTINEL = "\u0000unrecognised"

/**
 * Refuse a registry entry that is not already canonical.
 *
 * #915 R0: "safe by construction" is only true if the construction is checked.
 * An entry with a capital, a namespace separator, or a duplicate would silently
 * widen what the guard exempts -- exactly the class of bug revision 1 of the
 * design shipped. Failing at MODULE LOAD turns a subtle runtime hole into a
 * startup error that no test can miss.
 *
 * @param name the entry as written
 * @returns the same entry, when it is already canonical
 */
function assertCanonical(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("ungated entry must be a non-empty string")
  if (name !== name.trim()) throw new Error(`ungated entry has surrounding whitespace: ${JSON.stringify(name)}`)
  if (name !== name.toLowerCase()) throw new Error(`ungated entry must be lower-case: ${name}`)
  if (name.includes("/")) throw new Error(`ungated entry must not be namespaced: ${name}`)
  if (name === SENTINEL) throw new Error("ungated entry must not be the non-string sentinel")
  return name
}

/**
 * The canonical exemption registry: validated, frozen, sorted, de-duplicated.
 *
 * Sorted and de-duplicated so {@link ungatedToolNames} can return it directly
 * without a second copy that could drift.
 */
const UNGATED_TOOLS: readonly string[] = Object.freeze(
  [...new Set(RAW_UNGATED.map(assertCanonical))].sort(),
)

/**
 * Fold a tool name to its canonical form. The ONLY normaliser.
 *
 * ASCII-only on purpose. `String#toLowerCase()` is locale-sensitive for a few
 * code points (the Turkish dotless i), while I2 is stated in ASCII terms -- if
 * the fold were locale-dependent the invariant and the code would disagree, which
 * is exactly the mistake revision 3 made with I3.
 *
 * A non-string returns {@link SENTINEL} rather than being coerced: `String(["bash"])`
 * is `"bash"`, and that coercion was revision 1's bypass.
 *
 * @param name the tool name as the host reported it
 * @returns the canonical form, or the sentinel for a non-string
 */
function canonical(name: unknown): string {
  if (typeof name !== "string") return SENTINEL
  return name
    .replace(/^[\u0020\u0009]+|[\u0020\u0009]+$/g, "")
    .replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + ASCII_LOWER_DELTA))
}

/**
 * The effective exemption set, as data.
 *
 * For `xp-gate doctor` and for diagnosis: a user who was denied cannot otherwise
 * tell whether their tool was exempted, misspelled, or never reached the guard.
 * Deliberately NOT inlined in denial messages -- see the design's D2.
 *
 * @returns the frozen canonical registry
 */
export function ungatedToolNames(): readonly string[] {
  // A COPY, not the array itself. `Object.freeze` stops a write in strict mode,
  // but a caller that casts (`as string[]`) or runs in a sloppy-mode consumer
  // would still be pushing into the very list the guard reads -- and a widened
  // exemption list is a security change. A copy cannot be reached that way.
  return [...UNGATED_TOOLS]
}

/** Where Sprint Flow records the review verdict. */
const SPRINT_STATE_DIR = ".sprint-state"
const VERDICT_FILE = "delphi-reviewed.json"
const STATE_FILE = "sprint-state.json"
/** Field in sprint-state.json naming the session that owns this sprint. */
const GUARD_OWNER_FIELD = "guard_owner_session_id"
/** Repository/worktree boundary marker used to stop the state walk. */
const GIT_MARKER = ".git"
/** Plain-text document extensions that may be written before the review. */
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".adoc",
])
/** Canonical state dirs whose failed revocation must remain closed in this process. */
const revokedRoots = new Set<string>()
/** Persistent marker written when a sprint's verdict cannot be revoked. */
const REVOKED_MARKER = "delphi-review-revoked"

/**
 * #994: the session id that owns a sprint, or undefined.
 *
 * A sprint created by session A must not jail an unrelated session B that merely
 * shares the same directory. Backward compatible: a sprint state with no owner
 * field has no claimed owner, so the guard applies as before (the safe side).
 */
function sprintOwner(root: string): string | undefined {
  const file = join(root, SPRINT_STATE_DIR, STATE_FILE)
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    const owner = parsed[GUARD_OWNER_FIELD]
    return typeof owner === "string" && owner.length > 0 ? owner : undefined
  } catch {
    return undefined
  }
}

/** Denial the guard returns; shape matches DSH's PreToolDecision deny variant. */
export interface GuardDenial {
  readonly kind: "deny"
  readonly reason: string
}

/** Where a tool call is aimed, when it names a file. */
export interface GuardTarget {
  /** Absolute or cwd-relative path of the file being written. */
  readonly path?: string
}

/**
 * The filesystem root that should be judged for this call.
 *
 * `.sprint-state/` is gitignored, so EVERY worktree carries its own copy and every
 * sprint runs its review inside its own worktree. Judging by the session cwd
 * instead has two consequences, both measured against a real session:
 *
 *  - sprints jail each other: one worktree's REQUEST_CHANGES blocked writes into a
 *    DIFFERENT worktree that had already reached APPROVED, so only one sprint could
 *    be unblocked at a time;
 *  - an APPROVED verdict leaks: a session opened in an approved worktree would
 *    authorise writes into any other checkout on disk.
 *
 * So the target file decides when there is one. Tools that name no file (`bash`)
 * keep the session cwd, which is the only root they can honestly be attributed to.
 */
function guardRoot(cwd: string, target?: GuardTarget): string {
  const absolute = absoluteTargetPath(cwd, target)
  if (absolute === undefined) return cwd
  return findWorktreeRoot(dirname(absolute)) ?? resolveWorktreeRoot(cwd)
}

/**
 * Absolute target path for a tool call. `root` is the session/caller cwd the
 * relative `file_path`/`path` argument is resolved against.
 */
function absoluteTargetPath(root: string, target?: GuardTarget): string | undefined {
  if (target?.path === undefined) return undefined
  return isAbsolute(target.path) ? target.path : resolve(root, target.path)
}

/**
 * Walk up from `start` to the nearest directory holding `.sprint-state` or a
 * repository/worktree boundary (`.git`), and report that directory.
 *
 * Stopping at the first `.sprint-state` is what keeps two worktrees apart: each has
 * its own, so the walk finds the closest one rather than a parent checkout's.
 * Stopping at `.git` is the other half: a worktree with no state of its own must
 * not inherit an ancestor checkout's guard. `.agents/worktrees/*` are nested under
 * the main checkout, so an unbounded walk finds the parent's `.sprint-state`.
 */
function findWorktreeRoot(start: string): string | undefined {
  let dir = start
  // Bounded: a malformed tree must not spin, and a real path never needs more.
  for (let depth = 0; depth < MAX_DIR_WALK_DEPTH; depth += 1) {
    if (existsSync(join(dir, SPRINT_STATE_DIR))) return dir
    if (existsSync(join(dir, GIT_MARKER))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** The worktree root a cwd sits in, whether or not it has sprint state yet. */
function resolveWorktreeRoot(cwd: string): string {
  return findWorktreeRoot(cwd) ?? cwd
}

/** True when a lexical path ends in a documentation extension. */
function hasDocumentExtension(path: string): boolean {
  const lowered = path.toLowerCase()
  const slash = Math.max(lowered.lastIndexOf("/"), lowered.lastIndexOf("\\"))
  const dot = lowered.lastIndexOf(".")
  if (dot <= slash) return false
  return DOCUMENT_EXTENSIONS.has(lowered.slice(dot))
}

/** True when the path itself is a symlink (including a dangling one). */
function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** True when the file has more than one hard link, so the path can alias another file. */
function hasMultipleHardLinks(path: string): boolean {
  try {
    return lstatSync(path).nlink > 1
  } catch {
    return false
  }
}

/**
 * Resolve symlinks for policy decisions. Undefined means the real target cannot
 * be established (e.g. a dangling symlink), so the caller fails closed.
 */
function resolveForPolicy(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    if (isSymlinkPath(path)) return undefined
    const parent = dirname(path)
    if (parent === path) return undefined
    const realParent = resolveForPolicy(parent)
    if (realParent === undefined) return undefined
    return join(realParent, basename(path))
  }
}

/**
 * Is this a human-readable document rather than code?
 *
 * Both the lexical path and its resolved target must look like a document, so
 * `docs/design.md -> src/impl.ts` is not exempt. Design docs and phase reports
 * are workflow outputs; gating them deadlocks the sprint before its review runs.
 */
function isDocumentationPath(absolutePath: string): boolean {
  const real = resolveForPolicy(absolutePath)
  return (
    real !== undefined &&
    !hasMultipleHardLinks(absolutePath) &&
    !hasMultipleHardLinks(real) &&
    hasDocumentExtension(absolutePath) &&
    hasDocumentExtension(real)
  )
}

/** Lexical check for a path relative to the state directory. */
function isPhaseOutputRelative(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return false
  }
  const parts = rel.split(sep)
  return parts.length > 1 && parts[0] === "phase-outputs"
}

/**
 * Is this file inside `.sprint-state/phase-outputs/`, both lexically and after
 * resolving symlinks? Reports are written before the verdict; the top-level
 * verdict and state files are deliberately NOT exempt.
 */
function isSprintPhaseOutputPath(stateRoot: string, absolutePath: string): boolean {
  const stateDir = join(stateRoot, SPRINT_STATE_DIR)
  const realState = resolveForPolicy(stateDir)
  const realTarget = resolveForPolicy(absolutePath)
  if (realState === undefined || realTarget === undefined) return false
  if (hasMultipleHardLinks(absolutePath) || hasMultipleHardLinks(realTarget)) return false
  return (
    isPhaseOutputRelative(relative(stateDir, absolutePath)) &&
    isPhaseOutputRelative(relative(realState, realTarget))
  )
}

/** Canonical sprint state directory, or undefined when symlinked/outside root. */
function safeStateDir(root: string): string | undefined {
  try {
    const stateDir = join(root, SPRINT_STATE_DIR)
    const stats = lstatSync(stateDir)
    if (!stats.isDirectory() || stats.isSymbolicLink()) return undefined
    const realRoot = realpathSync(root)
    const realState = realpathSync(stateDir)
    return relative(realRoot, realState) === SPRINT_STATE_DIR ? realState : undefined
  } catch {
    return undefined
  }
}

/**
 * Is the verdict entry safe to read/write? Missing is allowed only when asked.
 * Symlinks, hard links, directories and other special files fail closed.
 */
function isSafeVerdictEntry(verdictFile: string, allowMissing: boolean): boolean {
  try {
    const stats = lstatSync(verdictFile)
    return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1
  } catch (error) {
    return allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

type EntryProbe = "present" | "absent" | "unreadable"

/**
 * lstat probe that never collapses an unreadable path into "absent". Any error
 * other than ENOENT is "unreadable" (fail closed for guard and revocation checks).
 */
function probeEntry(path: string): EntryProbe {
  try {
    lstatSync(path)
    return "present"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"
  }
}

/** True only for a real directory, not a symlink or unreadable entry. */
function isRealDirectory(path: string): boolean {
  try {
    const stats = lstatSync(path)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

/** Best-effort cleanup of an atomic-write temp directory. */
function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // Cleanup must not replace the already-decided verdict result.
  }
}

/**
 * Write a verdict atomically without following a symlink or hardlink at the
 * target path. The temp file is created in the validated state directory and
 * renamed over the target; rename replaces the directory entry itself.
 */
function atomicWriteVerdict(stateDir: string, verdictFile: string, record: object): boolean {
  let tmpDir: string | undefined
  try {
    tmpDir = mkdtempSync(join(stateDir, ".verdict-"))
    const tmpFile = join(tmpDir, "delphi-reviewed.json")
    writeFileSync(tmpFile, `${JSON.stringify(record, null, 2)}\n`, "utf8")
    if (!isSafeVerdictEntry(verdictFile, true)) return false
    renameSync(tmpFile, verdictFile)
    return true
  } catch {
    return false
  } finally {
    if (tmpDir !== undefined) removeTree(tmpDir)
  }
}

/** Last-resort per-state-dir marker in the OS temp directory. */
function globalRevocationMarker(stateDir: string): string {
  const digest = createHash("sha256").update(stateDir).digest("hex")
  return join(tmpdir(), `xp-gate-delphi-revoked-${digest}`)
}

/** Marker locations: state dir, worktree .xp-gate (validated by caller), tmp. */
function revocationMarkerPaths(stateDir: string): string[] {
  return [
    join(stateDir, REVOKED_MARKER),
    join(dirname(stateDir), ".xp-gate", REVOKED_MARKER),
    globalRevocationMarker(stateDir),
  ]
}

/** Create a marker without following an existing entry; an existing entry counts. */
function createRevocationMarker(marker: string): boolean {
  const entry = probeEntry(marker)
  if (entry === "present") return true
  if (entry === "unreadable") return false
  try {
    writeFileSync(marker, `${new Date().toISOString()}\n`, { encoding: "utf8", flag: "wx" })
    return true
  } catch {
    return false
  }
}

/** Persist a revocation failure so a later process also refuses the stale verdict. */
function markRevocation(stateDir: string): boolean {
  const [inState, inWorktree, inTmp] = revocationMarkerPaths(stateDir)
  if (createRevocationMarker(inState)) return true
  const xpDir = dirname(inWorktree)
  if (probeEntry(xpDir) === "absent") {
    try {
      mkdirSync(xpDir)
    } catch {
      // fall through to the temp marker
    }
  }
  if (isRealDirectory(xpDir) && createRevocationMarker(inWorktree)) return true
  return createRevocationMarker(inTmp)
}

/** Any persistent or in-process revocation marker blocks the guard. */
function revocationBlocked(stateDir: string): boolean {
  if (revokedRoots.has(stateDir)) return true
  const [inState, inWorktree, inTmp] = revocationMarkerPaths(stateDir)
  if (probeEntry(inState) !== "absent") return true
  const xpDir = dirname(inWorktree)
  const xpEntry = probeEntry(xpDir)
  if (xpEntry === "unreadable") return true
  if (xpEntry === "present") {
    if (!isRealDirectory(xpDir)) return true
    if (probeEntry(inWorktree) !== "absent") return true
  }
  return probeEntry(inTmp) !== "absent"
}

/** Clear one marker; unreadable or unlink failure fails closed. */
function clearMarker(marker: string): boolean {
  const entry = probeEntry(marker)
  if (entry === "absent") return true
  if (entry === "unreadable") return false
  try {
    unlinkSync(marker)
    return true
  } catch {
    return false
  }
}

/** Remove persistent markers after a fresh consensus approval; fail closed on error. */
function clearRevocationMarkers(stateDir: string): boolean {
  const [inState, inWorktree, inTmp] = revocationMarkerPaths(stateDir)
  let cleared = clearMarker(inState)
  const xpDir = dirname(inWorktree)
  const xpEntry = probeEntry(xpDir)
  if (xpEntry === "unreadable") {
    cleared = false
  } else if (xpEntry === "present") {
    if (!isRealDirectory(xpDir) || !clearMarker(inWorktree)) cleared = false
  }
  if (!clearMarker(inTmp)) cleared = false
  return cleared
}

/** The file extensions the principles engine actually covers. */
const CHECKABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".swift",
  ".m",
  ".dart",
  ".sh",
  ".ps1",
])

/**
 * Can this tool modify the workspace? Anything not proven read-only can.
 *
 * Used by the save-time principles check, which must fire only for the tools that
 * actually write a source file — `bash` is excluded here even though the guard
 * gates it, because the check needs a `file_path` argument to inspect.
 */
export function isEditTool(name: string): boolean {
  return name === "write" || name === "edit" || name === "str_replace_editor"
}

/**
 * Must this tool be gated by the sprint review guard?
 *
 * The inverse of {@link UNGATED_TOOLS}: an unrecognised tool is treated as
 * capable of writing, which is what closes the `bash` hole. The name is kept
 * for its call sites even though an exempt tool such as `delphi-review` can
 * write — see {@link UNGATED_TOOLS} for why membership is not "cannot write".
 */
export function mayModifyFiles(name: unknown): boolean {
  // I1: exempt iff the canonical form is a registry entry. Everything else --
  // including every namespaced name (I3) and every non-string (I4) -- is gated.
  return !UNGATED_TOOLS.includes(canonical(name))
}

/**
 * Should a save-time check run for this path?
 *
 * Documents and data files are excluded on purpose: they are a large share of the
 * commits in repositories using xp-gate, and the engine has nothing to say about
 * them. Skipping them removes most of the hook's cost.
 */
export function isCheckablePath(path: string): boolean {
  const lowered = path.toLowerCase()
  const dot = lowered.lastIndexOf(".")
  if (dot < 0) return false
  return CHECKABLE_EXTENSIONS.has(lowered.slice(dot))
}

/**
 * How long a sprint may sit untouched before the guard stands down.
 *
 * A sprint is an active work unit. Two weeks without a state write is not "in
 * progress" -- it is abandoned, or it was a test/demo that nobody cleaned up.
 * The number is deliberately generous: being wrong LOW is harmless (the guard
 * keeps guarding), while being wrong HIGH is the outage #915 reports.
 */
const STALE_SPRINT_DAYS = 14;

/** Milliseconds in one day, for the age arithmetic. */
const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * #994: record the owning session id inside an existing sprint state.
 *
 * Called once, right after a successful `sprint-init`, so only the session that
 * STARTED the sprint is guarded. A merge (not an overwrite) keeps the CLI's own
 * state fields intact. Returns false when there is no state file to claim, in
 * which case the guard behaves as before (owner absent => applies to everyone).
 */
export function claimSprintOwner(root: string, sessionId: string): boolean {
  const file = join(root, SPRINT_STATE_DIR, STATE_FILE)
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    writeFileSync(file, JSON.stringify({ ...parsed, [GUARD_OWNER_FIELD]: sessionId }))
    return true
  } catch {
    return false
  }
}

/** The outcome a Delphi review must have reached before a verdict is recorded. */
interface SprintVerdictOutcome {
  readonly consensus: boolean
  readonly finalRatio: number
  readonly totalRounds: number
}

/**
 * Record an APPROVED sprint verdict after a Delphi review reaches consensus.
 *
 * The guard is the file the review writes only inside this package; no DSH tool
 * wrote it, so a successful review left the sprint permanently gated. Recording
 * from the review outcome closes that loop without making the verdict writable
 * through ordinary file tools. A non-consensus review invalidates any existing
 * APPROVED verdict (unlink, or overwrite with REQUEST_CHANGES when the file is
 * immutable). A failed revocation keeps the root fail-closed in this process and
 * is reported separately from a failed verdict write.
 */
function revokeSprintVerdict(stateDir: string, verdictFile: string): boolean {
  if (!isSafeVerdictEntry(verdictFile, true)) {
    try {
      unlinkSync(verdictFile)
      revokedRoots.delete(stateDir)
      return true
    } catch {
      revokedRoots.add(stateDir)
      markRevocation(stateDir)
      return false
    }
  }
  try {
    unlinkSync(verdictFile)
    revokedRoots.delete(stateDir)
    return true
  } catch {
    const revoked = {
      mode: "design",
      timestamp: new Date().toISOString(),
      verdict: "REQUEST_CHANGES",
      consensus_ratio: 0,
    }
    if (atomicWriteVerdict(stateDir, verdictFile, revoked)) {
      revokedRoots.delete(stateDir)
      return true
    }
    revokedRoots.add(stateDir)
    markRevocation(stateDir)
    return false
  }
}

export function recordSprintVerdict(
  cwd: string,
  outcome: SprintVerdictOutcome,
): "written" | "skipped" | "write-failed" | "invalidated" | "revoke-failed" {
  const root = resolveWorktreeRoot(cwd)
  const rawStateDir = join(root, SPRINT_STATE_DIR)
  const rawProbe = probeEntry(rawStateDir)
  if (rawProbe === "absent") return "skipped"
  if (rawProbe === "unreadable") return outcome.consensus ? "write-failed" : "revoke-failed"
  const stateDir = safeStateDir(root)
  if (stateDir === undefined) {
    return outcome.consensus ? "write-failed" : "revoke-failed"
  }
  const verdictFile = join(stateDir, VERDICT_FILE)
  if (!outcome.consensus) {
    if (probeEntry(verdictFile) === "absent") return "skipped"
    return revokeSprintVerdict(stateDir, verdictFile) ? "invalidated" : "revoke-failed"
  }
  if (!isSafeVerdictEntry(verdictFile, true)) {
    revokedRoots.add(stateDir)
    markRevocation(stateDir)
    return "write-failed"
  }
  const record = {
    mode: "design",
    timestamp: new Date().toISOString(),
    verdict: "APPROVED",
    consensus_ratio: outcome.finalRatio,
    rounds: outcome.totalRounds,
  }
  if (!atomicWriteVerdict(stateDir, verdictFile, record)) {
    revokedRoots.add(stateDir)
    markRevocation(stateDir)
    return "write-failed"
  }
  revokedRoots.delete(stateDir)
  if (!clearRevocationMarkers(stateDir)) {
    revokedRoots.add(stateDir)
    markRevocation(stateDir)
    return "write-failed"
  }
  return "written"
}

/**
 * The action that ALWAYS works, printed with every denial.
 *
 * #915: the old message said only "run delphi-review", which is not always the
 * escape -- and in the reported deadlock nothing at all could be run. A denial
 * that names no workable exit converts a guard into an outage, so the one
 * escape that needs no tools is stated every time.
 */
const ESCAPE_HATCH =
  "To unblock without the review: delete .sprint-state/ (gitignored; it is tool " +
  "state, not project data)."

/**
 * A denial message for the "no verdict" case.
 *
 * Split out so the wording has one home; the escape hatch is part of the
 * contract a reader depends on, not decoration.
 *
 * @param _toolName the refused tool, kept for future per-tool wording
 * @returns the message shown to the caller
 */
function denialReason(_toolName: string): string {
  return (
    "delphi-review has not run for this sprint. Complete the Phase 2 delphi-review " +
    `before modifying code, then retry. ${ESCAPE_HATCH}`
  )
}

/**
 * Age of the sprint state in days, or null when it cannot be measured.
 *
 * Measured from `sprint-state.json`'s mtime rather than a recorded timestamp on
 * purpose: a sprint that only ever wrote `started_at` and then sat idle has no
 * "last touched" field, and the file mtime is the honest answer. Null rather
 * than 0 when unreadable -- an unmeasurable age must not look like a fresh
 * sprint, and it must not look stale either.
 *
 * @param root the directory holding `.sprint-state`
 * @returns age in days, or null
 */
function sprintAgeDays(root: string): number | null {
  const stateFile = join(root, SPRINT_STATE_DIR, "sprint-state.json")
  try {
    return (Date.now() - statSync(stateFile).mtimeMs) / MS_PER_DAY
  } catch {
    return null
  }
}

/**
 * A notice when the guard has stood down for a stale sprint, or "".
 *
 * Advisory, never a denial: the caller prints it so a reader knows the guard is
 * NOT protecting them right now. Silence here would make an abandoned sprint
 * and a protected one look identical from the outside, which is the same
 * "absence of a verdict scored as a pass" shape this file keeps fixing.
 *
 * @param root the directory holding `.sprint-state`
 * @returns a one-line notice, or "" when the sprint is fresh or absent
 */
export function sprintStaleness(root: string): string {
  const age = sprintAgeDays(root)
  if (age === null || age <= STALE_SPRINT_DAYS) return ""
  return (
    `sprint state is stale (${Math.floor(age)} days since it last changed); ` +
    "the design-review guard is NOT enforcing for this sprint"
  )
}

/** Read the recorded verdict, or a reason it cannot be read. */
function readVerdict(root: string): { verdict?: string; unreadable?: string } {
  const file = join(root, SPRINT_STATE_DIR, VERDICT_FILE)
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { verdict?: unknown }
    const verdict = typeof parsed.verdict === "string" ? parsed.verdict : ""
    return { verdict }
  } catch (error) {
    // Corrupt JSON is a real state (a half-written file, a merge conflict). Treat it
    // as "not reviewed" and say why, rather than throwing into the tool pipeline.
    return { unreadable: (error as Error).message }
  }
}

/** Is this path a pre-review workflow artifact (document or phase output)? */
function isPreReviewPath(root: string, stateRoot: string, target?: GuardTarget): boolean {
  const absolute = absoluteTargetPath(root, target)
  if (absolute === undefined) return false
  return isDocumentationPath(absolute) || isSprintPhaseOutputPath(stateRoot, absolute)
}

/** Denial for a missing, unreadable, or non-APPROVED verdict. */
function verdictDenial(stateRoot: string): GuardDenial | undefined {
  const verdictFile = join(stateRoot, SPRINT_STATE_DIR, VERDICT_FILE)
  const entry = probeEntry(verdictFile)
  if (entry === "absent") {
    return { kind: "deny", reason: denialReason("delphiGuardDecision") }
  }
  if (entry === "unreadable") {
    return {
      kind: "deny",
      reason: `${VERDICT_FILE} cannot be inspected; refusing to honor it. Fix permissions and re-run delphi-review.`,
    }
  }
  if (!isSafeVerdictEntry(verdictFile, false)) {
    return {
      kind: "deny",
      reason:
        `${VERDICT_FILE} is not a regular single-link file; refusing to honor a symlink, ` +
        "hardlink, or unsafe entry. Remove it and re-run delphi-review.",
    }
  }
  const { verdict, unreadable } = readVerdict(stateRoot)
  if (unreadable !== undefined) {
    return {
      kind: "deny",
      reason: `${VERDICT_FILE} is not readable as JSON (${unreadable}). Re-run delphi-review.`,
    }
  }
  if (verdict !== "APPROVED") {
    return {
      kind: "deny",
      reason:
        `delphi-review verdict is "${verdict || "(missing)"}", not APPROVED. ` +
        "Address the findings and re-run delphi-review, then retry. " +
        ESCAPE_HATCH,
    }
  }
  return undefined
}

/** Deny when the state directory is unsafe or revocation is still blocking. */
function stateSafetyDenial(stateRoot: string): GuardDenial | undefined {
  const stateDir = safeStateDir(stateRoot)
  if (stateDir === undefined) {
    return {
      kind: "deny",
      reason:
        `${SPRINT_STATE_DIR} is not a real directory inside this worktree; ` +
        "refusing to honor a symlinked or external sprint state.",
    }
  }
  if (revocationBlocked(stateDir)) {
    return {
      kind: "deny",
      reason:
        "delphi-review could not invalidate a prior APPROVED verdict for this sprint. " +
        "The guard is fail-closed; fix .sprint-state/.xp-gate permissions and re-run delphi-review. " +
        ESCAPE_HATCH,
    }
  }
  return undefined
}

/**
 * Decide whether an edit may proceed.
 *
 * Returns undefined to mean "allow" so the caller can `if (denial) return denial`.
 *
 * `target` is what the call is aimed at. When it names a file, that file's worktree
 * decides -- passing the session cwd alone is what let concurrent sprints jail each
 * other; see {@link guardRoot}.
 */
export function delphiGuardDecision(
  root: string,
  toolName: string,
  target?: GuardTarget,
  sessionId?: string,
): GuardDenial | undefined {
  if (!mayModifyFiles(toolName)) return undefined
  const stateRoot = guardRoot(root, target)
  const stateProbe = probeEntry(join(stateRoot, SPRINT_STATE_DIR))
  if (stateProbe === "absent") return undefined
  if (stateProbe === "unreadable") {
    return {
      kind: "deny",
      reason:
        `${SPRINT_STATE_DIR} cannot be inspected; refusing to treat it as absent. ` +
        "Fix permissions and re-run delphi-review.",
    }
  }
  const stateDenial = stateSafetyDenial(stateRoot)
  if (stateDenial !== undefined) return stateDenial
  if (isPreReviewPath(root, stateRoot, target)) return undefined

  // #994: only the session that owns the sprint is jailed. A different session
  // that merely shares the directory must not be blocked by A's sprint state.
  // Owner absent (older sprints / sprints started outside the `sprint` tool) =>
  // guard applies as before; that is the safe side.
  const owner = sprintOwner(stateRoot)
  if (owner !== undefined && sessionId !== undefined && owner !== sessionId) return undefined

  // #915: an abandoned sprint must not seal the project for ever. The guard
  // exists to stop SKIPPING the review; it is not a permanent lock. #865 gave
  // the pre-commit side this same reasoning (a zombie sprint is a SKIP, not a
  // DENY); the session side never learned it, so a sprint paused on `wait_uat`
  // a year ago still jailed every write.
  const age = sprintAgeDays(stateRoot)
  if (age !== null && age > STALE_SPRINT_DAYS) return undefined

  return verdictDenial(stateRoot)
}
