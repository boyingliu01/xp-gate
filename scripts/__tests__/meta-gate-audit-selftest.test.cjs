/**
 * @test REQ-897
 * @intent The fail-open classifier in tests/meta-gate/run.mjs must classify
 *         from the WHOLE commit message, not just the subject. AC-897-01 used
 *         to probe this against the last 120 real commits, which is inherently
 *         flaky: as the repo advances the fixed window drifts, and once the
 *         fail-open fixes age out the audit prints "0/0" and fails for a reason
 *         unrelated to the classifier. The runner's --self-test now pins the
 *         predicate with synthetic messages; this test guards those markers so
 *         the BATS test stays stable and the judgement stays covered.
 * @covers AC-897-01
 */
'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RUNNER = path.resolve(__dirname, '..', '..', 'tests', 'meta-gate', 'run.mjs');

describe('meta-gate self-test pins the fail-open classifier (AC-897-01)', () => {
  it('classifies from the whole message, independent of git history', () => {
    const result = spawnSync(process.execPath, [RUNNER, '--self-test'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/audit-body-signal: CAUGHT as expected/);
    expect(result.stdout).toMatch(/audit-subject-signal: CAUGHT as expected/);
    expect(result.stdout).toMatch(/audit-non-fix: SKIPPED as expected/);
    expect(result.stdout).toMatch(/audit-no-signal: SKIPPED as expected/);
  });
});
