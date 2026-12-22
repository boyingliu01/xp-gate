/**
 * @test REQ-952 The TypeScript gate timeout must be configurable, and a timeout
 *       must not be reported as a failure.
 * @intent Measured in the issue across 46 repositories: 15 timed out against a bare
 *         120000 ms budget — Gate 10 on 12, Gate 3 on 5 — once #937 let the gates
 *         see the real tree instead of an empty list. On one repository Gate 10 took
 *         98 s of the 120 s, and the same command under the three-way concurrency
 *         used for batch audits timed out where it had succeeded when idle. The
 *         verdict therefore depended on how busy the machine was.
 *
 *         The second defect is the one this repository keeps removing: ETIMEDOUT
 *         was counted as `failed`, which claims a judgement that was never made.
 *         It now returns the NOT_CHECKED code, so the tally says "not checked".
 * @covers AC-952-01, AC-952-02, AC-952-03
 */
const fs = require('node:fs');
const path = require('node:path');

const RUNNER = path.join(__dirname, '..', 'gate-runner.js');
const CHECK = path.join(__dirname, '..', 'check-tally.js');

/** The runner's source, for assertions about defaults and wording. */
function runnerSource() {
  let text;
  try {
    text = fs.readFileSync(RUNNER, 'utf8');
  } catch (err) {
    // Skipping an unreadable file would shrink the population silently, which is
    // the failure mode these guards exist to prevent.
    throw new Error(`cannot read gate-runner.js: ${err instanceof Error ? err.message : String(err)}`);
  }
  return text;
}

describe('#952 the TS gate timeout', () => {
  it('AC-952-01: the budget is overridable through an environment variable', () => {
    const src = runnerSource();
    expect(src).toMatch(/XP_GATE_TS_TIMEOUT_MS/);
    // And the bare constant that could never be overridden is gone.
    expect(src).not.toMatch(/^const TS_GATE_TIMEOUT_MS = 120000;$/m);
  })

  it('AC-952-02: a timeout reports NOT CHECKED, not a failure', () => {
    const src = runnerSource();
    expect(src).toMatch(/ETIMEDOUT/);
    expect(src).toMatch(/No verdict was reached/);
    expect(src).toMatch(/return GATE_NOT_CHECKED_EXIT/);
  })

  it('AC-952-03: the runner and the tally share one NOT_CHECKED code', () => {
    // The number is a contract between the runner and the tally, so compare the
    // runtime values each module actually exposes, not source text.
    const shared = require(path.join(__dirname, '..', 'gate-exit-codes.js'));
    const runner = require(RUNNER);
    const tally = require(CHECK);
    expect(runner.GATE_NOT_CHECKED_EXIT).toBe(shared.GATE_NOT_CHECKED_EXIT);
    // check-tally re-exports the codes (check.js imports them from there), so the
    // re-export is a public contract worth pinning alongside the shared module.
    expect(tally.GATE_NOT_CHECKED_EXIT).toBe(shared.GATE_NOT_CHECKED_EXIT);
    expect(tally.GATE_WARN_EXIT).toBe(shared.GATE_WARN_EXIT);
  })

  it('AC-952-04: the default is at least triple the slowest measurement', () => {
    // The issue's slowest single-gate measurement was 98 s against a 120 s budget.
    const src = runnerSource();
    const match = src.match(/const DEFAULT_MS = (\d+);/);
    expect(match).not.toBeNull();
    expect(Number(match[1])).toBeGreaterThanOrEqual(294000);
  })

  it('AC-952-05: an unusable value is ignored, not honoured', () => {
    // A NaN budget makes the timer fire immediately: every gate would become an
    // instant timeout while looking configured.
    const src = runnerSource();
    expect(src).toMatch(/not a positive number of milliseconds/);
    expect(src).toMatch(/Number\.isFinite\(parsed\)/);
  })
})
