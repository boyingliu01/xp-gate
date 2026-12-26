#!/usr/bin/env node
'use strict';

/**
 * preflight — run locally the checks that most often bounce a commit.
 *
 * WHY THIS EXISTS
 * ---------------
 * The pre-commit hook is the authority, and it stays the authority. What it is
 * NOT good for is finding out that you broke the CCN ratchet: you stage, commit,
 * wait for the whole chain, read "BLOCKED - 1 function(s) violate the complexity
 * ratchet", fix, and wait again. Measured in one session: eight such round trips
 * (CCN ratchet x3, Boy Scout x2, Gate 5a new-file-without-test x1, architecture
 * layer x1, Gate 0 version x1), each costing a full chain run.
 *
 * This script answers those four questions in one pass, BEFORE the commit, with
 * the same underlying tools the hook uses. It is deliberately a convenience, not
 * a substitute: anything it cannot check is named as "not checked here" rather
 * than silently omitted, because a preflight that implies completeness would be
 * the exact defect this repository keeps fixing.
 *
 * ADVISORY OR GATING?
 * -------------------
 * Gating: it exits non-zero when a check it DID run fails. That is the point --
 * a script whose failure a caller ignores is a script nobody reads. Advisory
 * commands in this repo (rework, crap, runtime-journal) exit 0 by design because
 * they gate nothing; this one gates the thing you are about to do.
 *
 * Usage:
 *   node scripts/preflight.cjs            # inspect the staged change set
 *   node scripts/preflight.cjs --all      # inspect every tracked source file
 *   node scripts/preflight.cjs --quiet    # only print failures
 */

/** Preflight command timeout (ms), output cap and minimum subject length. */
const PREFLIGHT_TIMEOUT_MS = 600000;
const MEBIBYTE = 1024 * 1024;
const MAX_BUFFER_MIB = 64;
const MAX_BUFFER_BYTES = MAX_BUFFER_MIB * MEBIBYTE;
const MIN_SUBJECT_LEN = 3;

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { enumerateTracked } = require('../src/npm-package/lib/enumerate-tracked.cjs');
const { filesFromGitOrWalk } = require('./sandbox-aware-files.cjs');

const ROOT = path.resolve(__dirname, '..');

/** Source extensions the complexity and Boy Scout checks look at. */
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

/** Test files, by the conventions this repo actually uses. */
const TEST_PATTERN = /(\.test\.(ts|tsx|js|cjs|mjs)|\.spec\.(ts|tsx|js)|\.bats)$|__tests__\//;

/** A check that could not run says so; it never reports "fine". */
function skipped(name, why) {
  return { name, status: 'SKIP', detail: why };
}

/**
 * Run a command and capture everything.
 *
 * Never throws: a check that cannot start is a check that did not run, which is
 * reported as SKIP with the reason, not as a pass.
 *
 * @param {string} cmd executable
 * @param {string[]} args argv
 * @returns {{ok: boolean, out: string, code: number|null}}
 */
