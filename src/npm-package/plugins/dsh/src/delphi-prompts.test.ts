/**
 * @test REQ-DSH-016
 * @intent 锁住 DSH 与 CLI 共用的角色/模式提示词：三席必须是
 *         architecture/technical/security；technical 吸收可行性职责；
 *         design/requirements 才收窄“实现细节”边界，code-walkthrough 保持代码审查范围；
 *         并且三席都被告知可用的只读仓库工具名。
 * @covers AC-DSH-016-01 AC-DSH-016-06
 */
import { describe, expect, it } from "vitest"

import {
  EXPERT_ROLES,
  REVIEW_MODES,
  isReviewMode,
  rolePrompt,
  systemPromptFor,
} from "./delphi-prompts.js"

describe("shared delphi prompts", () => {
  it("names exactly the three current seats and has no feasibility role", () => {
    expect([...EXPERT_ROLES]).toEqual(["architecture", "technical", "security"])
    expect(rolePrompt("feasibility")).not.toContain("可行性")
  })

  it("technical absorbs feasibility duties and security has threat-modeling duties", () => {
    const technical = rolePrompt("technical")
    expect(technical).toMatch(/回滚/)
    expect(technical).toMatch(/依赖/)
    expect(technical).toMatch(/可测试性/)
    const security = rolePrompt("security")
    expect(security).toMatch(/威胁建模/)
    expect(security).toMatch(/信任边界/)
    expect(security).toMatch(/认证/)
    expect(security).toMatch(/授权/)
  })

  it("design and requirements carry the implementation-detail boundary", () => {
    expect(systemPromptFor("architecture", "design")).toMatch(/实现细节层面/)
    expect(systemPromptFor("technical", "requirements")).toMatch(/实现细节层面/)
  })

  it("code-walkthrough retains the explicit non-blocking detail boundary", () => {
    const prompt = systemPromptFor("technical", "code-walkthrough")
    expect(prompt).toMatch(/代码的正确性/)
    expect(prompt).toMatch(/实现细节层面/)
  })

  it("every mode tells the seat the actual read-only tool names", () => {
    for (const mode of REVIEW_MODES) {
      const prompt = systemPromptFor("security", mode)
      for (const tool of ["read_file", "grep", "list_files"]) {
        expect(prompt).toContain(tool)
      }
    }
    expect(isReviewMode("design")).toBe(true)
    expect(isReviewMode("unknown")).toBe(false)
  })

  it("omits repo-tool guidance when tools are not offered", () => {
    expect(systemPromptFor("technical", "design", false)).not.toContain("read_file")
    expect(systemPromptFor("technical", "design", true)).toContain("read_file")
  })
})
