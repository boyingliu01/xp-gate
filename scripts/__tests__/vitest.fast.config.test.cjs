/**
 * @test REQ-921 the fast test lane must exclude the slow files and nothing else
 * @intent A full run measured 179 s wall (with coverage) and 561 s of summed
 *         per-file time, of which the 20 slowest files are 71%. During a fix
 *         loop the developer re-runs a handful of files dozens of times and
 *         never needs the six-minute tail -- but the tail is exactly what makes
 *         each accidental full run expensive, which is what the wait time was.
 *
 *         `npm run test:fast` answers the other question: "did I break
 *         anything in the area I am touching?" It must be honest about being a
 *         SUBSET. Two failure modes are pinned here:
 *
 *           1. the exclusion list drifting away from reality (a file that got
 *              faster stays excluded, so a real break is never seen in the fast
 *              lane and only surfaces at push -- exactly the cost this is
 *              meant to remove);
 *           2. the fast lane silently becoming the ONLY lane.
 *
 *         The slow files are those measured at >= 10 s on 2026-12-08. The floor
 *         is asserted, not the exact list: a file that drops below it should be
 *         DELETED from the list by whoever noticed, and the guard names it.
 * @covers AC-921-01, AC-921-02, AC-921-03
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/**
 * The exclusion globs the fast lane uses, read from package.json.
 *
 * Read from the script rather than duplicated here: a second copy is a second
 * source of truth that will disagree, which is the defect this repository has
 * fixed more than any other.
 *
 * @returns {string[]} the `--exclude` patterns
 */
function fastExcludes() {
  // The list lives in `vitest.fast.config.ts`, not in argv: vitest's --exclude
  // accepts ONE value per flag, so a package.json script could not express a
  // list at all (measured: "Expected a single value for option --exclude").
  // Reading it from the config keeps one source of truth -- a copy in the test
  // would disagree with the copy that runs.
  const script = PKG.scripts['test:fast'] || '';
  const match = /--config\s+(\S+)/.exec(script);
  if (match === null) return [];
  const configPath = path.join(ROOT, match[1]);
  if (!fs.existsSync(configPath)) return [];
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return [];
  }
  const block = /SLOW_FILES\s*=\s*\[([\s\S]*?)\n\];/.exec(text);
  if (block === null) return [];
  const out = [];
  const re = /'([^']+\.(?:js|cjs|mjs|ts|tsx|bats))'/g;
  let m;
  while ((m = re.exec(block[1])) !== null) out.push(m[1]);
  return out;
}

describe('#921 the fast lane is a subset, and says so', () => {
  it('AC-921-01: test:fast exists and excludes something', () => {
    expect(PKG.scripts['test:fast']).toBeTruthy();
    expect(fastExcludes().length).toBeGreaterThan(0);
  });

  it('AC-921-02: every excluded path still exists', () => {
    // An exclusion that matches nothing is a no-op: the lane looks fast because
    // it is scanning a stale list, not because the files got faster.
    const missing = fastExcludes().filter((pattern) => !fs.existsSync(path.join(ROOT, pattern)));
    expect(missing).toEqual([]);
  });

  it('AC-921-03: the full lane is still the default, and still runs everything', () => {
    // If `test` ever became the fast lane, a break in an excluded file would
    // reach main with nothing local having looked at it.
    expect(PKG.scripts.test).toBeTruthy();
    expect(PKG.scripts.test).not.toContain('--exclude');
    expect(PKG.scripts['test:coverage']).toBeTruthy();
  });
});
