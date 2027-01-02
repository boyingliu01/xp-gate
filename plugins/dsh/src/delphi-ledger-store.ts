/**
 * Persist the finding ledger between separate delphi-review calls.
 *
 * Within one review the ledger already stops a seat re-raising a resolved item.
 * Across calls it did not exist: every retry started from `emptyLedger()`, so a
 * repo that fixed findings and re-ran the walkthrough re-litigated the same
 * findings from scratch (one session called the tool 33 times). The store keeps
 * findings keyed by target tree + mode + reviewed-path set, so an unrelated
 * change set in the same repo cannot inherit another review's blockers.
 *
 * @test REQ-DSH-016
 * @intent 跨 delphi-review 调用保留 finding 台账，避免每次重跑从头发现/争论同一批问题。
 * @covers AC-DSH-016-03
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { Finding } from "./delphi-finding.js"
import type { ReviewMode } from "./delphi-prompts.js"

/** What identifies one review's ledger across invocations. */
export interface LedgerScope {
  readonly targetDir: string
  readonly mode: ReviewMode
  readonly reviewedPaths?: readonly string[]
}

interface StoredScope {
  readonly mode: ReviewMode
  readonly reviewedPaths: readonly string[]
  readonly findings: readonly Finding[]
  readonly updatedAt: string
}

interface StoreFile {
  readonly version: number
  readonly ledgers: Record<string, StoredScope>
}

const STORE_VERSION = 1
const STORE_FILE = join(".xp-gate", "delphi-ledger.json")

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
    .update(`${scope.mode}\n${normalizedPaths(scope).join("\n")}`)
    .digest("hex")
    .slice(0, 16)
}

function emptyStore(): StoreFile {
  return { version: STORE_VERSION, ledgers: {} }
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
    && typeof candidate.location === "string"
    && typeof candidate.fix === "string"
    && Array.isArray(candidate.keywords)
    && candidate.keywords.every((keyword) => typeof keyword === "string")
    && typeof candidate.status === "string"
    && ["open", "resolved", "disproved"].includes(candidate.status)
    && typeof candidate.statusChangedAtRound === "number"
  )
}

function readStore(targetDir: string): StoreFile {
  try {
    const raw = JSON.parse(readFileSync(join(targetDir, STORE_FILE), "utf8")) as Partial<StoreFile>
    if (raw.version !== STORE_VERSION || typeof raw.ledgers !== "object" || raw.ledgers === null) {
      return emptyStore()
    }
    return { version: STORE_VERSION, ledgers: raw.ledgers as Record<string, StoredScope> }
  } catch {
    return emptyStore()
  }
}

/** The findings saved for this scope, or an empty list when none are readable. */
export function loadReviewLedger(scope: LedgerScope): Finding[] {
  const entry = readStore(scope.targetDir).ledgers[scopeKey(scope)]
  if (!entry || !Array.isArray(entry.findings)) return []
  return entry.findings.filter(isFinding)
}

/**
 * Save this review's ledger, best-effort.
 *
 * A failed state write must never fail the review itself, so errors are swallowed
 * after the atomic temp-file move attempt.
 */
export function saveReviewLedger(scope: LedgerScope, findings: readonly Finding[]): void {
  try {
    const store = readStore(scope.targetDir)
    store.ledgers[scopeKey(scope)] = {
      mode: scope.mode,
      reviewedPaths: normalizedPaths(scope),
      findings,
      updatedAt: new Date().toISOString(),
    }
    const target = join(scope.targetDir, STORE_FILE)
    mkdirSync(join(scope.targetDir, ".xp-gate"), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, "utf8")
    renameSync(temporary, target)
  } catch {
    // Best-effort: the review result is unaffected if state cannot be written.
  }
}
