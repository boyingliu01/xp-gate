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
 * @covers AC-DSH-016-03 AC-DSH-016-06
 */

const path = require('node:path');
const { SYSTEM_PROMPTS, MODE_FOCUS_PROMPTS, REPO_TOOL_GUIDANCE, toolGuidance } = require('../delphi-prompts.cjs');
const { runRepoTool } = require('../delphi-repo-tools.cjs');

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

  it('all three modes inject the read-only tools; unknown mode does not', () => {
    // Requirements and security reviews also verify existing behavior,
    // contracts and auth/trust paths against the repository.
    expect(toolGuidance('requirements')).toContain('read_file');
    expect(toolGuidance('code-walkthrough')).toContain('read_file');
    expect(toolGuidance('design')).toContain('read_file');
    expect(toolGuidance('something-else')).toBe('');
  });

  it('roles are architecture/technical/security; technical absorbs feasibility, security owns threat modeling', () => {
    expect(Object.keys(SYSTEM_PROMPTS)).toEqual(['architecture', 'technical', 'security']);
    expect(SYSTEM_PROMPTS).not.toHaveProperty('feasibility');
    expect(SYSTEM_PROMPTS.technical).toMatch(/回滚/);
    expect(SYSTEM_PROMPTS.technical).toMatch(/依赖/);
    expect(SYSTEM_PROMPTS.security).toMatch(/威胁建模/);
    expect(SYSTEM_PROMPTS.security).toMatch(/信任边界/);
  });

  it('detail scope boundary lives in design/requirements, not code-walkthrough', () => {
    expect(MODE_FOCUS_PROMPTS.design).toContain('实现细节层面');
    expect(MODE_FOCUS_PROMPTS.requirements).toContain('实现细节层面');
    expect(MODE_FOCUS_PROMPTS['code-walkthrough']).not.toContain('实现细节层面');
    expect(MODE_FOCUS_PROMPTS['code-walkthrough']).toContain('代码的正确性');
  });
});

describe('read_file line range (batch 24)', () => {
  it('AC-CCN-BATCH24: honours start_line/end_line and clamps to the file', () => {
    const root = path.resolve(__dirname, '..', '..');
    const call = (args) => ({ function: { name: 'read_file', arguments: JSON.stringify(args) } });
    const whole = runRepoTool(call({ path: 'scripts/delphi-repo-tools.cjs' }), root);
    const range = runRepoTool(call({ path: 'scripts/delphi-repo-tools.cjs', start_line: 2, end_line: 3 }), root);
    // The 2-line range is a strict subset of the whole file.
    expect(whole).toContain(range);
    expect(range.split('\n')).toHaveLength(2);
    // Clamping: an out-of-range end_line must be bounded to the file length.
    const clamped = runRepoTool(call({ path: 'scripts/delphi-repo-tools.cjs', start_line: 1, end_line: 99999 }), root);
    expect(clamped).toBe(whole);
  });
});

describe('grep/list tools (batch 25)', () => {
  it('AC-CCN-BATCH25: grep reports an invalid regex and honours the glob', () => {
    const root = path.resolve(__dirname, '..', '..');
    const call = (args) => ({ function: { name: 'grep', arguments: JSON.stringify(args) } });
    const invalid = runRepoTool(call({ pattern: '[' }), root);
    expect(invalid).toContain('invalid regular expression');
    const noPattern = runRepoTool(call({}), root);
    expect(noPattern).toBe('error: pattern is required');
    const list = (args) => ({ function: { name: 'list_files', arguments: JSON.stringify(args) } });
    const listed = runRepoTool(list({ dir: 'scripts', glob: 'delphi-repo-tools.cjs' }), root);
    expect(listed).toContain('delphi-repo-tools.cjs');
    // Negative case: a glob that matches nothing must filter everything out.
    const none = runRepoTool(list({ dir: 'scripts', glob: 'no-such-file-xyz.cjs' }), root);
    expect(none).toBe('no files');
  });
});
