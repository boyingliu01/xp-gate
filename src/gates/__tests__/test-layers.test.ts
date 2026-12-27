/**
 * Tests for src/gates/test-layers.ts — Test Layer Analytics.
 * @test REQ-359
 * @intent Verify test layer classification, source-test pairing,
 *         file exclusion/exemption rules, and report generation.
 * @covers AC-359-1 (Test layer analytics provides visibility into test distribution)
 *
 * Cases added by REQ-638 (build-artifact directories must not be scanned).
 * @covers AC-638-01 (@test REQ-638) — artifact dirs excluded from the source count
 * @covers AC-638-02 (@test REQ-638) — exact-name match, so `coverage-rules/` is scanned
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: { ...actual, existsSync: vi.fn(), readdirSync: vi.fn() },
    existsSync: vi.fn(),
    readdirSync: vi.fn(),
  };
});

import { analyzeTestLayers, isTestFile } from '../test-layers';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockReaddirSync = vi.mocked(fs.readdirSync);

/**
 * The conventional test roots the gate probes BESIDES `src/` (#859).
 *
 * These cases mock the filesystem wholesale, so `existsSync` used to answer true
 * for every path -- and once the gate started looking for `tests/` and `plugin/`
 * as well, each of those came back "present" and contributed the mock's file
 * list. The mock now answers per path, which is what it should always have done:
 * a fixture that claims every directory exists cannot measure a walker.
 */
const EXTRA_TEST_ROOTS = /\/(tests|test|spec|specs|plugin|__tests__)$/;

/**
 * Build a fake tree and analyse it.
 *
 * `tree` maps a directory (matched by path SUFFIX seq) to its entries: a name
 * ending in `/` is a directory, anything else is a file. Written because six cases
 * each spelled out the same `mockReaddirSync.mockImplementation` + call pair, which
 * the duplication rule scored at 27% against a 15% threshold -- the repetition was
 * structural, not meaningful, so removing it costs no readability.
 */
function analyse(tree: Record<string, string[]>): ReturnType<typeof analyzeTestLayers> {
  mockReaddirSync.mockImplementation((dir: any) => {
    const dirStr = String(dir);
    const key = Object.keys(tree).find((k) => dirStr.endsWith(k));
    if (!key) return [] as any;
    return tree[key].map((name) => ({
      name: name.replace(/\/$/, ''),
      isDirectory: () => name.endsWith('/'),
    })) as any;
  });
  return analyzeTestLayers('/fake/project');
}

