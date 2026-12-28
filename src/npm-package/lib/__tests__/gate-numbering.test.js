/**
 * @test REQ-686
 * @intent 验证 CLI 的门禁编号与钩子一致——钩子把 9 号门叫 Build integrity、
 *         10 号门叫 SAST，而 CLI 注册表把两者对调了；用户按报错提示单跑对应门
 *         会跑到另一道门上去（#677）
 * @covers AC-686-01, AC-686-02, AC-686-03
 *
 * 为什么必须直接断言注册表：这个错误的表现是「跑起来了、报告绿了」。
 * `xp-gate check --gates 9` 在编号错位时不会报错，它跑的是 semgrep 并如实报告
 * semgrep 的结果——只有拿它和钩子里的门名对照才能看出跑错了门。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { GATE_REGISTRY, resolveAlias } = require('../gate-runner');

const REPO_ROOT = path.join(__dirname, '../../../..');

/**
 * Concatenate every file that participates in the pre-commit gate chain: the
 * entry point, the ordered driver, and one body per gate.
 *
 * #798 moved each gate's banner and logic out of pre-commit into
 * gate-entries/. Assertions about gate NAMES must therefore read the whole
 * chain, or they pass while the names moved to a file nothing sources.
 * @returns {string} the chain's source text, newline-joined
 */
