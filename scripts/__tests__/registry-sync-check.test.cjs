// @test REQ-899 the publish pipeline must verify BOTH registries, not just the one it pushed to
// @intent #899: 0.40.x reached the official registry and a GitHub release while the
//         China mirror stayed on 0.39.1 long enough to be filed. Users whose
//         .npmrc points at the mirror installed the old build while every check
//         the project ran was green -- and the difference presents as a product
//         defect, not as a publish problem.
//
// @covers AC-899-01 a mirror at the same version is in-sync
// @covers AC-899-02 a mirror behind is "lagging", distinct from "absent"
// @covers AC-899-03 a mirror AHEAD is divergence, never reported as a delay
// @covers AC-899-04 an unreadable lookup is "unknown", never "in sync"
// @covers AC-899-05 lagging fails only when the allowance is spent
//
// ASCII only.

const { classify, evaluate, compareVersions } = require('../registry-sync-check.cjs');

describe('registry sync check (#899)', () => {
  test('AC-899-01: matching versions are in-sync', () => {
    const r = classify('@boyingliu01/xp-gate', '0.41.52', '0.41.52');
    expect(r.state).toBe('in-sync');
    expect(r.detail).toContain('0.41.52');
  });

  test('AC-899-02: a mirror BEHIND is lagging and names both versions', () => {
    const r = classify('@boyingliu01/xp-gate', '0.41.52', '0.39.1');
    expect(r.state).toBe('lagging');
    expect(r.detail).toContain('0.39.1');
    expect(r.detail).toContain('0.41.52');
  });

  test('AC-899-03: a mirror AHEAD is divergence, not a delay', () => {
    const r = classify('@boyingliu01/xp-gate', '0.41.10', '0.41.52');
    expect(r.state).toBe('ahead');
    // It must say what it is: a mirror that is newer than the release we published
    // is not "a bit slow", it is a different version line.
    expect(r.detail).toMatch(/diverged/i);
    expect(r.detail).not.toMatch(/behind/i);
  });

  test('AC-899-04: an unreadable lookup is unknown, never in-sync', () => {
    for (const mirror of [null, undefined, '']) {
      const r = classify('pkg', '0.41.52', mirror);
      expect(r.state).toBe('unknown');
      expect(r.detail).toMatch(/nothing was verified/i);
    }
    const both = classify('pkg', null, null);
    expect(both.detail).toContain('official');
    expect(both.detail).toContain('mirror');
  });

  test('AC-899-04b: a failed lookup FAILS the check even when the other side is fine', () => {
    // The defect shape: an unreachable mirror reading as "nothing to report".
    const { ok, failing } = evaluate([{ pkg: 'a', official: '0.41.52', mirror: null }]);
    expect(ok).toBe(false);
    expect(failing).toHaveLength(1);
  });

  test('AC-899-05: lagging fails only when the allowance is spent', () => {
    const rows = [{ pkg: 'a', official: '0.41.52', mirror: '0.41.50' }];
    expect(evaluate(rows, { allowLagging: true }).ok).toBe(true);
    expect(evaluate(rows, { allowLagging: false }).ok).toBe(false);
  });

  test('AC-899-05b: absent and ahead fail even when lagging is allowed', () => {
    // Neither is a delay, so the allowance must not cover them.
    const ahead = [{ pkg: 'a', official: '0.41.10', mirror: '0.41.52' }];
    expect(evaluate(ahead, { allowLagging: true }).ok).toBe(false);
    const unknown = [{ pkg: 'a', official: '0.41.10', mirror: null }];
    expect(evaluate(unknown, { allowLagging: true }).ok).toBe(false);
  });

  test('AC-899-06: a mirror many releases behind is STALE, not merely lagging', () => {
    // The #899 shape: the mirror was not catching up, it was stuck a release line
    // behind. "lagging" alone would have passed it forever.
    const rows = [{ pkg: '@boyingliu01/xp-gate', official: '0.41.0', mirror: '0.39.1' }];
    const r = evaluate(rows, { allowLagging: true, maxReleasesBehind: 2, releasesBehind: { '@boyingliu01/xp-gate': 8 } });
    expect(r.ok).toBe(false);
    expect(r.results[0].state).toBe('stale');
    expect(r.results[0].detail).toMatch(/8 release\(s\) behind/);
  });

  test('AC-899-06b: one missed release is ordinary propagation, not a failure', () => {
    const rows = [{ pkg: 'a', official: '0.41.52', mirror: '0.41.51' }];
    const r = evaluate(rows, { allowLagging: true, maxReleasesBehind: 2, releasesBehind: { a: 1 } });
    expect(r.ok).toBe(true);
    expect(r.results[0].state).toBe('lagging');
  });

  test('AC-899-06c: an unmeasurable release count does not invent a failure', () => {
    // The caller could not list versions; that is not evidence the mirror is
    // stuck. It stays "lagging", which the lagging allowance already covers.
    const rows = [{ pkg: 'a', official: '0.41.52', mirror: '0.41.50' }];
    const r = evaluate(rows, { allowLagging: true, maxReleasesBehind: 2, releasesBehind: {} });
    expect(r.results[0].state).toBe('lagging');
    expect(r.ok).toBe(true);
  });

  test('versions compare numerically, not lexicographically', () => {
    // Lexicographically "0.41.9" > "0.41.10"; numerically 9 < 10, so a mirror on
    // 0.41.10 is AHEAD of an official 0.41.9. A string compare would invert this.
    expect(compareVersions('0.41.9', '0.41.10')).toBeLessThan(0);
    expect(compareVersions('0.41.10', '0.41.9')).toBeGreaterThan(0);
    expect(classify('p', '0.41.9', '0.41.10').state).toBe('ahead');
    expect(classify('p', '0.41.10', '0.41.9').state).toBe('lagging');
  });
});
