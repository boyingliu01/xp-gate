/**
 * Persist the finding ledger between separate delphi-review calls.
 *
 * Within one review the ledger already stops a seat re-raising a resolved item.
 * Across calls it did not exist: every retry started from `emptyLedger()`, so a
 * repo that fixed findings and re-ran the walkthrough re-litigated the same
 * findings from scratch (one session called the tool 33 times). The store keeps
 * findings keyed by target tree + mode + reviewed-path set + HEAD + panel, so an
 * unrelated change set, commit, or seat configuration cannot inherit another
 * review's blockers. Each scope gets its own file, avoiding lost updates between
 * concurrent reviews on different scopes.
 *
 * @test REQ-DSH-016
 * @intent 跨 delphi-review 调用保留 finding 台账，避免每次重跑从头发现/争论同一批问题；
 *         损坏/越界/越出 reviewedPaths 的持久化条目一律忽略。
 * @covers AC-DSH-016-03
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { normalizeLocation } from "./delphi-finding.js"
import type { Finding } from "./delphi-finding.js"
import { EXPERT_ROLES } from "./delphi-prompts.js"
import type { ReviewMode } from "./delphi-prompts.js"

/** What identifies one review's ledger across invocations. */
export interface LedgerScope {
  readonly targetDir: string
  readonly mode: ReviewMode
  readonly reviewedPaths?: readonly string[]
  /** HEAD the review saw; a changed commit must not inherit another scope's entries. */
  readonly head?: string
  /** Seat roles/models/threshold actually used; a reconfigured panel is a new scope. */
  readonly panel?: string
}

interface StoredScope {
  readonly version: number
  readonly mode: ReviewMode
  readonly reviewedPaths: readonly string[]
  readonly head: string
  readonly panel: string
  readonly findings: readonly Finding[]
  readonly updatedAt: string
}

const STORE_VERSION = 1
const STORE_DIR = join(".xp-gate", "delphi-ledgers")
const SEAT_ROLES = new Set<string>(EXPERT_ROLES)

/** The changed-path set, normalized so order and whitespace cannot change identity. */
function normalizedPaths(scope: LedgerScope): string[] {
  return [...(scope.reviewedPaths ?? [])]
    .map((path) => path.trim())
    .filter((path) => path !== "")
    .sort()
}

/** Stable, filesystem-safe key for one review scope. */
export function scopeKey(scope: LedgerScope): string {
  return createHash("sha256")
    .update(`${scope.mode}\n${normalizedPaths(scope).join("\n")}\n${scope.head ?? ""}\n${scope.panel ?? ""}`)
    .digest("hex")
    .slice(0, 16)
}

function isSingleLine(value: string): boolean {
  return !/[\r\n]/.test(value)
}

function isRaisedBy(value: unknown): boolean {
  return value === undefined
    || (Array.isArray(value) && value.every((role) => typeof role === "string" && SEAT_ROLES.has(role)))
}

function isFinding(value: unknown): value is Finding {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === "string"
    && typeof candidate.seat === "string"
    && typeof candidate.severity === "string"
    && ["critical", "major", "minor"].includes(candidate.severity)
    && typeof candidate.title === "string"
    && isSingleLine(candidate.title)
    && typeof candidate.location === "string"
    && isSingleLine(candidate.location)
    && typeof candidate.fix === "string"
    && isSingleLine(candidate.fix)
    && Array.isArray(candidate.keywords)
    && candidate.keywords.every((keyword) => typeof keyword === "string")
    && typeof candidate.status === "string"
    && ["open", "resolved", "disproved"].includes(candidate.status)
    && typeof candidate.statusChangedAtRound === "number"
    && isRaisedBy(candidate.raisedBy)
    && (candidate.candidateOf === undefined || typeof candidate.candidateOf === "string")
  )
}

function scopeFile(scope: LedgerScope): string {
  return join(scope.targetDir, STORE_DIR, `${scopeKey(scope)}.json`)
}

function readStoredScope(scope: LedgerScope): StoredScope | null {
  try {
    const raw = JSON.parse(readFileSync(scopeFile(scope), "utf8")) as Partial<StoredScope>
    if (raw.version !== STORE_VERSION || !Array.isArray(raw.findings)) return null
    return raw as StoredScope
  } catch {
    return null
  }
}

/**
 * The findings saved for this scope, or an empty list when none are readable.
 *
 * Entries whose location falls outside this scope's reviewed paths are dropped:
 * a persisted file is untrusted input and must not steer seats to other files.
 */
export function loadReviewLedger(scope: LedgerScope): Finding[] {
  const stored = readStoredScope(scope)
  if (stored === null) return []
  const paths = normalizedPaths(scope)
  const allowed = paths.length > 0 ? new Set(paths.map(normalizeLocation)) : null
  return stored.findings
    .filter(isFinding)
    .filter((finding) => allowed === null || allowed.has(normalizeLocation(finding.location)))
}

/**
 * Save this review's ledger, best-effort, to a per-scope file.
 *
 * A failed state write must never fail the review itself, so errors are swallowed
 * after the atomic temp-file move attempt.
 */
export function saveReviewLedger(scope: LedgerScope, findings: readonly Finding[]): void {
  try {
    const target = scopeFile(scope)
    mkdirSync(join(scope.targetDir, STORE_DIR), { recursive: true })
    const payload: StoredScope = {
      version: STORE_VERSION,
      mode: scope.mode,
      reviewedPaths: normalizedPaths(scope),
      head: scope.head ?? "",
      panel: scope.panel ?? "",
      findings,
      updatedAt: new Date().toISOString(),
    }
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    renameSync(temporary, target)
  } catch {
    // Best-effort: the review result is unaffected if state cannot be written.
  }
}
