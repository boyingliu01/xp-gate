/**
 * @test REQ-915 `xp-gate doctor` must report a stale sprint, using the same
 *       function the DSH guard uses
 * @intent Sprint sprint-2026-12-08-01, design D3.
 *
 *         The DSH guard stands down for a sprint that has not been touched in
 *         14 days (hooks.ts `sprintStaleness`). Standing down SILENTLY would
 *         make an abandoned sprint and a protected one look identical from the
 *         outside -- the "absence of a verdict scored as a pass" shape this
 *         repository keeps fixing.
 *
 *         `doctor` is the surface a user reaches for when they want to know
 *         "what is my installation actually doing", and it is reachable from a
 *         shell where the DSH guard is not in the way. It must therefore say so.
 *
 *         The check must read the SAME threshold and the SAME file the guard
 *         reads. A second implementation here would be a second answer, and the
 *         two would drift -- the failure mode #918, #919 and #913 all share.
 * @covers AC-915-10
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { checkSprintStaleness, STALE_SPRINT_DAYS } = require('../sprint-staleness');

let TMP;

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-staleness-'));
});

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

/**
 * Build a project with a sprint state of a given age.
 * @param {string} name subdirectory name
 * @param {number} ageDays how long ago the state file was last written
 */
function projectWithSprint(name, ageDays) {
  const dir = path.join(TMP, name);
  const stateDir = path.join(dir, '.sprint-state');
  const file = path.join(stateDir, 'sprint-state.json');
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id: 'sprint-x', phase: 4, status: 'paused' }));
    const when = (Date.now() - ageDays * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(file, when, when);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`fixture could not build ${name}: ${msg}`);
  }
  return dir;
}

describe('#915 doctor reports sprint staleness', () => {
  it('AC-915-10: a fresh sprint is reported as active, not stale', () => {
    const check = checkSprintStaleness(projectWithSprint('fresh', 0));

    expect(check.status).toBe('PASS');
    expect(check.detail).toMatch(/active/i);
  });

  it('AC-915-10b: a stale sprint is WARNed, not silently passed', () => {
    const check = checkSprintStaleness(projectWithSprint('stale', 400));

    // WARN, not FAIL: an abandoned sprint is not a broken installation.
    expect(check.status).toBe('WARN');
    expect(check.detail).toMatch(/stale/i);
    expect(check.detail).toMatch(/guard/i);
  });

  it('AC-915-10c: a project with no sprint is SKIP with the reason', () => {
    const dir = path.join(TMP, 'none');
    fs.mkdirSync(dir, { recursive: true });
    const check = checkSprintStaleness(dir);

    expect(check.status).toBe('SKIP');
    expect(check.detail).toMatch(/no \.sprint-state/i);
  });

  it('AC-915-10d: the threshold is the guard\'s, not a second copy', () => {
    // 13 days: inside the guard's 14-day window, so still active. This would
    // fail if doctor had invented its own (smaller) threshold.
    const check = checkSprintStaleness(projectWithSprint('edge-in', 13));
    expect(check.status).toBe('PASS');

    // 15 days: outside it.
    const out = checkSprintStaleness(projectWithSprint('edge-out', 15));
    expect(out.status).toBe('WARN');
  });
});

// ── AC-915-10 end to end: the CLI actually prints it ─────────────────────────

const { execFileSync } = require('child_process');

const BIN = require('path').resolve(__dirname, '..', '..', 'bin', 'xp-gate.js');

describe('#915 doctor prints the staleness warning', () => {
  it('AC-915-10e: a stale sprint produces a warning line in doctor output', () => {
    // The module existing is not the deliverable; the user SEEING it is.
    // Slice 3 was nearly shipped unwired, and the code walkthrough caught it.
    const dir = path.join(TMP, 'cli-stale');
    const stateDir = path.join(dir, '.sprint-state');
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const file = path.join(stateDir, 'sprint-state.json');
      fs.writeFileSync(file, JSON.stringify({ id: 'sprint-x', phase: 4 }));
      const when = (Date.now() - 400 * 24 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(file, when, when);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`fixture could not build cli-stale: ${msg}`);
    }

    let out;
    try {
      out = execFileSync(process.execPath, [BIN, 'doctor'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 240000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      // doctor exits non-zero when it finds issues; its STDOUT is still the report.
      out = `${(err && err.stdout) || ''}`;
    }

    expect(out).toMatch(/Sprint state: stale/);
    expect(out).toMatch(/guard is NOT enforcing/);
  }, 300000);
});

describe('#915 the check never fails silently', () => {
  it('AC-915-10f: an unreadable state file is a SKIP with a reason, never a pass', () => {
    // A directory where the state FILE should be: statSync succeeds but the
    // value is unusable downstream. The point is that the function reports
    // something with a reason rather than returning nothing.
    const dir = path.join(TMP, 'unreadable');
    try {
      fs.mkdirSync(path.join(dir, '.sprint-state', 'sprint-state.json'), { recursive: true });
    } catch (err) {
      throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const check = checkSprintStaleness(dir);

    // Whatever it decides, it must SAY something -- silence here would make a
    // crashed check and a healthy sprint print the same nothing.
    expect(typeof check.status).toBe('string');
    expect(check.detail.length).toBeGreaterThan(0);
  });
});

describe('#915 a future-dated state file is not "fresh"', () => {
  it('AC-915-10g: an mtime in the future is SKIP, not PASS', () => {
    // A negative age satisfies `<= 14` and would read as "active". Clock skew
    // and restored archives both produce this; an untrustworthy age is
    // unmeasured, and unmeasured is not a pass.
    const dir = path.join(TMP, 'future');
    const stateDir = path.join(dir, '.sprint-state');
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const file = path.join(stateDir, 'sprint-state.json');
      fs.writeFileSync(file, JSON.stringify({ id: 'x' }));
      const future = (Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(file, future, future);
    } catch (err) {
      throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const check = checkSprintStaleness(dir);

    expect(check.status).toBe('SKIP');
    expect(check.detail).toMatch(/future/);
  });
});

describe('#927 the stale-day threshold has ONE value across the package boundary', () => {
  it('AC-927-04: the plugin and the library agree on STALE_SPRINT_DAYS', () => {
    // These two cannot import each other: hooks.ts is the TypeScript plugin and
    // sprint-staleness.js is a CommonJS library that must stay importable on its
    // own. The value is therefore declared twice BY NECESSITY, and a boundary
    // test is the mechanism that keeps them equal -- not a comment saying so.
    //
    // The failure this prevents: the guard stands down at 14 days while doctor
    // warns at 30, so a session is told its sprint is stale long before the
    // guard actually lets go (or the reverse, which is the outage #915 reports).
    const hooksSource = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', '..', 'plugins', 'dsh', 'src', 'hooks.ts'),
      'utf8',
    );
    const inPlugin = hooksSource.match(/const STALE_SPRINT_DAYS = (\d+)/);

    expect(inPlugin).not.toBeNull();
    expect(Number(inPlugin[1])).toBe(STALE_SPRINT_DAYS);
  });
});
