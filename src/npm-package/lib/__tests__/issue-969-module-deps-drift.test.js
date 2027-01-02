/**
 * @test REQ-969 An upgrade must leave the install surface consistent, and say so when it does not.
 * @intent #951 fixed one arrow of this pipeline and left the other:
 *
 *             imports --(derived, tested)--> MODULE_RUNTIME_DEPS --(installed only in init)--> node_modules
 *
 *         The first arrow is now enforced. The second held only at the moment `init`
 *         ran, so a version that ADDS a dependency leaves every existing user with the
 *         old set -- measured: 0.41.139 shipped `smol-toml` in the manifest while a user
 *         upgraded from the 0.41.117 era had only argparse/js-yaml/zod installed, and
 *         G-MUTATION died on `ERR_MODULE_NOT_FOUND`. pre-push maps that to PUSH BLOCKED, so
 *         the symptom is "upgrading broke my pushes", with nothing pointing at the install.
 *
 *         Two mechanisms here, and they answer different questions:
 *
 *         1. **Detection** (`doctor`): is the install surface consistent RIGHT NOW? This
 *            is the one that matters, because an upgrade performed by npm directly
 *            (which is what `npm i -g` is) never runs this repository's code at all.
 *         2. **Repair** (`upgrade --apply`): after this repository's own upgrade path,
 *            reinstall so the drift does not get created in the first place.
 *
 *         Detection is the load-bearing half: it is the only one that can see a drift
 *         nobody's code caused.
 * @covers AC-969-01, AC-969-02, AC-969-03, AC-969-04
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// This test lives IN src/npm-package/lib/__tests__, so the package root is two up.
const PKG = path.join(__dirname, '..', '..');
const { moduleRuntimeDeps, missingModuleRuntimeDeps, moduleDepsReport } = require(path.join(PKG, 'lib', 'init.js'));

/** A temp CONFIG_DIR shaped like a real install. */
function fixture(deps, installed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-969-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'xp-gate-config', dependencies: deps }, null, 2));
    for (const name of installed) {
      fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
  } catch (err) {
    // A half-built fixture would make every assertion below measure the wrong install.
    throw new Error(`cannot build CONFIG_DIR fixture: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

/** Run `fn` (sync or async) with a temp CONFIG_DIR fixture, always removing it. */
async function withFixture(deps, installed, fn) {
  const dir = fixture(deps, installed);
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('#969 the install surface is checkable after an upgrade', () => {
  it('AC-969-01: a dependency in the manifest but not on disk is reported by name', async () => {
    // The measured case: manifest has smol-toml, node_modules has only js-yaml and zod.
    await withFixture({ 'js-yaml': '^5.2.2', 'smol-toml': '^1.9.1', zod: '^4.4.3' }, ['js-yaml', 'zod'], (dir) => {
        const missing = missingModuleRuntimeDeps(dir);
        expect(missing).toEqual(['smol-toml']);
    });
  })

  it('AC-969-02: a consistent install reports nothing missing (reverse judgement)', async () => {
    // Anti-vacuity: if the check always fired, it would be noise and get ignored.
    const deps = moduleRuntimeDeps();
    await withFixture(deps, Object.keys(deps), (dir) => {
        expect(missingModuleRuntimeDeps(dir)).toEqual([]);
        const report = moduleDepsReport(dir);
        expect(report.ok).toBe(true);
        expect(report.missing).toEqual([]);
    });
  })

  it('AC-969-03: a dependency missing from BOTH manifest and disk is also caught', async () => {
    // An install predating a manifest entry entirely (the 0.41.117 shape): the package.json
    // there lists the OLD set, so comparing manifest-to-disk alone would say "fine".
    await withFixture({ 'js-yaml': '^5.2.2' }, ['js-yaml'], (dir) => {
        // Derived from the code's own manifest, not from the fixture's package.json.
        const missing = missingModuleRuntimeDeps(dir);
        expect(missing).toContain('zod');
    });
  })

  it('AC-969-04: the report carries a remedy, not just a complaint', async () => {
    // A doctor finding without the command that fixes it is a finding the reader has to
    // research while their pushes are blocked.
    await withFixture({}, [], (dir) => {
        const report = moduleDepsReport(dir);
        expect(report.ok).toBe(false);
        expect(report.message).toMatch(/installModuleRuntimeDeps|doctor --fix|init/i);
    });
  })
})