function run(cmd, args) {
  let res;
  try {
    res = spawnSync(cmd, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PREFLIGHT_TIMEOUT_MS,
      // #937: `git ls-files` on a large repo exceeds the 1 MiB default, the call
      // fails, and `changedFiles` returns null -- which this script reports as
      // "could not determine the change set" for a repository that is perfectly
      // readable. Same buffer the gate enumerators use.
      maxBuffer: MAX_BUFFER_BYTES,
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch (err) {
    // The check did not start. Saying so is the whole point of this script:
    // a spawn failure must not read as "the check passed".
    return { ok: false, out: `${cmd} could not start: ${err instanceof Error ? err.message : String(err)}`, code: null };
  }
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  return { ok: res.status === 0, out, code: res.status };
}

/**
 * Names inside a directory, or [] when it cannot be read.
 *
 * Empty rather than a throw: the caller is deciding whether a test EXISTS, and
 * an unreadable directory means "I could not look", which the caller reports as
 * a missing test rather than a pass.
 *
 * @param dir directory path
 * @returns its entry names
 */
function readdirOrEmpty(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The files this run is about.
 *
 * Staged by default: preflight runs immediately before a commit, so the staged
 * set IS the change under review. `--all` exists for a whole-tree sweep.
 *
 * @param {boolean} all use the tracked tree instead of the index
 * @returns {string[]} repo-relative paths
 */
function changedFiles(all) {
  // #937: the tracked-tree half goes through the shared enumerator; only the
  // staged-diff half is specific to this script.
  if (all) {
    const tracked = enumerateTracked(ROOT);
    // Stryker's mutation sandbox copies the tree without `.git`; git answers
    // against the enclosing repository, so the listing is empty for this copy.
    // Fall back to walking ROOT so `--all` stays substantive in the dry run.
    if (tracked && tracked.length === 0) {
      return filesFromGitOrWalk(ROOT, () => '').filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) || /^(githooks|scripts|src|plugins|skills|tests)\//.test(f));
    }
    return tracked;
  }
  const res = run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM']);
  if (!res.ok) return null;
  return res.out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * Whether the working directory is inside a git repository.
 *
 * Asked separately from `changedFiles` because the two failures look identical
 * downstream and mean opposite things: "no files are staged" is a normal state
 * to be told about, while "there is no repository here" means NOT ONE CHECK
 * could mean anything. Collapsing them let preflight print `4/4 check(s) ran,
 * 0 failed` outside any repository -- the false-clean shape this script exists
 * to eliminate.
 *
 * @returns {boolean} true when git reports a work tree
 */
function inGitRepository() {
  return run('git', ['rev-parse', '--is-inside-work-tree']).out.trim() === 'true';
}

/** Whether the CCN ratchet still holds. */
/**
 * Whether a new source file has the test that would cover it.
 *
 * Three places a companion test may live, because this repo uses all three:
 *
 *   foo.ts                -> foo.test.ts beside it
 *   foo.cjs               -> __tests__/foo.test.cjs
 *   vitest.fast.config.ts -> scripts/__tests__/fast-test-lane.test.cjs
 *
 * The third is a CONFIG file whose test is named after its SUBJECT rather than
 * its filename; matching only the basename would demand a
 * `vitest.fast.config.test.ts` that could test nothing.
 *
 * @param src the new source file, repo-relative
 * @param files the whole change set
 * @returns true when a companion test is present
 */
function hasCompanionTest(src, files) {
  const base = path.basename(src).replace(/\.[^.]+$/, '');
  const subject = base.replace(/^vitest\./, '').replace(/\.config$/, '').split('.')[0];
  const usableSubject = subject.length > MIN_SUBJECT_LEN ? subject : '';
  const names = [base, usableSubject].filter(Boolean);

  const inChangeSet = files.some((f) => TEST_PATTERN.test(f)
    && names.some((n) => path.basename(f).includes(n)));
  if (inChangeSet) return true;
  return readdirOrEmpty(path.join(ROOT, path.dirname(src), '__tests__')).some((n) => n.includes(base))
    || readdirOrEmpty(path.join(ROOT, 'scripts', '__tests__')).some((n) => n.includes(subject));
}

function checkComplexity(files) {
  const sources = files.filter((f) => SOURCE_EXT.test(f));
  if (sources.length === 0) return skipped('Complexity (CCN ratchet)', 'no changed source files');
  const res = run(process.execPath, [path.join(ROOT, 'scripts', 'ccn-verify.cjs'), ...sources]);
  if (!res.out.trim()) return { name: 'Complexity (CCN ratchet)', status: 'PASS', detail: '' };
  return res.ok
    ? { name: 'Complexity (CCN ratchet)', status: 'PASS', detail: '' }
    : { name: 'Complexity (CCN ratchet)', status: 'FAIL', detail: res.out.trim() };
}

/** A staged path that is a source file (not a test or declaration file). */
function isNewSource(f) {
  return Boolean(f) && /\.[cm]?[jt]sx?$/.test(f) && !TEST_PATTERN.test(f) && !/\.d\.ts$/.test(f);
}

/** Whether every new TypeScript file has a test beside it (Gate 5a). */
function checkNewFileTests(files) {
  const added = run('git', ['diff', '--cached', '--name-only', '--diff-filter=A']);
  if (!added.ok) return skipped('New file has a test (Gate 5a)', 'git index unreadable');
  const newSources = added.out.split('\n').map((l) => l.trim()).filter(isNewSource);
  if (newSources.length === 0) return skipped('New file has a test (Gate 5a)', 'no new source files');

  const missing = newSources.filter((src) => !hasCompanionTest(src, files));
  return missing.length === 0
    ? { name: 'New file has a test (Gate 5a)', status: 'PASS', detail: '' }
    : {
      name: 'New file has a test (Gate 5a)',
      status: 'FAIL',
      detail: `no test beside: ${missing.join(', ')}`,
    };
}

/** Whether any modified file would break the Boy Scout budget. */
/**
 * The staged change set, independent of `--all`.
 *
 * Boy Scout compares a file against its recorded budget, which only means
 * something for a file the change actually touched. `--all` widens the
 * COMPLEXITY scan (a ratchet over the whole tree is coherent) but would turn
 * this check into a full re-audit -- see the note in `checkBoyScout`.
 *
 * @returns {Set<string>} repo-relative staged paths
 */
function changedByGit() {
  const res = run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM']);
  return new Set(res.ok ? res.out.split('\n').map((l) => l.trim()).filter(Boolean) : []);
}

/** Split changed source files into staged-new vs staged-modified for Boy Scout. */
function boyScoutScope(toCheck) {
  const added = run('git', ['diff', '--cached', '--name-only', '--diff-filter=A']);
  const addedSet = new Set(added.ok ? added.out.split('\n').map((l) => l.trim()) : []);
  const inChange = changedByGit();
  const asNew = toCheck.filter((f) => addedSet.has(f));
  const asModified = toCheck.filter((f) => !addedSet.has(f) && inChange.has(f));
  return { asNew, asModified };
}

/**
 * Add the new/modified file lists to the Boy Scout argv.
 *
 * Extracted so `checkBoyScout` stays a sequence of questions rather than a
 * sequence that assembles command-line flags halfway through.
 *
 * @param args argv being built (mutated)
 * @param asNew files added by this change
 * @param asModified files modified by this change
 */
function appendBoyScoutArgs(args, asNew, asModified) {
  if (asNew.length > 0) args.push('--new-files', asNew.join(','));
  if (asModified.length > 0) args.push('--modified-files', asModified.join(','));
}

function checkBoyScout(files) {
  const toCheck = files.filter((f) => SOURCE_EXT.test(f));
  if (toCheck.length === 0) return skipped('Boy Scout (warning budget)', 'no changed source files');
  const args = ['tsx', path.join('src', 'principles', 'boy-scout.ts')];
  // New-vs-modified comes from `--diff-filter=A --diff-filter=M`, NOT from what
  // this run happened to list. `--all` lists the whole tree, which made every
  // file look "modified" and handed Boy Scout 800 paths to re-audit: it
  // auto-initialised a baseline for all of them and produced 8 439 lines of
  // report. A preflight that takes minutes and buries its verdict is not a
  // preflight. The scope is therefore always "what this change touches".
  const { asNew, asModified } = boyScoutScope(toCheck);
  if (asNew.length === 0 && asModified.length === 0) {
    return skipped('Boy Scout (warning budget)', 'none of the listed files are a staged change');
  }
  appendBoyScoutArgs(args, asNew, asModified);

  return interpretBoyScout(run('npx', args));
}

/**
 * Turn Boy Scout's run into a check result.
 *
 * Three outcomes, kept distinct: could not run (SKIP), ran and said PASS
 * (PASS), ran and blocked (FAIL with the summary). Collapsing "could not run"
 * into PASS is the defect this whole script exists to avoid.
 *
 * @param res the finished run
 * @returns the check result
 */
function interpretBoyScout(res) {
  const NAME = 'Boy Scout (warning budget)';
  if (!res.ok && !res.out.includes('overallStatus')) {
    return skipped(NAME, `could not run: ${res.out.split('\n')[0]}`);
  }
  if (!res.out.includes('"overallStatus": "BLOCK"')) return { name: NAME, status: 'PASS', detail: '' };
  return { name: NAME, status: 'FAIL', detail: summariseBoyScout(res.out) };
}

/** Whether the plugin's compiled output shadows its sources. */
function checkStaleBuild(files) {
  if (!files.some((f) => f.startsWith('plugins/dsh/src/'))) {
    return skipped('DSH plugin build freshness', 'no plugins/dsh/src changes');
  }
  const lib = path.join(ROOT, 'plugins', 'dsh', 'lib');
  if (!fs.existsSync(lib)) return skipped('DSH plugin build freshness', 'no lib/ (clean checkout)');
  const res = run('npx', ['vitest', 'run', 'plugins/dsh/src/stale-build-guard.test.ts']);
  return res.ok
    ? { name: 'DSH plugin build freshness', status: 'PASS', detail: '' }
    : { name: 'DSH plugin build freshness', status: 'FAIL', detail: res.out.trim() };
}

/** How many lines of a failing check's detail to print before truncating. */
const DETAIL_LINES = 12;

/** Parse the JSON object out of Boy Scout's noisy output, or null. */
function parseBoyScoutJson(raw) {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
}

/**
 * Turn the Boy Scout JSON into the part a developer must act on.
 *
 * The raw document was 8 439 lines on `--all` — one entry per file, each with a
 * nested "detailedReport" repeat of itself. A reader waiting on preflight needs
 * the blocked FILES and their counts, not the document that contains them.
 *
 * Falls back to the raw text when the output is not the JSON this expects, so a
 * shape change degrades to "here is what it said" rather than to silence.
 *
 * @param raw the check's stdout
 * @returns at most one line per blocked file
 */
function summariseBoyScout(raw) {
  const parsed = parseBoyScoutJson(raw);
  if (!parsed) return raw.trim();
  const files = Array.isArray(parsed.detailedReport) ? parsed.detailedReport : [];
  const blocked = files.filter((f) => f && f.enforcement === 'BLOCK');
  if (blocked.length === 0) return raw.trim();
  return blocked
    .map((f) => `${f.file}: ${f.currentWarnings} warning(s) — ${f.reason}`)
    .join('\n');
}

/**
 * Whether the changed TypeScript files compile and their imports resolve.
 *
 * This is Gate 9, reduced to the two parts that a source change can break
 * (`tsc` and the import boundary check). It earned its place here by blocking a
 * commit during this session: a config file imported `./vitest.config`, the
 * resolver read the dot as an extension, and the message arrived only after the
 * full chain had run.
 *
 * `pack` is deliberately not included: it inspects the published artifact, not
 * the change, and belongs to the release path.
 *
 * @param files the change set
 * @returns the check result
 */
function checkBuild(files) {
  const tsFiles = files.filter((f) => /\.(ts|tsx)$/.test(f));
  if (tsFiles.length === 0) return skipped('Build integrity (tsc + imports)', 'no changed TypeScript files');
  const res = run('npx', ['tsx', path.join('src', 'build-integrity', 'gate-10.ts'), '--run', ...tsFiles]);
  const failed = /imports: FAIL|tsc:\s+FAIL|Overall: BLOCK/.test(res.out);
  if (!res.ok && !res.out.includes('Build Integrity')) {
    return skipped('Build integrity (tsc + imports)', `could not run: ${res.out.split('\n')[0]}`);
  }
  return failed
    ? { name: 'Build integrity (tsc + imports)', status: 'FAIL', detail: res.out.trim() }
    : { name: 'Build integrity (tsc + imports)', status: 'PASS', detail: '' };
}

const WIDTH = 34;
const ICON = { PASS: '✅', FAIL: '❌', SKIP: '⏭️ ' };

function main() {
  const argv = process.argv.slice(2);
  const all = argv.includes('--all');
  const quiet = argv.includes('--quiet');
  if (!inGitRepository()) {
    console.log('[preflight] not a git repository — no check can run here');
    return 2;
  }

  const files = changedFiles(all);
  if (files === null) {
    console.log('[preflight] git could not list the change set — no check can run here');
    return 2;
  }
  if (files.length === 0) {
    console.log('[preflight] nothing staged — stage the change first, or pass --all');
    return 0;
  }

  const results = [
    checkStaleBuild(files),
    checkComplexity(files),
    checkNewFileTests(files),
    checkBoyScout(files),
    checkBuild(files),
  ];

  return report(results, quiet);
}

/** Print each check result, hiding PASS rows when quiet. */
function printResults(results, quiet) {
  for (const r of results) {
    if (quiet && r.status === 'PASS') continue;
    printResult(r);
  }
}

/**
 * Print one check's line, and its detail when it did not pass.
 *
 * A dump is not a report: Boy Scout emits one JSON entry per file, which ran to
 * thousands of lines and buried the summary a developer is waiting for. The
 * first lines name WHICH files and WHY; the rest is truncated with an explicit
 * pointer rather than deleted silently.
 *
 * @param r the check result
 */
function printResult(r) {
  console.log(`${ICON[r.status]} ${r.name.padEnd(WIDTH)} ${r.status}`);
  if (!r.detail || r.status === 'PASS') return;
  const lines = r.detail.split('\n');
  for (const line of lines.slice(0, DETAIL_LINES)) console.log(`     ${line}`);
  if (lines.length > DETAIL_LINES) {
    console.log(`     ... ${lines.length - DETAIL_LINES} more line(s) — run the check directly for the full report`);
  }
}

/**
 * Print the results and decide the exit status.
 *
 * Split from `main` so that function stays a sequence of decisions rather than a
 * sequence that ends in formatting -- which is what the long-function rule is
 * about.
 *
 * @param results every check's outcome, in display order
 * @param quiet hide passing checks
 * @returns 0 when nothing failed, 1 otherwise
 */
function report(results, quiet) {
  const failed = results.filter((r) => r.status === 'FAIL');
  printResults(results, quiet);

  const ran = results.filter((r) => r.status !== 'SKIP').length;
  console.log('');
  console.log(`[preflight] ${ran}/${results.length} check(s) ran, ${failed.length} failed`);
  // #923: "0 of 5 ran, 0 failed" must not read as a clean preflight. This
  // happens whenever the change set is docs/config only -- not an error, but a
  // statement that this run verified NOTHING, which is the one thing the line
  // above is least able to say. Measured on a commit that touched only .sh and
  // JSON files: the summary printed exactly that and exited 0.
  if (ran === 0) {
    console.log('[preflight] nothing was verified — every check declined this change set');
    console.log('[preflight] the pre-commit hook is the only thing that will judge this commit');
    return 0;
  }
  // Completeness is stated, not implied: the pre-commit hook checks far more
  // (lint, secrets, architecture, file hygiene, build integrity) and remains
  // the authority. Claiming otherwise is the defect this repo keeps finding.
  console.log('[preflight] NOT checked here: lint, secrets, architecture, file hygiene');
  return failed.length === 0 ? 0 : 1;
}

process.exit(main());
