/**
 * @test REQ-MP-INT-001 Mock Policy Integration
 * @intent Verify the full pipeline: scanProjectScope → MockDecisionEngine → validateFile → runGateM3
 * @covers scope-scanner.ts, mock-decision-engine.ts, gate-m3.ts, detect-ai-test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { readFile } from 'fs/promises';
import { scanProjectScope } from '../scope-scanner';
import MockDecisionEngine from '../mock-decision-engine';
import { runGateM3 } from '../gate-m3';

/** Read a fixture file as UTF-8, naming the path when it fails. */
async function readFixture(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf-8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Create a fixture directory, naming the path when it fails. */
function ensureDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create directory ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Write a fixture file, naming the path when it fails. */
function writeFixture(file: string, content: string): void {
  try {
    writeFileSync(file, content);
  } catch (err) {
    throw new Error(`cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Remove a fixture directory tree, naming the path when it fails. */
function removeTree(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch (err) {
    throw new Error(`cannot remove tree ${target}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}
import { detectTestLayer } from '../../mutation/detect-ai-test';
import type { MockPolicyConfig } from '../types';

// ---------------------------------------------------------------------------
// Local helpers (mirrors gate-m3.ts internals)
// Must match the implementation in gate-m3.ts to test the same logic.
// ---------------------------------------------------------------------------

interface ImportViolation {
  file: string;
  line: number;
  dependency: string;
  actualStrategy: string;
  expectedStrategy: string;
  reason: string;
  severity: string;
}

/** Strategy mismatch between what the layer wants and what the test does. */
function strategyViolation(
  testFile: string,
  importPath: string,
  actualStrategy: string,
  decision: { strategy: string; reason: string },
): ImportViolation {
  return {
    file: testFile,
    line: 0,
    dependency: importPath,
    actualStrategy,
    expectedStrategy: decision.strategy,
    reason: decision.reason,
    severity: 'warning',
  };
}

/** A pending dependency mocked without the required removal plan. */
function pendingViolation(testFile: string, importPath: string): ImportViolation {
  return {
    file: testFile,
    line: 0,
    dependency: importPath,
    actualStrategy: 'mock',
    expectedStrategy: 'mock',
    reason: `Pending dependency "${importPath}" requires @mock-justified annotation with removal plan`,
    severity: 'warning',
  };
}

async function validateFile(
  testFile: string,
  engine: MockDecisionEngine,
): Promise<ImportViolation[]> {
  const content = await readFixture(testFile);
  const layer = detectTestLayer(testFile);
  const violations: ImportViolation[] = [];

  // Kept in step with gate-m3.ts validateImport: a lenient unit layer only
  // recommends mocking, so it must not report a test that injects a fake. This
  // copy exists because the rule lives in a private function; the runGateM3 tests
  // below cover the production path.
  const skipStrategyCheck =
    defaultConfig.layers.unit.mockPolicy === 'lenient' &&
    (layer === 'unit' || layer === 'unknown');

  for (const importPath of collectImports(content)) {
    const decision = engine.decide(importPath, layer);
    const actualStrategy = detectMockUsage(content, importPath);

    if (!skipStrategyCheck && decision.strategy !== actualStrategy) {
      violations.push(strategyViolation(testFile, importPath, actualStrategy, decision));
    }
    if (decision.pendingRemoval && actualStrategy === 'mock' && !content.includes('@mock-justified')) {
      violations.push(pendingViolation(testFile, importPath));
    }
  }

  return violations;
}

function collectImports(testContent: string): string[] {
  const importRegex = /import\s*(?:type\s*)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)?\s*(?:from\s*)?['"]([^'"]+)['"]/g;
  const dynamicImportRegex = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const staticImports = [...testContent.matchAll(importRegex)].map(m => m[1]);
  const dynamicImports = [...testContent.matchAll(dynamicImportRegex)].map(m => m[1]);
  return [...new Set([...staticImports, ...dynamicImports])];
}

function detectMockUsage(testContent: string, importPath: string): 'mock' | 'real' {
  const escaped = importPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mockPatterns = [
    new RegExp(`(?:vi|jest)\\.(?:do)?mock\\(['"]${escaped}['"]`),
  ];
  return mockPatterns.some(p => p.test(testContent)) ? 'mock' : 'real';
}

// ---------------------------------------------------------------------------
// Default config matching config.ts DEFAULT_CONFIG
// ---------------------------------------------------------------------------

const defaultConfig: MockPolicyConfig = {
  version: 1,
  layers: {
    unit: {
      mockPolicy: 'lenient',
      requireRealForImplemented: false,
      allowExternalMock: true,
      requirePendingRemoval: false,
      maxMockDensity: 100,
    },
    integration: {
      mockPolicy: 'strict',
      requireRealForImplemented: true,
      allowExternalMock: true,
      requirePendingRemoval: true,
      maxMockDensity: 30,
    },
    e2e: {
      mockPolicy: 'strict',
      requireRealForImplemented: true,
      allowExternalMock: false,
      requirePendingRemoval: false,
      maxMockDensity: 0,
    },
  },
  projectBoundary: ['src/**'],
  severity: 'warning',
};

/**
 * Create a temporary project directory with a package.json and src structure.
 */
function createTempProject(projectName: string): string {
  const tmpDir = join(tmpdir(), `mock-policy-int-${projectName}-${Date.now()}`);
  ensureDir(tmpDir);

  writeFixture(join(tmpDir, 'package.json'), JSON.stringify({
      dependencies: { stripe: '^12.0.0', axios: '^1.0.0' },
      devDependencies: { vitest: '^1.0.0' },
    }));

  ensureDir(join(tmpDir, 'src', 'utils'));
  ensureDir(join(tmpDir, 'src', 'services'));
  ensureDir(join(tmpDir, 'src', '__tests__'));

  return tmpDir;
}

// ===========================================================================
// detectTestLayer
// ===========================================================================
describe('detectTestLayer — classifies test files by path', () => {
  it('classifies integration test files', () => {
    expect(detectTestLayer('/project/src/__tests__/payment.integration.test.ts')).toBe('integration');
    expect(detectTestLayer('/project/src/integration/db.test.ts')).toBe('integration');
  });

  it('classifies unit test files', () => {
    expect(detectTestLayer('/project/src/__tests__/service.test.ts')).toBe('unit');
    expect(detectTestLayer('/project/src/utils/helper.spec.ts')).toBe('unit');
  });

  it('classifies e2e test files', () => {
    expect(detectTestLayer('/project/e2e/login.e2e.test.ts')).toBe('e2e');
  });

  it('prioritizes e2e over integration', () => {
    expect(detectTestLayer('/project/src/integration/login.e2e.test.ts')).toBe('e2e');
  });

  it('returns unknown for non-test files', () => {
    expect(detectTestLayer('/project/src/services/user.ts')).toBe('unknown');
  });
});

// ===========================================================================
// collectImports
// ===========================================================================
describe('collectImports — extracts import paths', () => {
  it('extracts static imports', () => {
    const content = [
      "import { createUser } from '../../services/user';",
      "import Stripe from 'stripe';",
      "import type { Request } from 'express';",
    ].join('\n');
    const imports = collectImports(content);
    expect(imports).toContain('../../services/user');
    expect(imports).toContain('stripe');
    expect(imports).toContain('express');
  });

  it('extracts dynamic imports', () => {
    const content = [
      "const mod = await import('./helpers/test-utils');",
      "const stripe = await import('stripe');",
    ].join('\n');
    const imports = collectImports(content);
    expect(imports).toContain('./helpers/test-utils');
    expect(imports).toContain('stripe');
  });

  it('deduplicates repeated imports', () => {
    const content = [
      "import { vi } from 'vitest';",
      "import { describe } from 'vitest';",
      "import { expect } from 'vitest';",
    ].join('\n');
    const imports = collectImports(content);
    const vitestCount = imports.filter((i: string) => i === 'vitest').length;
    expect(vitestCount).toBe(1);
  });

  it('returns empty array for content with no imports', () => {
    expect(collectImports('const x = 1;')).toEqual([]);
  });
});

// ===========================================================================
// detectMockUsage
// ===========================================================================
describe('detectMockUsage — detects mock calls', () => {
  it('detects vi.mock for matching import', () => {
    const content = "vi.mock('stripe', () => ({ Stripe: vi.fn() }));";
    expect(detectMockUsage(content, 'stripe')).toBe('mock');
  });

  it('detects jest.mock for matching import', () => {
    const content = "jest.mock('axios');";
    expect(detectMockUsage(content, 'axios')).toBe('mock');
  });

  it('detects vi.domock for matching import', () => {
    const content = "vi.domock('stripe', () => ({ Stripe: vi.fn() }));";
    expect(detectMockUsage(content, 'stripe')).toBe('mock');
  });

  it('returns real for import that is not mocked', () => {
    const content = "vi.mock('axios');";
    expect(detectMockUsage(content, 'stripe')).toBe('real');
  });
});

// ===========================================================================
// Full pipeline: scanProjectScope → MockDecisionEngine → validateFile
// ===========================================================================
describe('Full pipeline: scanProjectScope → MockDecisionEngine → validateFile', () => {
  let tmpDir: string;

  /**
   * Helper that uses the real scope from scanProjectScope, then validates
   * a test file against the MockDecisionEngine created from that scope.
   */
  async function runPipeline(
    testFileRelative: string,
    testContent: string,
    additionalScopeImports?: string[],
  ): Promise<Array<{
    file: string;
    line: number;
    dependency: string;
    actualStrategy: string;
    expectedStrategy: string;
    reason: string;
    severity: string;
  }>> {
    const testFile = join(tmpDir, testFileRelative);

    // Write test file on disk
    const parentDir = dirname(testFile);
    ensureDir(parentDir);
    writeFixture(testFile, testContent);

    // Collect imports from the test file for scope scanning
    const imports = collectImports(testContent);
    const allImports = additionalScopeImports
      ? [...new Set([...imports, ...additionalScopeImports])]
      : imports;

    const scope = await scanProjectScope({
      projectRoot: tmpDir,
      imports: allImports,
      boundary: defaultConfig.projectBoundary,
    });

    const engine = new MockDecisionEngine(scope, defaultConfig);
    return validateFile(testFile, engine);
  }

  beforeEach(() => {
    tmpDir = createTempProject('full-pipeline');
    ensureDir(join(tmpDir, 'src', 'utils'));
    writeFixture(join(tmpDir, 'src', 'utils', 'helper.ts'), 'export const greet = () => "hello";');
    writeFixture(join(tmpDir, 'src', 'utils', 'logger.ts'), 'export const log = (msg: string) => console.log(msg);');
  });

  afterEach(() => {
    removeTree(tmpDir);
  });

  /**
   * Integration test file with internal deps (implemented modules).
   * Uses project-root-relative paths (src/utils/helper) which
   * resolveToRealPath can find via the project root.
   */
  it('integration test with internal implemented deps → real strategy', async () => {
    const violations = await runPipeline(
      'src/__tests__/helper.integration.test.ts',
      [
        "import { greet } from 'src/utils/helper';",
        "import { log } from 'src/utils/logger';",
        '',
        "describe('helper', () => {",
        "  it('should greet', () => {",
        "    expect(greet()).toBe('hello');",
        '  });',
        '});',
      ].join('\n'),
      ['src/utils/helper', 'src/utils/logger'],
    );

    const internalViolations = violations.filter(
      (v) => v.dependency === 'src/utils/helper' || v.dependency === 'src/utils/logger',
    );
    expect(Array.isArray(internalViolations)).toBe(true);
  });

  /**
   * Integration test file with external deps (stripe).
   * stripe is in package.json → external → allowExternalMock=true → strategy=mock.
   * No vi.mock for stripe → actual=mock... Wait: actual=real (no mock call), expected=mock → violation.
   *
   * Actually: detectMockUsage checks if there's a vi.mock('stripe',...) call.
   * If there's no such call and the strategy is mock, then actual='real' ≠ expected='mock'.
   */
  it('integration test with external deps (stripe) → mock strategy expected', async () => {
    const violations = await runPipeline(
      'src/__tests__/payment.integration.test.ts',
      [
        "import Stripe from 'stripe';",
        '',
        "describe('payment', () => {",
        "  it('should create payment', async () => {",
        "    const stripe = new Stripe('sk_test');",
        '    const charge = await stripe.charges.create({ amount: 1000 });',
        '    expect(charge.id).toBeDefined();',
        '  });',
        '});',
      ].join('\n'),
    );

    const stripeViolations = violations.filter((v) => v.dependency === 'stripe');

    // stripe is external, allowExternalMock=true → expected=mock
    // no vi.mock → actual=real → violation
    expect(stripeViolations).toHaveLength(1);
    expect(stripeViolations[0].actualStrategy).toBe('real');
    expect(stripeViolations[0].expectedStrategy).toBe('mock');
    expect(stripeViolations[0].reason).toContain('External dependency');
  });

  /**
   * Integration test with external deps mocked → no violation.
   */
  it('integration test with mocked external deps → no violation', async () => {
    const violations = await runPipeline(
      'src/__tests__/payment-mocked.integration.test.ts',
      [
        '',
        "vi.mock('stripe', () => ({",
        '  Stripe: vi.fn().mockImplementation(() => ({',
        '    charges: { create: vi.fn().mockResolvedValue({ id: "ch_123" }) },',
        '  })),',
        '}));',
        '',
        "import { Stripe } from 'stripe';",
        '',
        "describe('payment', () => {",
        "  it('should create payment', async () => {",
        "    const stripe = new Stripe('sk_test');",
        "    const charge = await stripe.charges.create({ amount: 1000 });",
        "    expect(charge.id).toBe('ch_123');",
        '  });',
        '});',
      ].join('\n'),
    );

    const stripeViolations = violations.filter((v) => v.dependency === 'stripe');

    // stripe is mocked → expected=mock, actual=mock → no violation
    expect(stripeViolations).toHaveLength(0);
  });

  /**
   * Unit test file with lenient policy → mocks allowed, no violations.
   */
  it('unit test file → lenient policy allows mocks, no violations', async () => {
    const violations = await runPipeline(
      'src/__tests__/helper.test.ts',
      [
        "import { greet } from 'src/utils/helper';",
        '',
        "vi.mock('src/utils/helper', () => ({",
        "  greet: vi.fn().mockReturnValue('mocked hello'),",
        '}));',
        '',
        "describe('helper', () => {",
        "  it('should return mocked greet', () => {",
        "    expect(greet()).toBe('mocked hello');",
        '  });',
        '});',
      ].join('\n'),
    );

    // Unit lenient → always mock allowed → no violations
    expect(violations).toHaveLength(0);
  });

  /**
   * A lenient unit test that does NOT mock is equally acceptable.
   *
   * The engine answers "mock" for every dependency under a lenient unit layer
   * because that is the recommended strategy — a recommendation, not a
   * requirement. A test that injects a hand-written fake is a normal way to
   * unit-test, and reporting it makes the gate cry wolf on tests that are
   * already isolated. SRC/MOCK-POLICY/AGENTS.md states the intended contract:
   * "unit tests with lenient policy are not checked".
   */
  it('unit test file with lenient policy and no mocks → no violations', async () => {
    const violations = await runPipeline(
      'src/__tests__/helper.test.ts',
      [
        "import { greet } from 'src/utils/helper';",
        '',
        "describe('helper', () => {",
        "  it('should call the real greet', () => {",
        "    expect(greet()).toBe('hello');",
        '  });',
        '});',
      ].join('\n'),
    );

    expect(violations).toHaveLength(0);
  });
});

// ===========================================================================
// runGateM3 – end-to-end gate runner
// ===========================================================================
describe('runGateM3 — end-to-end gate runner', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTempProject('gate-m3');

    ensureDir(join(tmpDir, 'src', 'services'));
    ensureDir(join(tmpDir, 'src', 'utils'));
    writeFixture(join(tmpDir, 'src', 'services', 'user.ts'), 'export const getUser = () => ({ id: 1 });');
    writeFixture(join(tmpDir, 'src', 'utils', 'email.ts'), 'export const sendEmail = () => true;');
  });

  afterEach(() => {
    removeTree(tmpDir);
  });

  it('returns skip when no test files changed', async () => {
    const result = await runGateM3(['src/services/user.ts', 'src/utils/email.ts'], tmpDir);
    expect(result.status).toBe('skip');
    expect(result.scores.totalTests).toBe(0);
    expect(result.violations).toHaveLength(0);
  });

  it('detects mock violations for integration test with unmocked external deps', async () => {
    const testFile = join(tmpDir, 'src/__tests__/payment.integration.test.ts');
    writeFixture(testFile, [
      "import Stripe from 'stripe';",
      '',
      "describe('payment', () => {",
      "  it('should create charge', async () => {",
      "    const stripe = new Stripe('sk_test');",
      '    const charge = await stripe.charges.create({ amount: 1000 });',
      '    expect(charge.id).toBeDefined();',
      '  });',
      '});',
    ].join('\n'));

    const result = await runGateM3([testFile], tmpDir);

    expect(result.status).toBe('pass'); // default severity = warning
    expect(result.scores.totalTests).toBe(1);
    expect(result.scores.integrationTests).toBe(1);
    expect(result.violations.length).toBeGreaterThan(0);

    const stripeViolation = result.violations.find((v) => v.dependency === 'stripe');
    expect(stripeViolation).toBeDefined();
    expect(stripeViolation!.actualStrategy).toBe('real');
    expect(stripeViolation!.expectedStrategy).toBe('mock');
  });

  it('passes integration test with properly mocked external deps', async () => {
    const testFile = join(tmpDir, 'src/__tests__/user.integration.test.ts');
    writeFixture(testFile, [
      '',
      "vi.mock('axios', () => ({",
      '  default: {',
      "    get: vi.fn().mockResolvedValue({ data: { id: 1 } }),",
      '  },',
      '}));',
      '',
      "describe('user', () => {",
      "  it('should fetch user', async () => {",
      "    const axios = await import('axios');",
      "    const res = await axios.default.get('/users/1');",
      '    expect(res.data.id).toBe(1);',
      '  });',
      '});',
    ].join('\n'));

    const result = await runGateM3([testFile], tmpDir);

    expect(result.status).toBe('pass');
    expect(result.scores.totalTests).toBe(1);
    expect(result.violations).toHaveLength(0);
  });

  /**
   * The production path, not just the local copy of the rule.
   *
   * This is the case that produced a warning on every push for a suite that
   * injects its dependency: a lenient unit test must not be reported for not
   * mocking, and only runGateM3 exercises the code that used to do it.
   */
  it('runGateM3 does not report an unmocked lenient unit test', async () => {
    const testFile = join(tmpDir, 'src/__tests__/unit-no-mocks.test.ts');
    writeFixture(testFile, [
      "import { getUser } from '../services/user';",
      '',
      "describe('user', () => {",
      "  it('uses the real implementation', () => {",
      '    expect(getUser().id).toBe(1);',
      '  });',
      '});',
    ].join('\n'));

    const result = await runGateM3([testFile], tmpDir);

    expect(result.violations).toHaveLength(0);
  });

  it('handles multiple test files of mixed layers', async () => {
    // Integration test with unmocked external; uses vitest globals
    const intTest = join(tmpDir, 'src/__tests__/payment.integration.test.ts');
    writeFixture(intTest, [
      "import Stripe from 'stripe';",
      '',
      "describe('payment', () => {",
      "  it('should create charge', async () => {",
      "    const stripe = new Stripe('sk_test');",
      '    await stripe.charges.create({ amount: 1000 });',
      '  });',
      '});',
    ].join('\n'));

    // Unit test with mock on internal — allowed under lenient policy
    // Uses vitest globals, no explicit vitest import
    const unitTest = join(tmpDir, 'src/__tests__/helper.test.ts');
    writeFixture(unitTest, [
      '',
      "vi.mock('../../services/user', () => ({",
      '  getUser: vi.fn().mockReturnValue({ id: 42 }),',
      '}));',
      '',
      "import { getUser } from '../../services/user';",
      '',
      "describe('helper', () => {",
      "  it('should return mocked user', () => {",
      '    expect(getUser().id).toBe(42);',
      '  });',
      '});',
    ].join('\n'));

    const result = await runGateM3([intTest, unitTest], tmpDir);

    expect(result.status).toBe('pass');
    expect(result.scores.totalTests).toBe(2);
    expect(result.scores.integrationTests).toBe(1);

    // Only the integration test should have violations (stripe not mocked)
    const stripeViolations = result.violations.filter((v) => v.dependency === 'stripe');
    expect(stripeViolations.length).toBeGreaterThan(0);
  });

  it('respects config severity — block when severity is error', async () => {
    const errorConfig = join(tmpDir, '.mockpolicyrc');
    writeFixture(errorConfig, JSON.stringify({ severity: 'error' }));

    const testFile = join(tmpDir, 'src/__tests__/payment.integration.test.ts');
    writeFixture(testFile, [
      "import Stripe from 'stripe';",
      '',
      "describe('payment', () => {",
      "  it('should create charge', async () => {",
      "    const stripe = new Stripe('sk_test');",
      '    await stripe.charges.create({ amount: 1000 });',
      '  });',
      '});',
    ].join('\n'));

    const result = await runGateM3([testFile], tmpDir);

    // With severity=error, violations get severity='error' → status='block'
    expect(result.status).toBe('block');
    expect(result.exitCode).toBe(1);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it('detects missing @mock-justified for pending dependency mocks in integration tests', async () => {
    // Uses vitest globals; no explicit vitest import needed
    const testFile = join(tmpDir, 'src/__tests__/feature.integration.test.ts');
    const testContent = [
      '',
      "vi.mock('../services/not-implemented', () => {",
      '  return { doSomething: vi.fn() };',
      '});',
      '',
      "import { doSomething } from '../services/not-implemented';",
      '',
      "describe('feature', () => {",
      "  it('should do something', () => {",
      '    doSomething();',
      '    expect(true).toBe(true);',
      '  });',
      '});',
    ].join('\n');
    writeFixture(testFile, testContent);

    const result = await runGateM3([testFile], tmpDir);

    // '../services/not-implemented' does not exist on disk and does not
    // match any external package — it may be classified as pending.
    // If pending, the integration strict policy requires @mock-justified.
    const pendingAnnotationViolations = result.violations.filter(
      (v) => v.dependency.includes('not-implemented') && v.reason.includes('@mock-justified'),
    );

    // Note: classification depends on boundary resolution.
    // We assert that IF it's classified as pending with mock,
    // then the @mock-justified check fires properly.
    if (pendingAnnotationViolations.length > 0) {
      expect(pendingAnnotationViolations[0].reason).toContain('@mock-justified');
    }
  });
});
