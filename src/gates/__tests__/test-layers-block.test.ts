/**
 * Tests for the minimal opt-in blocking mode `xp-gate test-layers --gate --block`
 * (removed from P1 measurement: PASS/BLOCK over changed files only).
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyzeTestLayersBlockReport } from '../test-layers-gate';

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-block-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 'T']);
  git(dir, ['config', 'core.hooksPath', '/dev/null']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'init']);
  return dir;
}

function cliStatus(repo: string, extra: string[]): number {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const bin = path.join(repoRoot, 'src', 'npm-package', 'bin', 'xp-gate.js');
  try {
    execFileSync('node', [bin, 'test-layers', ...extra, '--cwd', repo], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
    });
    return 0;
  } catch (err) {
    const status = (err as { status?: number }).status;
    return typeof status === 'number' ? status : -1;
  }
}

function makeArtifacts(headCommit: string, files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-artifacts-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify({
    version: 1,
    generated_at: new Date().toISOString(),
    head_commit: headCommit,
  }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('test-layers --gate --block (minimal)', () => {
  it('returns PASS with no changed files on a clean repo', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const x = 1;\n' });
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.schema_version).toBe('2.0');
    expect(report.mode).toBe('blocking');
    expect(report.verdict).toBe('PASS');
    expect(report.exit_code).toBe(0);
    expect(report.evaluated_scope).toBe('no changed files');
    expect(report.changed_files).toEqual([]);
  });

  it('blocks a changed unpaired source and attributes it to that file', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const x = 1;\n' });
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const x = 2;\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.exit_code).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'unpaired_source',
      path: 'src/foo.ts',
      attributed_changed_files: ['src/foo.ts'],
    }));
  });

  it('does not block an unchanged historical unpaired source', () => {
    const repo = makeRepo({ 'src/legacy.ts': 'export const legacy = 1;\n', 'README.md': '# hi\n' });
    fs.writeFileSync(path.join(repo, 'README.md'), '# changed\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('PASS');
    expect(report.findings).toEqual([]);
  });

  it('blocks a changed reflection-only test not in the baseline', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n    min_percent: 80\ncoverage:\n  include: [src]\n',
      'coverage/lcov.info': 'SF:src/foo_test.php\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo_test.php'), "\n// changed\n");
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'reflection_only',
      path: 'src/foo_test.php',
    }));
  });

  it('blocks a touched layer below min_percent', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'it("foo", () => {});\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n    min_percent: 80\ncoverage:\n  include: [src]\n',
      'coverage/lcov.info': 'SF:src/foo.test.ts\nDA:1,0\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo.test.ts'), '\n// changed\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'layer_threshold',
      layer: 'unit',
    }));
  });

  it('fails closed with coverage not measured when a touched layer has no coverage', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'it("foo", () => {});\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo.test.ts'), '\n// changed\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'layer_threshold',
      detail: 'coverage not measured',
    }));
  });

  it('attributes a deleted test to its paired source', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'import { foo } from "./foo";\nit("foo", () => { foo; });\n',
    });
    fs.unlinkSync(path.join(repo, 'src/foo.test.ts'));
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'unpaired_source',
      path: 'src/foo.ts',
      attributed_changed_files: ['src/foo.test.ts'],
    }));
  });

  it('includes untracked non-ignored files in the changed set', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const foo = 1;\n' });
    fs.mkdirSync(path.join(repo, 'newdir'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'newdir', 'NOTES.md'), 'notes\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.changed_files).toContain('newdir/NOTES.md');
  });

  it('CLI writes the block report, exits 1 and leaves the measurement report untouched', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const x = 1;\n' });
    fs.mkdirSync(path.join(repo, '.xp-gate'), { recursive: true });
    const measurementFile = path.join(repo, '.xp-gate', 'test-layers-report.json');
    fs.writeFileSync(measurementFile, 'sentinel');
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const x = 2;\n');
    expect(cliStatus(repo, ['--gate', '--block'])).toBe(1);
    const block = JSON.parse(fs.readFileSync(path.join(repo, '.xp-gate', 'test-layers-block-report.json'), 'utf8'));
    expect(block.schema_version).toBe('2.0');
    expect(block.verdict).toBe('BLOCK');
    expect(block.exit_code).toBe(1);
    expect(block.findings.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(measurementFile, 'utf8')).toBe('sentinel');
  });

  it('CLI rejects --block without --gate and removes a stale block report on error', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const x = 1;\n' });
    expect(cliStatus(repo, ['--block'])).toBe(2);
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-block-nongit-'));
    dirs.push(nonGit);
    fs.mkdirSync(path.join(nonGit, '.xp-gate'), { recursive: true });
    fs.writeFileSync(path.join(nonGit, '.xp-gate', 'test-layers-block-report.json'), '{"stale":true}');
    expect(cliStatus(nonGit, ['--gate', '--block'])).toBe(2);
    expect(fs.existsSync(path.join(nonGit, '.xp-gate', 'test-layers-block-report.json'))).toBe(false);
  });

  it('CLI refuses to write through a symlinked .xp-gate directory', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const x = 1;\n' });
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const x = 2;\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-block-outside-'));
    dirs.push(outside);
    fs.symlinkSync(outside, path.join(repo, '.xp-gate'));
    expect(cliStatus(repo, ['--gate', '--block'])).toBe(2);
    expect(fs.existsSync(path.join(outside, 'test-layers-block-report.json'))).toBe(false);
  });

  it('suppresses a matched finding with a valid waiver and archives the reason', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': [
        'layers:',
        '  unit:',
        '    paths: [src]',
        '    min_percent: 80',
        'coverage:',
        '  include: [src]',
        'waivers:',
        '  - id: w1',
        '    kind: reflection_only',
        '    path: src/foo_test.php',
        '    reason: legacy reflection helper',
        '    approver: alice',
        '    expires: "2099-01-01"',
      ].join('\n') + '\n',
      'coverage/lcov.info': 'SF:src/foo_test.php\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo_test.php'), "\n// changed\n");
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('PASS');
    expect(report.findings).toEqual([]);
    expect(report.waiver_count).toBe(1);
    expect(report.waivers_hit).toContainEqual(expect.objectContaining({
      id: 'w1',
      kind: 'reflection_only',
      path: 'src/foo_test.php',
      reason: 'legacy reflection helper',
      approver: 'alice',
    }));
  });

  it('does not apply an expired waiver and records why', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': [
        'layers:',
        '  unit:',
        '    paths: [src]',
        '    min_percent: 80',
        'coverage:',
        '  include: [src]',
        'waivers:',
        '  - id: w1',
        '    kind: reflection_only',
        '    path: src/foo_test.php',
        '    reason: expired waiver',
        '    expires: "2000-01-01"',
      ].join('\n') + '\n',
      'coverage/lcov.info': 'SF:src/foo_test.php\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo_test.php'), "\n// changed\n");
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'reflection_only',
      path: 'src/foo_test.php',
    }));
    expect(report.waivers_hit).toEqual([]);
    expect(report.waivers_not_applied).toContainEqual(expect.objectContaining({
      id: 'w1',
      not_applied_reason: 'expired',
    }));
  });

  it('fails closed when a waiver entry is structurally invalid', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo {}\n',
      '.xp-gate/test-strategy.yml': 'waivers:\n  - kind: reflection_only\n    path: src/foo_test.php\n',
    });
    fs.writeFileSync(path.join(repo, 'NOTES.md'), 'changed\n');
    expect(() => analyzeTestLayersBlockReport(repo)).toThrow(/invalid waiver/);
  });

  it('defers waivers when the strategy file itself is in the change set', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo {}\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': [
        'layers:',
        '  unit:',
        '    paths: [src]',
        '    min_percent: 80',
        'coverage:',
        '  include: [src]',
        'waivers:',
        '  - id: w1',
        '    kind: reflection_only',
        '    path: src/foo_test.php',
        '    reason: legacy',
      ].join('\n') + '\n',
      'coverage/lcov.info': 'SF:src/foo_test.php\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, '.xp-gate/test-strategy.yml'), '\n# changed\n');
    fs.appendFileSync(path.join(repo, 'src/foo_test.php'), "\n// changed\n");
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.waivers_hit).toEqual([]);
    expect(report.waivers_deferred).toContainEqual(expect.objectContaining({ id: 'w1' }));
    expect(report.findings).toContainEqual(expect.objectContaining({ kind: 'reflection_only' }));
  });

  it('enforces mutation evidence for changed shared helpers', () => {
    const policy = [
      'layers:',
      '  unit:',
      '    paths: [src]',
      '    min_percent: 80',
      'coverage:',
      '  include: [src]',
      'mutation:',
      '  shared_helpers: ["src/helper.ts"]',
      '  min_killed: 2',
    ].join('\n') + '\n';
    const repo = makeRepo({
      'src/helper.ts': 'export function helper(x: number) { return x + 1; }\n',
      'src/helper.test.ts': 'import { helper } from "./helper";\nit("helper", () => { helper(1); });\n',
      '.xp-gate/test-strategy.yml': policy,
      'coverage/lcov.info': 'SF:src/helper.test.ts\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, 'src/helper.ts'), '\n// changed\n');
    const missing = analyzeTestLayersBlockReport(repo);
    expect(missing.verdict).toBe('BLOCK');
    expect(missing.findings).toContainEqual(expect.objectContaining({
      kind: 'mutation_shared_helper',
      path: 'src/helper.ts',
      detail: 'mutation evidence missing',
    }));
    fs.writeFileSync(path.join(repo, '.xp-gate', 'mutation-evidence.json'), JSON.stringify({
      files: { 'src/helper.ts': { killed: 1, survived: 1, mutants: 2 } },
    }));
    const weak = analyzeTestLayersBlockReport(repo);
    expect(weak.verdict).toBe('BLOCK');
    expect(weak.findings).toContainEqual(expect.objectContaining({
      kind: 'mutation_shared_helper',
      path: 'src/helper.ts',
      detail: 'mutants killed 1 < 2',
    }));
    fs.writeFileSync(path.join(repo, '.xp-gate', 'mutation-evidence.json'), JSON.stringify({
      files: { 'src/helper.ts': { killed: 2, survived: 0, mutants: 2 } },
    }));
    const killed = analyzeTestLayersBlockReport(repo);
    expect(killed.verdict).toBe('PASS');
    expect(killed.findings).toEqual([]);
  });

  it('allows a waiver for a mutation shared-helper finding', () => {
    const repo = makeRepo({
      'src/helper.ts': 'export function helper(x: number) { return x + 1; }\n',
      'src/helper.test.ts': 'import { helper } from "./helper";\nit("helper", () => { helper(1); });\n',
      '.xp-gate/test-strategy.yml': [
        'layers:',
        '  unit:',
        '    paths: [src]',
        '    min_percent: 80',
        'coverage:',
        '  include: [src]',
        'mutation:',
        '  shared_helpers: ["src/helper.ts"]',
        '  min_killed: 2',
        'waivers:',
        '  - id: wm1',
        '    kind: mutation_shared_helper',
        '    path: src/helper.ts',
        '    reason: mutation runner unavailable offline',
      ].join('\n') + '\n',
      'coverage/lcov.info': 'SF:src/helper.test.ts\nDA:1,1\n',
    });
    fs.appendFileSync(path.join(repo, 'src/helper.ts'), '\n// changed\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('PASS');
    expect(report.waivers_hit).toContainEqual(expect.objectContaining({ id: 'wm1', kind: 'mutation_shared_helper' }));
  });

  it('evaluates committed base..HEAD changes and reads policy from the base commit', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'import { foo } from "./foo";\nit("foo", () => { foo; });\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n    min_percent: 80\ncoverage:\n  include: [src]\n',
      'coverage/lcov.info': 'SF:src/foo.test.ts\nDA:1,1\n',
    });
    const base = git(repo, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const foo = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/unpaired.ts'), 'export const u = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'branch change']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const artifacts = makeArtifacts(head, { 'coverage/lcov.info': 'SF:src/foo.test.ts\nDA:1,1\n' });
    const report = analyzeTestLayersBlockReport(repo, { base, artifactsDir: artifacts });
    expect(report.verdict).toBe('BLOCK');
    expect(report.changed_files_basis).toBe(`base:${base}`);
    expect(report.policy_source).toBe(`git:${base}`);
    expect(report.changed_files).toContain('src/unpaired.ts');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'unpaired_source',
      path: 'src/unpaired.ts',
    }));
  });

  it('base authority prevents same-branch policy/waiver weakening from suppressing a finding', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n    min_percent: 80\ncoverage:\n  include: [src]\n',
      'coverage/lcov.info': 'SF:src/foo.ts\nDA:1,1\n',
    });
    const base = git(repo, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const foo = 2;\n');
    fs.writeFileSync(path.join(repo, '.xp-gate/test-strategy.yml'), [
      'layers:',
      '  unit:',
      '    paths: [src]',
      '    min_percent: 0',
      'coverage:',
      '  include: [src]',
      'waivers:',
      '  - id: weaken',
      '    kind: unpaired_source',
      '    path: src/foo.ts',
      '    reason: branch-local weakening',
    ].join('\n') + '\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'weaken policy']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const artifacts = makeArtifacts(head, { 'coverage/lcov.info': 'SF:src/foo.ts\nDA:1,1\n' });
    const report = analyzeTestLayersBlockReport(repo, { base, artifactsDir: artifacts });
    expect(report.verdict).toBe('BLOCK');
    expect(report.policy_source).toBe(`git:${base}`);
    expect(report.waivers_hit).toEqual([]);
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'unpaired_source',
      path: 'src/foo.ts',
    }));
  });

  it('requires valid out-of-repo artifacts when --base is used', () => {
    const repo = makeRepo({ 'src/foo.ts': 'export const foo = 1;\n' });
    const base = git(repo, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repo, 'src/foo.ts'), 'export const foo = 2;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'branch change']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    expect(() => analyzeTestLayersBlockReport(repo, { base })).toThrow(/requires --artifacts/);
    const wrongHead = makeArtifacts(base, { 'coverage/lcov.info': 'SF:src/foo.ts\nDA:1,1\n' });
    expect(() => analyzeTestLayersBlockReport(repo, { base, artifactsDir: wrongHead })).toThrow(/invalid artifacts manifest/);
    const inside = makeArtifacts(head, { 'coverage/lcov.info': 'SF:src/foo.ts\nDA:1,1\n' });
    const movedInside = path.join(repo, '.artifacts');
    fs.cpSync(inside, movedInside, { recursive: true });
    expect(() => analyzeTestLayersBlockReport(repo, { base, artifactsDir: movedInside })).toThrow(/outside the repository/);
  });

  it('reads layer coverage from the artifacts in --base mode', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'import { foo } from "./foo";\nit("foo", () => { foo; });\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n    min_percent: 80\ncoverage:\n  include: [src]\n',
    });
    const base = git(repo, ['rev-parse', 'HEAD']).trim();
    fs.appendFileSync(path.join(repo, 'src/foo.test.ts'), '\n// changed\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'test change']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const artifacts = makeArtifacts(head, { 'coverage/lcov.info': 'SF:src/foo.test.ts\nDA:1,1\n' });
    const report = analyzeTestLayersBlockReport(repo, { base, artifactsDir: artifacts });
    expect(report.verdict).toBe('PASS');
    expect(report.findings).toEqual([]);
    expect(report.changed_files).toContain('src/foo.test.ts');
  });

  it('blocks declared layers missing from coverage.include (scope mismatch #1182)', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': 'import { foo } from "./foo";\nit("foo", () => { foo; });\n',
      'app/controllers/x.ts': 'export const x = 1;\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n  controllers:\n    paths: [app/controllers]\ncoverage:\n  include: [src]\n',
    });
    fs.appendFileSync(path.join(repo, 'src/foo.test.ts'), '\n// changed\n');
    const report = analyzeTestLayersBlockReport(repo);
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({
      kind: 'scope_mismatch',
      layer: 'controllers',
    }));
  });

  it('runs the declared E2E command in --e2e mode and records evidence (#1182)', () => {
    const repo = makeRepo({
      '.xp-gate/test-strategy.yml': 'e2e:\n  command: ["node", "-e", "process.exit(0)"]\n',
    });
    const report = analyzeTestLayersBlockReport(repo, { e2e: true });
    expect(report.verdict).toBe('PASS');
    expect(report.e2e.requested).toBe(true);
    expect(report.e2e.executed).toBe(true);
    expect(report.e2e.exit_code).toBe(0);
  });

  it('fails closed with e2e_missing when --e2e is requested without a declared command (#1182)', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n',
    });
    const report = analyzeTestLayersBlockReport(repo, { e2e: true });
    expect(report.verdict).toBe('BLOCK');
    expect(report.findings).toContainEqual(expect.objectContaining({ kind: 'e2e_missing' }));
  });

  it('blocks when the declared E2E command fails and records the exit code (#1182)', () => {
    const repo = makeRepo({
      '.xp-gate/test-strategy.yml': 'e2e:\n  command: ["node", "-e", "process.exit(7)"]\n',
    });
    const report = analyzeTestLayersBlockReport(repo, { e2e: true });
    expect(report.verdict).toBe('BLOCK');
    expect(report.e2e.executed).toBe(true);
    expect(report.e2e.exit_code).toBe(7);
    expect(report.findings).toContainEqual(expect.objectContaining({ kind: 'e2e_failed' }));
  });

  it('documents the opt-in blocking mode and its limitations', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const packageReadme = fs.readFileSync(path.join(repoRoot, 'src', 'npm-package', 'README.md'), 'utf8');
    const capabilities = fs.readFileSync(path.join(repoRoot, 'docs', 'CAPABILITIES.md'), 'utf8');
    expect(readme).toContain('test-layers --gate --block');
    expect(packageReadme).toContain('test-layers --gate --block');
    expect(capabilities).toContain('test-layers --gate --block');
    expect(capabilities).toContain('no changed files');
    expect(capabilities).toContain('mutation-evidence.json');
    expect(capabilities).toContain('waivers_hit');
  });
});
