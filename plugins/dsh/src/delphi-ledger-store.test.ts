import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { loadReviewLedger, saveReviewLedger, scopeKey } from "./delphi-ledger-store.js"
import type { Finding } from "./delphi-finding.js"

/**
 * @test REQ-DSH-016
 * @intent 未关闭的 finding 必须跨 delphi-review 调用存活：否则每次重跑都从空台账
 *         开始，同一批问题会被重新发现、重新编号、重新争论。持久化条目只在本
 *         scope 内生效，损坏/越界/字段缺失的条目一律忽略。
 * @covers AC-DSH-016-03
 */

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ds-delphi-ledger-"))
  tempDirs.push(dir)
  return dir
}

const finding: Finding = {
  id: "TC-01",
  seat: "technical",
  severity: "major",
  title: "exit code discarded",
  location: "src/run.ts",
  keywords: ["exit", "code", "discarded"],
  fix: "propagate it",
  status: "open",
  statusChangedAtRound: 1,
  raisedBy: ["technical"],
}

function scopeFile(dir: string, key: string): string {
  return join(dir, ".xp-gate", "delphi-ledgers", `${key}.json`)
}

describe("delphi ledger store", () => {
  it("round-trips findings for the same mode, paths, head, and panel", () => {
    const dir = tempDir()
    const scope = {
      targetDir: dir,
      mode: "code-walkthrough" as const,
      reviewedPaths: ["src/b.ts", "src/run.ts"],
      head: "abc123",
      panel: "architecture:m-a,technical:m-b,security:m-c",
    }
    saveReviewLedger(scope, [finding])

    expect(loadReviewLedger(scope)).toEqual([finding])
    expect(loadReviewLedger({ ...scope, reviewedPaths: ["src/run.ts", "src/b.ts"] })).toEqual([finding])
  })

  it("does not leak findings into a different mode, change set, commit, or panel", () => {
    const dir = tempDir()
    const scope = {
      targetDir: dir,
      mode: "code-walkthrough" as const,
      reviewedPaths: ["src/a.ts"],
      head: "abc123",
      panel: "panel-a",
    }
    saveReviewLedger(scope, [finding])

    expect(loadReviewLedger({ ...scope, mode: "design" })).toEqual([])
    expect(loadReviewLedger({ ...scope, reviewedPaths: ["src/other.ts"] })).toEqual([])
    expect(loadReviewLedger({ ...scope, head: "def456" })).toEqual([])
    expect(loadReviewLedger({ ...scope, panel: "panel-b" })).toEqual([])
  })

  it("returns an empty ledger when the state file is missing or corrupt", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "design" as const, head: "h", panel: "p" }
    expect(loadReviewLedger(scope)).toEqual([])

    mkdirSync(join(dir, ".xp-gate", "delphi-ledgers"), { recursive: true })
    writeFileSync(scopeFile(dir, scopeKey(scope)), "{ not json", "utf8")
    expect(loadReviewLedger(scope)).toEqual([])
  })

  it("keeps status and round history when persisting a closed entry", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts"] }
    const closed: Finding = { ...finding, location: "src/a.ts", status: "resolved", statusChangedAtRound: 3 }
    saveReviewLedger(scope, [closed])
    expect(loadReviewLedger(scope)[0]).toMatchObject({ status: "resolved", statusChangedAtRound: 3 })
  })

  it("ignores persisted entries missing required finding fields", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/run.ts"] }
    saveReviewLedger(scope, [finding])
    const target = scopeFile(dir, scopeKey(scope))
    const raw = JSON.parse(readFileSync(target, "utf8")) as {
      findings: unknown[]
    }
    const broken = { ...finding }
    delete (broken as { keywords?: unknown }).keywords
    raw.findings = [broken]
    writeFileSync(target, JSON.stringify(raw), "utf8")
    expect(loadReviewLedger(scope)).toEqual([])
  })

  it("ignores malformed raisedBy and entries outside the reviewed paths", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/run.ts"] }
    saveReviewLedger(scope, [finding])
    const target = scopeFile(dir, scopeKey(scope))
    const raw = JSON.parse(readFileSync(target, "utf8")) as {
      findings: unknown[]
    }
    raw.findings = [
      { ...finding, raisedBy: null },
      { ...finding, location: "src/secret.ts" },
    ]
    writeFileSync(target, JSON.stringify(raw), "utf8")
    expect(loadReviewLedger(scope)).toEqual([])
  })

  it("stores each scope in its own file, so concurrent scopes cannot overwrite each other", () => {
    const dir = tempDir()
    const a = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts", "src/run.ts"], head: "h1", panel: "p" }
    const b = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/b.ts"], head: "h1", panel: "p" }
    saveReviewLedger(a, [finding])
    saveReviewLedger(b, [{ ...finding, id: "SC-01", location: "src/b.ts" }])
    const files = readdirSync(join(dir, ".xp-gate", "delphi-ledgers"))
    expect(scopeKey(a)).not.toBe(scopeKey(b))
    expect(files.sort()).toEqual([`${scopeKey(a)}.json`, `${scopeKey(b)}.json`].sort())
    expect(loadReviewLedger(a).map((f) => f.id)).toEqual(["TC-01"])
    expect(loadReviewLedger(b).map((f) => f.id)).toEqual(["SC-01"])
  })
})
