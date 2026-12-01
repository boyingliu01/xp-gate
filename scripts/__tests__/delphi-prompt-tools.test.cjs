/**
 * @test REQ-DSH-016 席位 prompt 必须告知它可以使用哪些只读工具
 * @intent 只读工具（read_file / grep / list_files）在 5a38938a 上线，但三个角色的
 *         SYSTEM_PROMPTS 从未提及它们，于是"要不要查证"取决于模型自觉。
 *         实测：feasibility 席位在 29 批重构中 0 通过，几乎每次拒绝都是
 *         "代码消失了"，而代码只是移到了批次外的文件。
 *
 *         这里钉住两件事：指引必须出现在最终 system prompt 里；它必须点名
 *         三个工具的**实际名字**——泛泛地说"你可以查代码"不会让模型调用工具。
 *
 *         Uses the global describe/it/expect that `vitest.config.ts` enables
 *         (`globals: true`), matching every other file in this directory: a
 *         `require('node:test')` variant collects as "No test suite found"
 *         under vitest even though `node --test` runs it fine.
 * @covers AC-DSH-016-03
 */

const { SYSTEM_PROMPTS, REPO_TOOL_GUIDANCE, toolGuidance } = require('../delphi-prompts.cjs');

describe('席位 prompt 中的工具指引 (#REQ-DSH-016)', () => {
  it('指引点名三个工具，名字与 REPO_TOOLS 一致', () => {
    for (const tool of ['read_file', 'grep', 'list_files']) {
      expect(
        REPO_TOOL_GUIDANCE.includes(tool),
        `guidance must name the actual tool ${tool}: a model cannot call a tool it was never told about`,
      ).toBe(true);
    }
  });

  it('指引要求先查证再断言，并指向 ADR-0005 的误报历史', () => {
    expect(REPO_TOOL_GUIDANCE).toMatch(/查证/);
    expect(REPO_TOOL_GUIDANCE).toMatch(/0005/);
  });

  it('三个角色的 system prompt 本身不含工具名（指引是独立的、由 runner 追加）', () => {
    // Separate on purpose: the role text is about what to JUDGE, the guidance is
    // about what to DO. Keeping them apart lets the runner decide when tools are
    // available at all (the last tool round withdraws them).
    for (const role of Object.keys(SYSTEM_PROMPTS)) {
      expect(SYSTEM_PROMPTS[role], `${role} should not inline tool names`).not.toMatch(/read_file/);
    }
  });

  it('指引文案足够具体，不是占位符', () => {
    expect(REPO_TOOL_GUIDANCE.length).toBeGreaterThan(100);
  });

  it('只对会读代码的模式注入：requirements 评审不被告知 grep', () => {
    // A requirements review judges what a spec SAYS. Telling that seat to grep
    // before asserting invites it to review the wrong artifact, and spends its
    // prompt budget on guidance it cannot act on.
    expect(toolGuidance('requirements')).toBe('')
    expect(toolGuidance('code-walkthrough')).toContain('read_file')
    expect(toolGuidance('design')).toContain('read_file')
  });

  it('未知模式不注入，而不是默认注入', () => {
    expect(toolGuidance('something-else')).toBe('')
  });
});
