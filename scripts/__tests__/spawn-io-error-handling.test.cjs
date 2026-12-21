/**
 * @test REQ-734
 * @intent The reinstall-xp-gate spawn helper called spawnSync with no error
 *         handling. spawnSync reports launch/IO failures via result.error (not
 *         by throwing), so each site now catches synchronous throws AND calls
 *         checkSpawnResult to inspect the returned result. The try is narrowed
 *         to the spawn call so a result.error is not double-wrapped. Contextual
 *         errors preserve the original cause; mirrors stay byte-identical.
 * @covers AC-734-01, AC-734-02
 */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');
const PLATFORMS = ['claude-code', 'dsh', 'opencode'];
const FILE = 'scripts/lib/spawn.mjs';

function read(platform, rel) {
  const p = path.join(ROOT, 'src', 'npm-package', 'plugins', platform, 'skills', 'reinstall-xp-gate', rel);
  try { return fs.readFileSync(p, 'utf8'); }
  catch (err) { throw new Error(`cannot read ${p}: ${err instanceof Error ? err.message : String(err)}`, { cause: err }); }
}

describe('spawn.mjs IO error handling', () => {
  it('every spawn site guards the throw path and checks result.error', () => {
    for (const platform of PLATFORMS) {
      const src = read(platform, FILE);
      expect((src.match(/spawnSync\(/g) || []).length, platform).toBe(4);
      expect((src.match(/checkSpawnResult\(/g) || []).length, platform).toBe(4);
      expect((src.match(/catch \(err\)/g) || []).length, platform).toBe(4);
    }
  });
  it('checkSpawnResult throws with cause once on result.error', async () => {
    for (const platform of PLATFORMS) {
      const p = path.join(ROOT, 'src', 'npm-package', 'plugins', platform, 'skills', 'reinstall-xp-gate', 'scripts', 'lib', 'spawn-result.mjs');
      let mod;
      try { mod = await import(pathToFileURL(p).href); }
      catch (err) { throw new Error(`cannot import spawn-result.mjs: ${err instanceof Error ? err.message : String(err)}`, { cause: err }); }
      const ok = { status: 0, stdout: 'ok' };
      expect(mod.checkSpawnResult(ok, 'label')).toBe(ok);
      const cause = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      try {
        mod.checkSpawnResult({ status: null, error: cause }, 'label');
        throw new Error('expected checkSpawnResult to throw');
      } catch (err) {
        expect(err.message).toMatch(/ENOENT/);
        expect(err.cause).toBe(cause);
        expect(err.message.match(/ENOENT/g)).toHaveLength(1); // no double-wrap
      }
    }
  });
  it('run() propagates a real ENOENT spawn failure with cause', async () => {
    // Integration: exercise the production run() path with a command that
    // cannot exist. spawnSync returns { error: ENOENT } (it does not throw),
    // and checkSpawnResult must surface it as a contextual error with cause.
    const p = path.join(ROOT, 'src', 'npm-package', 'plugins', 'claude-code', 'skills', 'reinstall-xp-gate', 'scripts', 'lib', 'spawn.mjs');
    let mod;
    try { mod = await import(pathToFileURL(p).href); }
    catch (err) { throw new Error(`cannot import spawn.mjs: ${err instanceof Error ? err.message : String(err)}`, { cause: err }); }
    let caught;
    try {
      mod.run('__definitely_not_a_real_command_xyz__', [], { env: {} });
    } catch (err) {
      caught = err;
    }
    expect(caught, 'run() must throw for an ENOENT spawn').toBeDefined();
    expect(caught.message).toMatch(/cannot spawn/);
    expect(caught.cause).toBeDefined();
    expect(caught.cause.code).toBe('ENOENT');
  });
  it('three platform mirrors stay byte-identical', () => {
    for (const rel of [FILE, 'scripts/lib/spawn-result.mjs']) {
      const d = PLATFORMS.map((p) => require('node:crypto').createHash('md5').update(read(p, rel)).digest('hex'));
      expect(new Set(d).size, rel).toBe(1);
    }
  });
});
