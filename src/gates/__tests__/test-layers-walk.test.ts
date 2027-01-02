/**
 * @test REQ-859
 * @intent The walk, not the classifier. `test-layers.test.ts` mocks `fs` at module
 *         scope so its cases can build directory shapes by hand -- which also means
 *         it cannot answer "does the walker LOOK in the right places". That gap is
 *         exactly where #859 lived: `isTestFile` was extended but the walker still
 *         read only `src/` and only `.ts`/`.js`.
 *
 *         So these cases use a real temporary directory and the real filesystem.
 * @covers AC-859-04
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { analyzeTestLayers } from '../test-layers';

describe('REQ-859 what the walk actually reaches', () => {
  it('AC-859-04: tests outside src/ are found', () => {
    // Driven through the real walker on a real directory: a mock that claims
    // every path exists cannot show whether the walker looks in the right places.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl859-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests', 'Suite'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'tests', 'Suite', 'FooTests.cs'), 'public class FooTests {}\n');

      const report = analyzeTestLayers(dir);
      expect(report.summary.totalSources).toBe(1);
      expect(report.summary.totalTests).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-859-04 anti-vacuity: a repo with only src/ is unaffected', () => {
    // The extra roots must cost nothing when they are absent -- and must not
    // invent files when they are.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl859b-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'src', 'app.test.ts'), 'test("a", () => {});\n');

      const report = analyzeTestLayers(dir);
      expect(report.summary.totalSources).toBe(1);
      expect(report.summary.totalTests).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds tests under a nested package directory (e.g. tool/test)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl859c-'));
    try {
      fs.mkdirSync(path.join(dir, 'tool', 'lib'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tool', 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tool', 'lib', 'runner.js'), 'module.exports = {};\n');
      fs.writeFileSync(path.join(dir, 'tool', 'test', 'run.js'), 'test("a", () => {});\n');

      const report = analyzeTestLayers(dir);
      expect(report.summary.totalTests).toBe(1);
      expect(report.summary.unitTests).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