function readGateChain() {
  try {
    const parts = [fs.readFileSync(path.join(REPO_ROOT, 'githooks/pre-commit'), 'utf8')];
    const driver = path.join(REPO_ROOT, 'githooks/gate-driver.sh');
    if (fs.existsSync(driver)) parts.push(fs.readFileSync(driver, 'utf8'));
    const entriesDir = path.join(REPO_ROOT, 'githooks/gate-entries');
    if (fs.existsSync(entriesDir)) {
      for (const f of fs.readdirSync(entriesDir).sort()) {
        if (f.endsWith('.sh')) parts.push(fs.readFileSync(path.join(entriesDir, f), 'utf8'));
      }
    }
    return parts.join('\n');
  } catch (err) {
    throw new Error(`cannot read the gate chain: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('gate numbering matches the hook (#677)', () => {
  it('AC-686-01: gate 9 is Build Integrity and gate 10 is SAST Security', () => {
    expect(GATE_REGISTRY['9'].name).toBe('Build Integrity');
    expect(GATE_REGISTRY['10'].name).toBe('SAST Security');
  });

  it('AC-686-02: the hook agrees — its own output names 9 as Build integrity', () => {
    // Reads the hook rather than restating the constant: if the hook ever
    // renumbers again, this fails and points at which side moved.
    //
    // #798 moved each gate's banner into its own gate-entries/ file, so the
    // assertion reads the whole chain. It deliberately does NOT assert on
    // pre-commit alone: that would pass while every banner sat in a file no
    // hook sources -- the exact failure #677 was filed about.
    const hook = readGateChain();
    expect(hook).toMatch(/→ Gate 9: Build integrity/);
    // S6: gate 10's banner moved to the TS scenario module (shell twin deleted).
    const sast = fs.readFileSync(path.join(REPO_ROOT, 'src/gates/gate-9.ts'), 'utf8');
    expect(sast).toMatch(/→ Gate 10: Semgrep SAST/);
  });

  it('AC-686-03: aliases resolve to the gate the user meant', () => {
    expect(resolveAlias('sast')).toBe('10');
    expect(resolveAlias('semgrep')).toBe('10');
    expect(resolveAlias('build')).toBe('9');
  });

  it('AC-GATEMANIFEST-05: G-* ids resolve as compatibility aliases', () => {
    expect(resolveAlias('G-VERSION')).toBe('0');
    expect(resolveAlias('G-LINT')).toBe('1');
    expect(resolveAlias('g-ccn')).toBe('3');
    expect(resolveAlias('G-SECRET')).toBe('8');
    expect(resolveAlias('G-BUILD')).toBe('9');
    expect(resolveAlias('G-SAST')).toBe('10');
    // G-TEST and G-COVERAGE share the legacy gate-5 row.
    expect(resolveAlias('G-TEST')).toBe('5');
    expect(resolveAlias('G-COVERAGE')).toBe('5');
    expect(resolveAlias('G-MUTATION')).toBe('M');
    expect(resolveAlias('G-WALKTHROUGH')).toBe('MW');
    const { parseCheckArgs } = require('../check.js');
    expect(parseCheckArgs(['G-CCN', '.'])).toMatchObject({ gateNumber: '3', pathArg: '.' });
    const { getAliases } = require('../gate-runner');
    expect(getAliases('1')).toContain('G-LINT');
    expect(getAliases('5')).toEqual(expect.arrayContaining(['G-TEST', 'G-COVERAGE']));
  });

  it('AC-GATEMANIFEST-02: registry hook flags are derived from the manifest rows', () => {
    const { GATE_MANIFEST } = require('../gate-manifest.js');
    const rows = new Map(GATE_MANIFEST.legacy.registryRows.map((row) => [String(row.number), row]));
    for (const [id, info] of Object.entries(GATE_REGISTRY)) {
      const row = rows.get(String(id));
      expect(row, `registry row for ${id}`).toBeDefined();
      expect(info.prePushOnly, id).toBe(row.hook === 'pre-push');
      expect(info.preCommitOnly, id).toBe(row.hook === 'pre-commit' && typeof info.run !== 'function');
      const primary = (row.gates || []).map((gateId) => GATE_MANIFEST.gates[gateId]).find(Boolean);
      if (primary) {
        expect(info.name, id).toBe(primary.displayName);
        if (primary.description) expect(info.description, id).toBe(primary.description);
        if (primary.aliases) {
          for (const alias of primary.aliases) expect(info.aliases, `${id}:${alias}`).toContain(alias);
        }
      }
    }
  });

  it('AC-686-03: gates 12 and 13 are registered instead of "Unknown gate(s)"', () => {
    // Both block commits in the hook. Answering "Unknown gate" for a gate that just
    // blocked the user is the same category of wrong as running the wrong one.
    expect(GATE_REGISTRY['12'].name).toBe('File Hygiene');
    expect(GATE_REGISTRY['13'].name).toBe('Compiler Strictness');
    // They are registered as hook-only, with a stated reason -- not as runnable
    // stubs that would answer PASS without doing the work.
    expect(GATE_REGISTRY['12'].preCommitOnly).toBe(true);
    expect(GATE_REGISTRY['13'].preCommitOnly).toBe(true);
    expect(GATE_REGISTRY['12'].reason).toBeTruthy();
    expect(GATE_REGISTRY['13'].reason).toBeTruthy();
  });
});

/**
 * @test REQ-CHECK-INVOCATION-SPLIT
 * @intent S6: the mixed preCommitOnly flag is split into hasHandler /
 *         needsHookContext; scenario callers ask those facts instead.
 * @covers AC-CHECKINVOCATIONSPLIT-01 AC-CHECKINVOCATIONSPLIT-02
 */
describe('S6 describeGateInvocation (split the mixed preCommitOnly flag)', () => {
  it('reports hook-context gates as no-handler and direct-handler gates separately', () => {
    const { describeGateInvocation } = require('../gate-runner');
    const hookOnly = describeGateInvocation('1');
    expect(hookOnly).toMatchObject({ hasHandler: false, needsHookContext: true, prePushOnly: false });
    const direct = describeGateInvocation('2');
    expect(direct).toMatchObject({ hasHandler: true, needsHookContext: false, prePushOnly: false });
    expect(describeGateInvocation('M')).toMatchObject({ prePushOnly: true, hasHandler: false });
    expect(describeGateInvocation('nope')).toBeNull();
  });
});
