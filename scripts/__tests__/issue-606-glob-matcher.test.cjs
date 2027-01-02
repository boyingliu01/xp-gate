/**
 * @test REQ-606
 * @intent AR-01: G-MUTATION and diff-coverage must use ONE canonical glob matcher.
 *         This test pins (a) the shared module's glob semantics and (b) that both
 *         consumers reference it, so a future edit cannot silently reintroduce a
 *         second copy and let the two gates disagree on "critical path".
 * @covers AC-606-06
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const MODULE = path.join(ROOT, 'src/mutation/glob-match.cjs');

describe('REQ-606 shared critical-path glob matcher', () => {
  it('AC-606-06: canonical module compiles the documented three-token globs', () => {
    const { globToRegex, isGlobMatch } = require(MODULE);
    expect(globToRegex('src/payment/**').test('src/payment/checkout.ts')).toBe(true);
    expect(globToRegex('src/*/test.ts').test('src/a/test.ts')).toBe(true);
    expect(globToRegex('src/*/test.ts').test('src/a/b/test.ts')).toBe(false);
    expect(globToRegex('src/a?.ts').test('src/a1.ts')).toBe(true);
    expect(isGlobMatch('src/auth/login.ts', ['src/payment/**', 'src/auth/**'])).toBe(true);
    expect(isGlobMatch('src/plain.ts', ['src/payment/**', 'src/auth/**'])).toBe(false);
  });

  it('AC-606-06: both consumers reference the shared module', () => {
    const gateM = fs.readFileSync(path.join(ROOT, 'src/mutation/gate-m.ts'), 'utf8');
    const diffCov = fs.readFileSync(path.join(ROOT, 'githooks/lib/diff-coverage.sh'), 'utf8');
    expect(gateM).toContain("from './glob-match.cjs'");
    expect(diffCov).toContain('glob-match.cjs');
    // No inline reimplementation left in the shell consumer.
    expect(diffCov).not.toContain('const globToRegex = (pattern) =>');
  });
});
