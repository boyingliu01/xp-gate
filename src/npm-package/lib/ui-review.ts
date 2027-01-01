import { execSync } from 'child_process';
import { contextualError } from './io-error.js';
import { writeFileSync, readdirSync, statSync } from 'fs';
import { join, relative, extname } from 'path';
import { collectUiMatches, parseRenamedFile } from './ui-detector';

const RESULT_FILE = '.ui-gate-result.json';
const MAX_FALLBACK_WALK_DEPTH = 3;

export interface UiReviewResult {
  commit: string;
  verdict: string;
  expires: string;
  design_review: string;
  browser_qa: string;
  ui_changes_detected: string[];
}

export function getChangedFilesForReview(): string[] {
  let files = '';
  try {
    files = execSync('git diff --cached --name-only && git diff --name-only', { encoding: 'utf8' }).trim();
  } catch {
    console.log('⚠️ No git repo or no changes. Running in current directory.');
  }

  const fileList = parseFileList(files);
  if (fileList.length > 0) {
    return fileList;
  }

  console.log('No files staged or modified. Checking all tracked files.');
  return getFallbackFileList();
}

export function parseFileList(files: string): string[] {
  return files
    .split('\n')
    .map(parseRenamedFile)
    .filter(f => f.length > 0);
}

export function getFallbackFileList(): string[] {
  try {
    return parseFileList(execSync('git ls-files', { encoding: 'utf8' }).trim());
  } catch {
    // Not a git repo — fall back to filesystem scan (cross-platform)
    const UI_EXTENSIONS = new Set(['.ts', '.html', '.css', '.scss', '.tsx', '.vue', '.svelte']);
    const results: string[] = [];

    function handleEntry(entry: string, dir: string, depth: number) {
      if (entry === 'node_modules' || entry === '.git') return;
      const fullPath = join(dir, entry);
      try {
        const st = statSync(fullPath);
        if (st.isDirectory()) walk(fullPath, depth + 1);
        else if (st.isFile() && UI_EXTENSIONS.has(extname(entry))) results.push(relative(process.cwd(), fullPath));
      } catch { /* skip inaccessible entries */ }
    }
    function walk(dir: string, depth: number) {
      if (depth > MAX_FALLBACK_WALK_DEPTH) return;
      try {
        for (const entry of readdirSync(dir)) handleEntry(entry, dir, depth);
      } catch { /* skip inaccessible directories */ }
    }

    walk(process.cwd(), 0);
    return results;
  }
}

export interface UiReviewApprovals {
  designApproved?: boolean;
  browserQaApproved?: boolean;
}

/**
 * Build the result document. Approval is OPT-IN: only an explicit
 * --design-approved AND --browser-qa-approved produce APPROVED. The default is
 * PENDING, so running `xp-gate ui-review` alone can never satisfy Gate UI
 * without a real design review and browser QA.
 */
export function buildUiReviewResult(
  matchedFiles: string[],
  now: Date = new Date(),
  approvals: UiReviewApprovals = {},
): UiReviewResult {
  const commit = getCurrentCommit();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const design = approvals.designApproved === true ? 'APPROVED' : 'PENDING';
  const browser = approvals.browserQaApproved === true ? 'APPROVED' : 'PENDING';

  return {
    commit,
    verdict: design === 'APPROVED' && browser === 'APPROVED' ? 'APPROVED' : 'PENDING',
    expires,
    design_review: design,
    browser_qa: browser,
    ui_changes_detected: matchedFiles,
  };
}

export function writeUiReviewResult(result: UiReviewResult, repoRoot: string = process.cwd()): void {
  const target = join(repoRoot, RESULT_FILE);
  try { writeFileSync(target, JSON.stringify(result, null, 2) + '\n', 'utf8'); }
  catch (err) { throw contextualError(`cannot write ${target}`, err); }
}

function getCurrentCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return 'no-commit';
  }
}

export function main(): void {
  console.log('═══ xp-gate ui-review ═══');
  console.log('');

  const fileList = getChangedFilesForReview();
  const result = collectUiMatches(fileList);

  if (!result.isUiSprint) {
    console.log('ℹ️ No UI changes detected in staged/modified files.');
    console.log('  Nothing to review. Exiting.');
    process.exit(0);
  }

  console.log(`🎨 UI changes detected (${result.matchedFiles.length} files):`);
  result.matchedFiles.forEach(f => console.log(`  - ${f}`));
  console.log('');

  const argv = process.argv.slice(2);
  const designApproved = argv.includes('--design-approved');
  const browserQaApproved = argv.includes('--browser-qa-approved');

  console.log('Review steps required before approval:');
  console.log('  1. Run /design-review in your AI agent session');
  console.log('  2. Run /qa or /qa-only in your AI agent session');
  console.log('  3. Re-run with --design-approved --browser-qa-approved ONLY after both passed');
  console.log('');

  const uiResult = buildUiReviewResult(result.matchedFiles, new Date(), { designApproved, browserQaApproved });
  writeUiReviewResult(uiResult);

  if (uiResult.verdict === 'APPROVED') {
    console.log(`✅ Generated ${RESULT_FILE} with APPROVED verdict`);
  } else {
    console.log(`⚠️  Generated ${RESULT_FILE} with PENDING verdict (NOT approved)`);
    console.log('   Gate UI will reject this push until design_review and browser_qa are APPROVED.');
    console.log('   Run xp-gate ui-review --design-approved --browser-qa-approved after the reviews pass.');
  }
  console.log(`   Commit: ${uiResult.commit}`);
  console.log(`   Expires: ${uiResult.expires}`);
  console.log('');
  console.log('Then: git push (pre-push will validate this file)');
}

if (require.main === module) {
  main();
}