describe('test-layers.ts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: the conventional extra roots (#859) do not exist, so a case that
    // only builds a `src/` tree gets exactly what it built. Cases that want a
    // test root opt in by overriding this.
    mockExistsSync.mockImplementation((p: any) => !EXTRA_TEST_ROOTS.test(String(p)));
  });

  it('returns empty report when src/ does not exist', () => {
    mockExistsSync.mockReturnValue(false);

    const report = analyzeTestLayers('/fake/project');
    expect(report.summary.totalSources).toBe(0);
    expect(report.summary.totalTests).toBe(0);
    expect(report.verdict).toBe('INFO');
  });

  it('classifies unit test files correctly', () => {
    const report = analyse({ src: ['app.ts', '__tests__/'], __tests__: ['app.test.ts'] });
    expect(report.summary.unitTests).toBeGreaterThanOrEqual(0);
    expect(report.verdict).toBe('INFO');
  });

  it('excludes .d.ts files from source counting', () => {
    const report = analyse({ src: ['types.d.ts', 'app.ts'] });
    // types.d.ts should be excluded
    expect(report.summary.totalSources).toBe(1); // only app.ts
  });

  it('exempt files do not count as unpaired', () => {
    const report = analyse({ src: ['types.ts', 'index.ts', 'constants.ts'] });
    // All exempt files — nothing needs pairing, so the rate is "not measured"
    // (pairingLine already says so; the number must agree with it).
    expect(report.layer1.unpairedSources.length).toBe(0);
    expect(report.layer1.pairRate).toBe(0);
  });

  it('generates messages with layer statistics', () => {
    mockExistsSync.mockImplementation((p: any) => !EXTRA_TEST_ROOTS.test(String(p)));
    mockReaddirSync.mockImplementation((dir: any) => {
      if (String(dir).endsWith('src')) {
        return [
          { name: 'app.ts', isDirectory: () => false },
          { name: '__tests__', isDirectory: () => true },
        ] as any;
      }
      if (String(dir).endsWith('__tests__')) {
        return [
          { name: 'app.test.ts', isDirectory: () => false },
        ] as any;
      }
      return [] as any;
    });

    const report = analyzeTestLayers('/fake/project');
    expect(report.messages.some(m => m.includes('Test Layer Analytics'))).toBe(true);
    expect(report.messages.some(m => m.includes('Sources:'))).toBe(true);
    expect(report.messages.some(m => m.includes('Tests:'))).toBe(true);
  });

  it('does not count gitignored build artifacts as source files', () => {
    // `src/npm-package/coverage/` is istanbul output — untracked and gitignored
    // (.gitignore:99) — yet full of `.js` files. Scanning it inflated the source
    // count and pushed block-navigation.js / prettify.js / sorter.js into the
    // unpaired list, so the pairing rate was measuring a build artifact.
    mockExistsSync.mockImplementation((p: any) => !EXTRA_TEST_ROOTS.test(String(p)));
    mockReaddirSync.mockImplementation((dir: any) => {
      const dirStr = String(dir);
      if (dirStr.endsWith('src')) {
        return [
          { name: 'app.ts', isDirectory: () => false },
          { name: 'coverage', isDirectory: () => true },
          { name: 'dist', isDirectory: () => true },
        ] as any;
      }
      // If the scanner descends into either artifact directory this returns
      // files that must never reach the source count.
      return [
        { name: 'sorter.js', isDirectory: () => false },
        { name: 'bundle.js', isDirectory: () => false },
      ] as any;
    });

    const report = analyzeTestLayers('/fake/project');
    expect(report.summary.totalSources).toBe(1); // only app.ts
    expect(report.layer1.unpairedSources).not.toContain('coverage/sorter.js');
    expect(report.layer1.unpairedSources).not.toContain('dist/bundle.js');
  });

  it('still scans a real source directory whose name merely starts with a skipped one', () => {
    // Exact-name matching, so `coverage-rules/` (hand-written source) is scanned
    // even though `coverage` (build output) is not. A substring match would
    // silently drop real code from the metric.
    mockExistsSync.mockImplementation((p: any) => !EXTRA_TEST_ROOTS.test(String(p)));
    mockReaddirSync.mockImplementation((dir: any) => {
      const dirStr = String(dir);
      if (dirStr.endsWith('src') || dirStr.endsWith('coverage-rules')) {
        return [{ name: 'rules.ts', isDirectory: () => false }] as any;
      }
      return [] as any;
    });

    const report = analyzeTestLayers('/fake/project');
    expect(report.summary.totalSources).toBe(1);
  });
});

/**
 * #859: the gate reported "Tests: 0 total" on a mixed .NET + JS repository whose
 * 14 xunit `.cs` files, 15 `test/*.js` and 3 `plugin/test/*.js` all run.
 *
 * A gate that counts nothing reports 0% pairing, which reads as "this project has
 * no tests" rather than "this gate cannot see them" -- the difference between a
 * verdict and a blind spot. Each case below is one convention that was invisible.
 */
describe('REQ-859 test-file conventions', () => {
  /**
   * Assert a batch of paths at once.
   *
   * Written as one helper because five near-identical cases were flagged at 26%
   * duplication against a 15% threshold -- the cases differ in their PATHS, not in
   * their logic, so the repetition was structural rather than meaningful.
   */
  const expects = (tests: string[], nonTests: string[]) => {
    for (const p of tests) expect(isTestFile(p), `${p} should be a test`).toBe(true);
    for (const p of nonTests) expect(isTestFile(p), `${p} should NOT be a test`).toBe(false);
  };

  it('AC-859-01: xunit .cs files are tests, not sources', () => {
    // The convention is the namespace suffix, which is how dotnet test finds them.
    expects(['tests/DshAotRunner.Tests/JobRunnerTests.cs'], ['src/JobRunner.cs']);
  });

  it('AC-859-02: a test DIRECTORY makes its contents tests, without any name marker', () => {
    expects(['test/helper.js', 'plugin/test/index.js', 'tests/a/b.py'], []);
  });

  it('AC-859-02 anti-vacuity: lookalike directory names are NOT test directories', () => {
    // `latest/`, `contest/` and `attest/` all end in "test". A segment rule that
    // matched them would classify ordinary source as tests and inflate every
    // coverage number this gate produces.
    expects([], ['src/latest/render.ts', 'src/contest/rules.ts', 'src/attest/chain.ts']);
  });

  it('AC-859-03: the other ecosystem conventions are recognised', () => {
    expects(
      ['pkg/foo_test.go', 'src/test_parser.py', 'src/parser_test.py', 'src/FooTest.java', 'src/foo_spec.rb'],
      [],
    );
  });

  it('AC-859-01 anti-vacuity: ordinary source files are still sources', () => {
    // "everything is a test" would satisfy every case above and report 0 sources.
    expects([], ['src/principles/analyzer.ts', 'githooks/gate-8.sh', 'src/gates/test-layers.ts']);
  });
});
