/**
 * @test REQ-010-01 mirror parity workflow ordering
 * @intent Verify CI checks Delphi runner parity before sync and Git state after sync
 * @covers AC-010-01
 */

const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = fs.readFileSync(
  path.resolve(__dirname, '../../.github/workflows/cross-platform-ci.yml'),
  'utf8',
);
const SYNC = 'node src/npm-package/scripts/sync-package-content.js';

describe('cross-platform mirror parity workflow', () => {
  it('runs Delphi runner checks on both sides of package sync', () => {
    const precheck = WORKFLOW.indexOf('bash scripts/check-delphi-runner-mirror.sh\n');
    const sync = WORKFLOW.indexOf(SYNC);
    const postcheck = WORKFLOW.indexOf('bash scripts/check-delphi-runner-mirror.sh --post-sync');
    const trackedGuard = WORKFLOW.indexOf('src/npm-package/scripts/delphi-external-review.cjs 2>&1');

    expect(precheck).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(precheck);
    expect(postcheck).toBeGreaterThan(sync);
    expect(trackedGuard).toBeGreaterThan(postcheck);
  });

  it('runs the hook mirror check before package sync', () => {
    const hookCheck = WORKFLOW.indexOf('bash scripts/check-hook-mirror.sh\n');
    const sync = WORKFLOW.indexOf(SYNC);

    expect(hookCheck).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(hookCheck);
  });

  /**
   * @test REQ-990
   * @intent #990: `npm run build` uses tsconfig.build.json which EXCLUDES
   *         *.test.ts, so 5 type errors in delphi-ledger.test.ts shipped and
   *         were invisible to CI for weeks. `npm run check` (tsconfig.json)
   *         includes tests — CI must run it after installing plugin deps.
   * @covers AC-990-02
   */
  it('AC-990-02: the dsh plugin build step also runs npm run check (tests included)', () => {
    // BOTH dsh build steps (cross-platform pack + publish) must run check —
    // a single-step assertion would let the other path regress silently (#990 review FC-01).
    const marker = 'cd plugins/dsh && npm install --no-audit --no-fund && npm run build';
    const positions = [];
    let from = 0;
    for (;;) {
      const at = WORKFLOW.indexOf(marker, from);
      if (at < 0) break;
      positions.push(at);
      from = at + marker.length;
    }
    expect(positions.length).toBe(2);
    for (const at of positions) {
      const step = WORKFLOW.slice(at, WORKFLOW.indexOf('\n\n', at));
      expect(step, `build step at offset ${at} must run npm run check`).toMatch(/npm run check/);
    }
  });

  /**
   * @test REQ-990
   * @intent Pin the PROPERTY that makes `npm run check` close the blind spot:
   *         tsconfig.json (used by check) includes *.test.ts, while
   *         tsconfig.build.json (used by build) excludes them. A one-line
   *         tsconfig edit could otherwise re-open #990 with CI green.
   * @covers AC-990-03
   */
  it('AC-990-03: check tsconfig includes tests, build tsconfig excludes them', () => {
    const pluginDir = path.resolve(__dirname, '../../plugins/dsh');
    const checkCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'tsconfig.json'), 'utf8'));
    const buildCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'tsconfig.build.json'), 'utf8'));
    expect(checkCfg.include).toContain('src');
    expect(checkCfg.exclude || []).not.toContain('src/**/*.test.ts');
    expect(buildCfg.exclude).toContain('src/**/*.test.ts');
  });
});
