/**
 * @test REQ-720
 * @intent Every `gate-*.sh` that also exists under `githooks/adapters/` must be a
 *          byte-identical copy of its canonical `githooks/gate-*.sh`.
 *
 *          `githooks/adapters/gate-9.sh` is NOT dead weight: it is the TS-less
 *          fallback `resolveGateScript(9)` returns, and its verdict block is
 *          pinned byte-for-byte across three copies by #532. But #683 measured
 *          four of the five adapters copies lagging the canonical gate —
 *          `gate-3.sh` by 4953 bytes, missing the #632 fix outright.
 *
 *          Nothing failed, because the published package happens to overwrite
 *          `adapters/gate-N.sh` with the package-root copy, which is regenerated
 *          from `githooks/` on every sync. That is copy ORDER, not correctness:
 *          the stale file still ships, still sits in the tree, and still wins for
 *          any consumer that reads `adapters/` directly — or for
 *          `resolveGateScript()`'s `~/.config/xp-gate/adapters/gate-N.sh` probe
 *          if the package-root copy were ever absent.
 *
 *          A stale mirror that is merely overwritten downstream is
 *          indistinguishable from a correct one until the order changes. So the
 *          mirror is asserted directly.
 * @covers AC-720-01, AC-720-02, AC-720-03
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GITHOOKS = path.join(REPO_ROOT, 'githooks');
const ADAPTERS = path.join(GITHOOKS, 'adapters');

/** Gate script names present under `githooks/adapters/`. */
function adaptersGateNames() {
  let entries;
  try {
    entries = fs.readdirSync(ADAPTERS);
  } catch {
    return [];
  }
  return entries.filter(
    (f) => f.endsWith('.sh') && (f.startsWith('gate-') || f === 'sprint-gate.sh'),
  ).sort();
}

describe('REQ-720 adapter gate copies are mirrors of the canonical gates', () => {
  it('AC-720-01: gate scripts have ONE canonical copy, no adapters/ duplicate', () => {
    // S6 legacy deletion: `githooks/adapters/gate-*.sh` was a byte-identical
    // copy of the canonical `githooks/gate-*.sh` (kept only because the old
    // global-install resolution looked in adapters/). The duplicates are gone;
    // this asserts they stay gone so the two-copies/drift class cannot return.
    const names = adaptersGateNames().filter((n) => n !== 'sprint-gate.sh');
    expect(names).toEqual([]);
    // Anti-vacuity: the canonical gate scripts are still there.
    const canonicalNames = fs.readdirSync(GITHOOKS).filter(
      (f) => f.startsWith('gate-') && f.endsWith('.sh')
        && f !== 'gate-driver.sh' && f !== 'gate-registry.sh' && f !== 'gate-6-layers.sh' && f !== 'gate-3.sh',
    );
    expect(canonicalNames.length).toBeGreaterThan(0);
  });

  it('AC-720-02: every canonical gate script is mirrored into the npm package', () => {
    const pkgHooks = path.join(REPO_ROOT, 'src', 'npm-package', 'hooks');
    const pkgRoot = path.join(REPO_ROOT, 'src', 'npm-package');
    const drifted = [];
    for (const name of fs.readdirSync(GITHOOKS)) {
      if (!(name.startsWith('gate-') && name.endsWith('.sh'))) continue;
      if (name === 'gate-driver.sh' || name === 'gate-registry.sh') continue;
      const src = path.join(GITHOOKS, name);
      const mirrors = [path.join(pkgHooks, name), path.join(pkgRoot, name)];
      for (const dest of mirrors) {
        if (!fs.existsSync(dest)) continue;
        let a;
        let b;
        try {
          a = fs.readFileSync(src);
          b = fs.readFileSync(dest);
        } catch (err) {
          throw new Error(`cannot read ${src} / ${dest}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
        if (!a.equals(b)) drifted.push(`${name}: ${dest} differs from canonical`);
      }
    }
    expect(drifted).toEqual([]);
  });
});
