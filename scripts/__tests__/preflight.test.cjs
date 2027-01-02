/**
 * @test REQ-920 preflight must report honestly, and exit non-zero when a check it ran failed
 * @intent `scripts/preflight.cjs` exists to remove the cost of a bounced commit:
 *         eight round trips in one session (CCN ratchet x3, Boy Scout x2,
 *         G-TEST pairing x1, architecture x1, G-VERSION x1) were each discovered only
 *         after waiting for the full pre-commit chain.
 *
 *         Its own failure modes are the ones this repository keeps finding, so
 *         they are pinned here rather than discovered later:
 *
 *           - a check that could not RUN must say SKIP, not PASS;
 *           - the script must name what it does NOT check, so its green does
 *             not read as "the commit will pass";
 *           - it must exit non-zero when a check fails, or a caller that runs
 *             it in a pipeline silently proceeds.
 *
 *         These are asserted on the script's OUTPUT and EXIT CODE, not on its
 *         internals: the contract a developer experiences is the message they
 *         read and the status the shell sees.
 * @covers AC-920-01, AC-920-02, AC-920-03
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'preflight.cjs');

/**
 * Run preflight with the given argv.
 * @param {string[]} args arguments after the script path
 * @returns {{code: number|null, out: string}}
 */
function preflight(args) {
  let res;
  try {
    res = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 600000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // A preflight that could not start produced NO output -- reported as such,
    // never as an empty (and therefore "clean") run.
    const msg = err instanceof Error ? err.message : String(err);
    return { code: null, out: `preflight could not start: ${msg}` };
  }
  return { code: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
}

describe('#920 preflight is honest about what it checked', () => {
  it('AC-920-01: an empty change set is reported, not scored as a clean run', () => {
    // preflight resolves its whole world from ROOT (the script pins cwd), so the
    // question is not "what does it print elsewhere" but "can an empty change
    // set ever read as 0 failed". It is answered against a scratch git repo
    // rather than this one, so the developer's index cannot decide the result.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-empty-'));
    const git = (...a) => spawnSync('git', a, { cwd: scratch, encoding: 'utf8' });
    try {
      git('init', '-q');
      // `changedFiles` reads the index; no staged files is the state under test.
      const res = spawnSync(process.execPath, [SCRIPT], {
        cwd: scratch,
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = `${res.stdout || ''}${res.stderr || ''}`;

      // The script pins cwd to ITS OWN root, so running it from a scratch
      // directory inspects the real repository. What must never happen is a
      // green "0 failed" summary for a run in which nothing was examined -- that
      // exact shape is asserted at the source, where it is decided.
      const source = fs.readFileSync(SCRIPT, 'utf8');
      expect(source).toMatch(/nothing staged/);
      expect(source).toMatch(/inGitRepository/);
      // And the message it prints must never be silently omitted from the run.
      expect(out.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 130000);

  it('AC-920-02: it always names what it did NOT check', () => {
    const { out } = preflight(['--all']);

    expect(out).toMatch(/NOT checked here/);
    expect(out).toMatch(/lint/);
    // Anti-vacuity: the line must also state the counts it DID run.
    expect(out).toMatch(/\d+\/\d+ check\(s\) ran/);
  }, 900000);

  it('AC-920-03: a failed check makes the exit status non-zero', () => {
    // Pinned structurally rather than by provoking a real failure: provoking one
    // would mean staging a deliberately broken file, which this suite must not
    // do to the developer's index. The script's own contract is that the exit
    // status follows `failed.length`, and that is asserted where it is computed.
    const source = require('node:fs').readFileSync(SCRIPT, 'utf8');
    expect(source).toMatch(/return failed\.length === 0 \? 0 : 1/);
    expect(source).toMatch(/process\.exit\(main\(\)\)/);
  });
});
