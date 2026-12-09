/**
 * @test REQ-DSH-012 delphi-review 的证据必须写到**被评审的那个工作树**里
 * @intent Gate MW 在当前推送目录里找 `.code-walkthrough-result.json`。原先的取证路径是
 *         `join(cwd, EVIDENCE_FILE)`，而 `cwd` 取自 `session.header.cwd` —— DSH 把会话 cwd
 *         作为**创建时快照的会话元数据**保存，之后再 `cd` 也不会变。
 *
 *         于是出现这个形态：agent 在 worktree 里切换工作目录、跑完 3/3 APPROVED 的走查，
 *         证据却写到会话起始目录（通常是主工作区）并按**主工作区的 head/branch** 填充字段，
 *         推送时 Gate MW 报 `branch does not match the current branch`——评审是真的，
 *         文件却因为**位置和内容都指向另一个树**而不可用。
 *
 *         这正是本项目最忌讳的一类失败：不是"没做"，而是"做了但落到别处"，
 *         从产物上 indistinguishable from 没做。
 * @covers AC-DSH-012-04
 */

import { describe, expect, it } from "vitest"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveEvidenceDir } from "./evidence-target.js"

describe("resolveEvidenceDir：证据写入目录必须可显式指定", () => {
  it("未指定时回落到会话 cwd（保持既有行为）", () => {
    expect(resolveEvidenceDir(undefined, "/repo/main")).toBe("/repo/main")
  })

  it("指定相对路径时相对会话 cwd 解析", () => {
    const base = mkdtempSync(join(tmpdir(), "evidence-rel-"))
    try {
      const worktree = join(base, ".agents", "worktrees", "sprint-1")
      mkdirSync(worktree, { recursive: true })
      expect(resolveEvidenceDir(".agents/worktrees/sprint-1", base)).toBe(worktree)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("指定绝对路径时原样使用——worktree 在仓库之外的场景", () => {
    const worktree = mkdtempSync(join(tmpdir(), "evidence-abs-"))
    try {
      expect(resolveEvidenceDir(worktree, "/repo/main")).toBe(worktree)
    } finally {
      rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("空串等同于未指定，不能解析成 cwd 本身以外的东西", () => {
    expect(resolveEvidenceDir("", "/repo/main")).toBe("/repo/main")
    expect(resolveEvidenceDir("   ", "/repo/main")).toBe("/repo/main")
  })

  it("指向不存在的目录时抛错，而不是静默写到一个新地方", () => {
    // 静默创建目录会让"写错位置"继续不可见：证据落在空目录里，推送照样被拦，
    // 而错误现场已被改造成一个看起来正常的目录。
    expect(() => resolveEvidenceDir("/definitely/not/here/xyz", "/repo/main")).toThrow(/does not exist/)
  })

  it("目录存在但不可穿越时抛可操作的错误，而不是裸系统错误", () => {
    // `throwIfNoEntry: false` 只吞 ENOENT。父目录无执行权限时 statSync 会抛
    // EACCES（实测），调用方拿到的是一条系统错误，而下面那几个检查存在的意义
    // 正是给出可操作的说明——两种情形都是"这个目录我用不了"，就该用同一种话说。
    const root = mkdtempSync(join(tmpdir(), "evidence-target-eacces-"))
    const child = join(root, "child")
    try {
      mkdirSync(child)
      chmodSync(root, 0o000)
      expect(() => resolveEvidenceDir("child", root)).toThrow(/not accessible \(EACCES\)/)
    } finally {
      chmodSync(root, 0o755)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("指向文件而非目录时抛错", () => {
    const dir = mkdtempSync(join(tmpdir(), "evidence-target-"))
    try {
      const file = join(dir, "not-a-dir")
      writeFileSync(file, "x")
      expect(existsSync(file)).toBe(true)
      expect(() => resolveEvidenceDir(file, dir)).toThrow(/not a directory/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
