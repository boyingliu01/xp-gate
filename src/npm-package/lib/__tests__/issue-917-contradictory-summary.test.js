/**
 * @test REQ-917 `xp-gate principles` must never print a summary line that
 *       contradicts the summary immediately above it, and its exit status must
 *       reflect the verdict it printed.
 * @intent `src/principles/index.ts` ends with
 *
 *           main(args).then(exitCode => { if (exitCode !== 0) process.exit(exitCode); })
 *
 *         On a clean exit the promise RESOLVES, no `process.exit` is scheduled,
 *         the event loop drains and Node leaves with status 0. Every path that
 *         did not call `process.exit` — 0 (clean) and, crucially, the default
 *         0 for anything that resolves — therefore reports success.
 *
 *         Measured on a two-file fixture with three `info` violations:
 *
 *             PASS            <- formatSummary: errors + warnings === 0
 *             3 violations total
 *             ✓ No violations found   <- formatConsole, from violations.length === 0
 *             exit 0
 *
 *         The issue attributed this to `stdio: 'inherit'` in lib/principles.js
 *         letting a child summary leak. That is not the mechanism here: the child
 *         is src/principles/index.ts itself, it emits ONE console report, and
 *         both contradictory lines come from that single report. The `inherit`
 *         call and the status-0 path are two independent defects that happen to
 *         share a symptom; this file pins the one the user actually sees.
 *
 *         The two lines disagree because the console reporter and the summary
 *         reporter read DIFFERENT FIELDS for the same question: `formatSummary`
 *         asks the alphabetic severity counts (info does not block), while
 *         `formatConsole` asks `violations.length` (info counts). The alphabetic
 *         rule was narrowed deliberately (#764: info noise must not block a
 *         commit), so the empty headline is the side that is wrong — deleting the
 *         only line that says work WAS found is the fail-open direction (#623).
 * @covers AC-917-01, AC-917-02, AC-917-03, AC-917-04
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CLI = path.join(REPO_ROOT, 'src', 'npm-package', 'bin', 'xp-gate.js');

/**
 * A directory holding one file with `info` findings and nothing blocking.
 *
 * The function has 8 parameters, over too-many-params' threshold of 7 (info), so
 * the run produces violations with `errorCount === 0 && warningCount === 0` —
 * the exact combination whose two summaries disagree.
 */
function writeInfoOnlyProject() {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-917-'));
    fs.writeFileSync(path.join(dir, 'noise.ts'), [
      'export function tally(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number): number {',
      '  return a + b + c + d + e + f + g + h;',
      '}',
      '',
    ].join('\n'));
    return dir;
  } catch (err) {
    throw new Error(`cannot build the info-only project fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * Run the shipped CLI, capturing stdout/stderr and the exit status.
 * @param {string[]} args argv after `xp-gate`
 * @param {string} cwd working directory
 * @returns {{stdout: string, stderr: string, status: number|null}}
 */
function runCli(args, cwd) {
  try {
    const res = spawnSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
    });
    if (res.error) throw res.error;
    return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status };
  } catch (err) {
    throw new Error(`cannot run the xp-gate CLI: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('#917 the console summary must agree with itself', () => {
  let dir;

  beforeAll(() => {
    dir = writeInfoOnlyProject();
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('AC-917-01: a run that found violations never prints "No violations found"', () => {
    const { stdout } = runCli(['principles', '.'], dir);

    expect(stdout).toMatch(/\d+ violations total/);
    expect(stdout).not.toMatch(/^\s*✓ No violations found$/m);
    expect(stdout).not.toMatch(/No violations found(?! in the files that were analysed)/);
  });

  test('AC-917-02: at most one verdict line is printed per run', () => {
    // Two "verdict-ish" lines in one report is the shape being removed: whichever
    // the reader trusts, the other half of the report contradicts it.
    const { stdout } = runCli(['principles', '.'], dir);

    const passes = stdout.match(/^\s*PASS\s*$/gm) || [];
    const cleanClaims = stdout.match(/No violations found/g) || [];
    expect(passes.length).toBeLessThanOrEqual(1);
    expect(cleanClaims.length).toBe(0);
  });

  test('AC-917-03: the exit status never contradicts the printed summary', () => {
    // `status` is null when the child was killed; that is "no verdict", not a
    // pass, and must not be read as one.
    const { stdout, status } = runCli(['principles', '.'], dir);
    const printedFail = /^\s*FAIL\s*$/m.test(stdout);
    const printedPass = /^\s*PASS\s*$/m.test(stdout);

    expect(status).not.toBeNull();
    if (printedPass) expect([0, 2]).toContain(status);
    if (printedFail) expect(status).not.toBe(0);
  });

  test('AC-917-04: a genuinely clean directory still reports clean, exit 0', () => {
    // The override must not turn every run red: the honest clean case is the
    // one this rule could most easily break. A clean run prints the headline and
    // `Files checked: 1`; it has no summary block, so PASS/FAIL is not asserted
    // here — the thing that must survive is that a clean run still says clean.
    const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-917-clean-'));
    try {
      fs.writeFileSync(path.join(clean, 'clean.ts'), 'export const answer = 42;\n');
      const { stdout, status } = runCli(['principles', '.'], clean);
      expect(stdout).toMatch(/✓ No violations found/);
      expect(stdout).not.toMatch(/^\s*FAIL\s*$/m);
      expect(stdout).toMatch(/Files checked: 1/);
      expect(status).toBe(0);
    } finally {
      fs.rmSync(clean, { recursive: true, force: true });
    }
  });
});
