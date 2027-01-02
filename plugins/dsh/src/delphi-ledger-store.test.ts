import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { loadReviewLedger, saveReviewLedger, scopeKey } from "./delphi-ledger-store.js"
import type { Finding } from "./delphi-finding.js"

/**
 * @test REQ-DSH-016
 * @intent 未关闭的 finding 必须跨 delphi-review 调用存活：否则每次重跑都从空台账
 *         开始，同一批问题会被重新发现、重新编号、重新争论。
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

describe("delphi ledger store", () => {
  it("round-trips findings for the same mode and reviewed paths", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/b.ts", "src/a.ts"] }
    saveReviewLedger(scope, [finding])

    expect(loadReviewLedger(scope)).toEqual([finding])
    expect(loadReviewLedger({ ...scope, reviewedPaths: ["src/a.ts", "src/b.ts"] })).toEqual([finding])
  })

  it("does not leak findings into a different mode or a different change set", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts"] }
    saveReviewLedger(scope, [finding])

    expect(loadReviewLedger({ ...scope, mode: "design" })).toEqual([])
    expect(loadReviewLedger({ ...scope, reviewedPaths: ["src/other.ts"] })).toEqual([])
  })

  it("returns an empty ledger when the state file is missing or corrupt", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "design" as const }
    expect(loadReviewLedger(scope)).toEqual([])

    mkdirSync(join(dir, ".xp-gate"), { recursive: true })
    writeFileSync(join(dir, ".xp-gate", "delphi-ledger.json"), "{ not json", "utf8")
    expect(loadReviewLedger(scope)).toEqual([])
  })

  it("keeps status and round history when persisting a closed entry", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts"] }
    const closed: Finding = { ...finding, status: "resolved", statusChangedAtRound: 3 }
    saveReviewLedger(scope, [closed])
    expect(loadReviewLedger(scope)[0]).toMatchObject({ status: "resolved", statusChangedAtRound: 3 })
  })

  it("ignores persisted entries missing required finding fields", () => {
    const dir = tempDir()
    const scope = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts"] }
    saveReviewLedger(scope, [finding])
    const target = join(dir, ".xp-gate", "delphi-ledger.json")
    const raw = JSON.parse(readFileSync(target, "utf8")) as {
      ledgers: Record<string, { findings: unknown[] }>
    }
    const broken = { ...finding }
    delete (broken as { keywords?: unknown }).keywords
    raw.ledgers[scopeKey(scope)].findings = [broken]
    writeFileSync(target, JSON.stringify(raw), "utf8")
    expect(loadReviewLedger(scope)).toEqual([])
  })

  it("stores each scope under its own key in one state file", () => {
    const dir = tempDir()
    const a = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/a.ts"] }
    const b = { targetDir: dir, mode: "code-walkthrough" as const, reviewedPaths: ["src/b.ts"] }
    saveReviewLedger(a, [finding])
    saveReviewLedger(b, [{ ...finding, id: "SC-01" }])
    const raw = JSON.parse(readFileSync(join(dir, ".xp-gate", "delphi-ledger.json"), "utf8")) as {
      ledgers: Record<string, { findings: Finding[] }>
    }
    expect(scopeKey(a)).not.toBe(scopeKey(b))
    expect(raw.ledgers[scopeKey(a)].findings.map((f) => f.id)).toEqual(["TC-01"])
    expect(raw.ledgers[scopeKey(b)].findings.map((f) => f.id)).toEqual(["SC-01"])
  })
})
