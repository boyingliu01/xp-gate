/**
 * @test REQ-404 CRAP advisory CLI
 * @intent Verify `xp-gate crap` renders a ranking, stays advisory (exit 0 no
 *         matter what it finds), and refuses to invent a ranking when its
 *         inputs are missing.
 * @covers AC-404
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleCrap, parseArgs } = require('../crap-cli.js');

function capture(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  return fn()
    .then((code) => ({ code, out: logs.join('\n'), err: errs.join('\n') }))
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
    });
}

describe('crap-cli.js - argument parsing', () => {
  it('defaults to top 20, threshold 6, mirrors excluded', () => {
    const opts = parseArgs([]);
    expect(opts.top).toBe(20);
    expect(opts.threshold).toBe(6);
    expect(opts.includeMirrors).toBe(false);
    expect(opts.json).toBe(false);
  });

  it('parses the documented flags', () => {
    const opts = parseArgs(['--top', '5', '--threshold', '12', '--json', '--include-mirrors']);
    expect(opts.top).toBe(5);
    expect(opts.threshold).toBe(12);
    expect(opts.json).toBe(true);
    expect(opts.includeMirrors).toBe(true);
  });

  it('collects multiple --paths values', () => {
    expect(parseArgs(['--paths', 'src', 'scripts']).paths).toEqual(['src', 'scripts']);
  });
});

describe('crap-cli.js - advisory contract', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crap-cli-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prints usage and exits 0 on --help', async () => {
    const res = await capture(() => handleCrap(['--help']));
    expect(res.code).toBe(0);
    expect(res.out).toContain('ADVISORY ONLY');
  });

  it('refuses to rank when there is no coverage artifact', async () => {
    // Without coverage every function is unmeasured; printing an empty ranking
    // would read as "nothing to fix", which is the opposite of the truth.
    const missing = path.join(tmpDir, 'does-not-exist.json');
    // `--paths` is pinned at this empty temp dir on purpose. handleCrap runs
    // lizard BEFORE it checks for the coverage artifact, so the default
    // `--paths src` makes this case scan the whole source tree (measured 36.3 s)
    // to reach an assertion that never looks at the scan. An empty directory
    // makes lizard return in ~0.9 s with no output, which is all this case
    // needs: it asserts the exit code and the message, nothing about the scan.
    const emptyTree = fs.mkdtempSync(path.join(os.tmpdir(), 'crap-cli-empty-'));
    try {
      const res = await capture(() => handleCrap(['--coverage', missing, '--paths', emptyTree]));
      expect(res.code).toBe(1);
      expect(res.err).toContain('No coverage artifact');
    } finally {
      fs.rmSync(emptyTree, { recursive: true, force: true });
    }
  });

  /**
   * #804: a missing coverage artifact is the MOST COMMON first-use path, and it used to
   * cost a full lizard scan before saying so.
   *
   * Measured 2026-11-11 on 8 cores at 20% load: `--paths` defaulting to `['src']` took
   * 10.5 s (36.3 s on another run) and produced 9070 CSV rows that were discarded one line
   * later. The two checks have no data dependency -- when coverage is absent the function
   * returns 1 whatever lizard said -- so the order was pure waste.
   */
  it('reports a missing coverage artifact WITHOUT scanning the source tree first', async () => {
    const { handleCrap: run } = require('../crap-cli.js');
    // `handleCrap` takes ARGV, not an options object.
    const { err } = await capture(() => run([
      '--paths', path.resolve(__dirname, '..', '..', '..'),   // a real, large tree
      '--coverage', path.join(os.tmpdir(), 'definitely-absent-coverage-804.json'),
    ]));

    // The message is the evidence the early exit happened; a scan would have taken
    // seconds and this assertion is reached in milliseconds.
    expect(err).toMatch(/No coverage artifact/i);
  });

  it('the missing-coverage path is fast, not merely correct', async () => {
    // A behavioural second check: timing is the defect, and a reordering that still scans
    // would pass the case above while leaving the wait in place. 2 s is generous for a
    // run that must do no work at all.
    const { handleCrap: run } = require('../crap-cli.js');
    const started = Date.now();
    await capture(() => run([
      '--paths', path.resolve(__dirname, '..', '..', '..'),
      '--coverage', path.join(os.tmpdir(), 'definitely-absent-coverage-804b.json'),
    ]));
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
  });
});
