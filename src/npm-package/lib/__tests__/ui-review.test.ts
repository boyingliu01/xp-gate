/**
 * @test ui-review
 * @intent Verify UI review file generation helpers
 * @covers UI-REVIEW-001
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { ensureDir, readText, removeTree, writeText } from './helpers/fs-fixture.js';
import { join } from 'path';

vi.mock('child_process', () => ({
  execSync: vi.fn(),
}));

const mockExecSync = vi.mocked(execSync);
const TEST_DIR = join(process.cwd(), '.ui-review-test');


describe('ui-review', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    if (existsSync(TEST_DIR)) {
      removeTree(TEST_DIR);
    }
    ensureDir(TEST_DIR);
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      removeTree(TEST_DIR);
    }
  });

  it('should parse file list and renamed paths', async () => {
    const { parseFileList } = await import('../ui-review');
    expect(parseFileList('views/a.html → views/b.html\n\nsrc/auth.ts\n')).toEqual([
      'views/b.html',
      'src/auth.ts',
    ]);
  });

  it('should return changed files from staged and modified diff', async () => {
    mockExecSync.mockReturnValue('src/components/Button.tsx\nviews/index.html\n');
    const { getChangedFilesForReview } = await import('../ui-review');
    expect(getChangedFilesForReview()).toEqual(['src/components/Button.tsx', 'views/index.html']);
  });

  it('should fall back to tracked files when no changes are present', async () => {
    mockExecSync
      .mockReturnValueOnce('')
      .mockReturnValueOnce('src/components/Fallback.tsx\n');
    const { getChangedFilesForReview } = await import('../ui-review');
    expect(getChangedFilesForReview()).toEqual(['src/components/Fallback.tsx']);
  });

  it('should fall back to filesystem scan when git ls-files fails', async () => {
    // Set up a temp directory with known UI files for the filesystem walk
    const scanDir = join(TEST_DIR, 'scan-test');
    ensureDir(join(scanDir, 'views'));
    ensureDir(join(scanDir, 'src'));
    if (!existsSync(join(scanDir, 'views', 'index.html'))) writeText(join(scanDir, 'views', 'index.html'), '<html></html>');
    writeText(join(scanDir, 'src', 'app.ts'), 'export const x = 1;');

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(scanDir);
    mockExecSync
      .mockReturnValueOnce('')                         // git diff → no changes
      .mockImplementationOnce(() => { throw new Error('not git'); }); // git ls-files fails

    const { getChangedFilesForReview } = await import('../ui-review');
    const result = getChangedFilesForReview();
    // Should find files via filesystem walk (cross-platform, no find command)
    expect(result).toContain('views/index.html'.replace(/\//g, require('path').sep));
    expect(result).toContain('src/app.ts'.replace(/\//g, require('path').sep));
    expect(result.length).toBe(2);
    cwdSpy.mockRestore();
  });

  it('defaults to PENDING so running ui-review alone cannot approve a push', async () => {
    mockExecSync.mockReturnValue('abc123\n');
    const { buildUiReviewResult } = await import('../ui-review');
    const now = new Date('2026-06-02T00:00:00.000Z');
    const result = buildUiReviewResult(['views/index.html'], now);
    expect(result).toMatchObject({
      commit: 'abc123',
      verdict: 'PENDING',
      design_review: 'PENDING',
      browser_qa: 'PENDING',
      ui_changes_detected: ['views/index.html'],
    });
    expect(result.expires).toBe('2026-06-03T00:00:00.000Z');
  });

  it('requires explicit design and browser QA approval for APPROVED', async () => {
    mockExecSync.mockReturnValue('abc123\n');
    const { buildUiReviewResult } = await import('../ui-review');
    const now = new Date('2026-06-02T00:00:00.000Z');
    const partial = buildUiReviewResult(['views/index.html'], now, { designApproved: true });
    expect(partial.verdict).toBe('PENDING');
    expect(partial.design_review).toBe('APPROVED');
    expect(partial.browser_qa).toBe('PENDING');
    const result = buildUiReviewResult(['views/index.html'], now, { designApproved: true, browserQaApproved: true });
    expect(result).toMatchObject({
      commit: 'abc123',
      verdict: 'APPROVED',
      design_review: 'APPROVED',
      browser_qa: 'APPROVED',
      ui_changes_detected: ['views/index.html'],
    });
    expect(result.expires).toBe('2026-06-03T00:00:00.000Z');
  });

  it('should run main and exit 0 when no UI changes are detected', async () => {
    mockExecSync.mockReturnValue('src/auth.ts\n');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { main } = await import('../ui-review');
    main();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(logSpy).toHaveBeenCalledWith('ℹ️ No UI changes detected in staged/modified files.');
    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('should run main and write result when UI changes are detected', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(TEST_DIR);
    mockExecSync
      .mockReturnValueOnce('views/index.html\n')
      .mockReturnValueOnce('abc123\n');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { main } = await import('../ui-review');
    main();
    expect(existsSync(join(TEST_DIR, '.ui-gate-result.json'))).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Generated .ui-gate-result.json'));
    cwdSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('should write .ui-gate-result.json', async () => {
    const { writeUiReviewResult } = await import('../ui-review');
    const result = {
      commit: 'abc123',
      verdict: 'APPROVED',
      expires: '2026-06-03T00:00:00.000Z',
      design_review: 'APPROVED',
      browser_qa: 'APPROVED',
      ui_changes_detected: ['views/index.html'],
    };
    writeUiReviewResult(result, TEST_DIR);
    const parsed = JSON.parse(readText(join(TEST_DIR, '.ui-gate-result.json')));
    expect(parsed.ui_changes_detected).toEqual(['views/index.html']);
  });
});
