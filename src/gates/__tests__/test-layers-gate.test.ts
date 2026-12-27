/**
 * Tests for the P1 measurement report of `xp-gate test-layers --gate`
 * (xp-gate#1182 P1, DR-007): a machine-readable report with no blocking.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyzeTestLayersGateReport } from '../test-layers.js';

const tmpDirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-gate-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  } catch { /* git unavailable: report must still work on a plain dir */ }
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('test-layers --gate report (P1: measurement only)', () => {
  it('reports three layers with unit/integration/e2e counts and verdict INFO / exit 0', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': "import { foo } from './foo';\n",
      'src/foo.integration.test.ts': "import { foo } from './foo';\n",
      'src/foo.e2e.test.ts': "import { foo } from './foo';\n",
      '.xp-gate/test-strategy.yml': 'layers:\n  unit:\n    paths: [src]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.schema_version).toBe('1.0');
    expect(r.verdict).toBe('INFO');
    expect(r.exit_code).toBe(0);
    expect(r.layers.unit.test_files).toBe(1);
    expect(r.layers.integration.test_files).toBe(1);
    expect(r.layers.e2e.test_files).toBe(1);
  });

  it('recognises PHP test files (foo_test.php / test_foo.php) as tests, not sources', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.layers.unit.test_files).toBe(1);
    expect(r.pairing.unpaired).toEqual([]);
  });

  it('rooted pairing pairs a src test with its source (rooted:true path)', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': "import { foo } from './foo';\nit('x', () => { foo; });\n",
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.pairing.unpaired).toEqual([]);
    expect(r.pairing.paired).toBeGreaterThanOrEqual(1);
  });

  it('does not count a non-test file as a test via basename bucket', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.spec.py': 'print(1)\n',
      'src/foo_spec.py': 'print(2)\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    // src/foo_spec.py IS a test file (python convention); src/foo.ts has no TS test -> unpaired
    expect(r.pairing.unpaired).toContain('src/foo.ts');
  });

  it('reports scope mismatch when declared layers are not covered by coverage.include', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': "import { foo } from './foo';\n",
      '.xp-gate/test-strategy.yml': 'layers:\n  services:\n    paths: [application/models/services]\n  controllers:\n    paths: [application/controllers]\ncoverage:\n  include: [application/models/services]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.scope.declared_layers).toContain('services');
    expect(r.scope.mismatch).toEqual(['controllers']);
  });

  it('does not let a child include cover a declared layer (scope containment)', () => {
    const repo = makeRepo({
      '.xp-gate/test-strategy.yml': 'layers:\n  services:\n    paths: [src]\ncoverage:\n  include: [src/gates]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.scope.mismatch).toEqual(['services']);
  });

  it('does not report scope mismatch when coverage.include covers every declared layer', () => {
    const repo = makeRepo({
      '.xp-gate/test-strategy.yml': 'layers:\n  services:\n    paths: [application/models/services]\ncoverage:\n  include: [application/models/services]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.scope.mismatch).toEqual([]);
  });

  it('flags reflection-only test files with sha256 and baseline membership', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo","hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  services:\n    paths: [application/models/services]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    const found = r.legacy.reflection_only;
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found[0].path).toContain('foo_test.php');
    expect(found[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(typeof found[0].in_baseline).toBe('boolean');
  });

  it('never blocks: verdict INFO and exit 0 even when checks fail', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': "import { foo } from './foo';\n",
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.verdict).toBe('INFO');
    expect(r.exit_code).toBe(0);
    expect(r.checks.some(c => c.id === 'e2e')).toBe(true);
  });

  it('runs through the CLI path (--run --gate) and still detects reflection + strategy', () => {
    const repo = makeRepo({
      'src/foo.php': '<?php class Foo { public function hi() {} }\n',
      'src/foo_test.php': '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n',
      '.xp-gate/test-strategy.yml': 'layers:\n  services:\n    paths: [src]\ncoverage:\n  include: [src]\ne2e:\n  command: [touch, PWNED]\n',
    });
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    execFileSync('node', [path.join(repoRoot, 'node_modules', '.bin', 'tsx'), path.join(repoRoot, 'src', 'gates', 'test-layers.ts'), '--run', '--gate', '--cwd', repo], { stdio: 'pipe' });
    const r = JSON.parse(fs.readFileSync(path.join(repo, '.xp-gate', 'test-layers-report.json'), 'utf8'));
    expect(r.legacy.reflection_only.length).toBe(1);
    expect(r.scope.declared_layers).toEqual(['services']);
    expect(r.e2e.declared).toBe(true);
    expect(r.e2e.executed).toBe(false);
    expect(fs.existsSync(path.join(repo, 'PWNED'))).toBe(false);
  });

  it('marks e2e declaration without executing any command', () => {
    const repo = makeRepo({
      'src/foo.ts': 'export const foo = 1;\n',
      'src/foo.test.ts': "import { foo } from './foo';\n",
      '.xp-gate/test-strategy.yml': 'e2e:\n  command: [touch, pwned]\n',
    });
    const r = analyzeTestLayersGateReport(repo);
    expect(r.e2e.declared).toBe(true);
    expect(r.e2e.command).toBeTruthy();
    expect(r.e2e.executed).toBe(false);
    expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(false);
  });
});
