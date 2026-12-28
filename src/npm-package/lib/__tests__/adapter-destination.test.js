/**
 * @test adapter-destination
 * @intent Canonical dir_fd installer safety, no-clobber idempotency and platform fail-closed
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('adapter-destination canonical installer', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-adapter-dest-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('refuses symlinked source and destination', () => {
    const mod = require('../adapter-destination.js');
    const outside = path.join(root, 'outside.php');
    const src = path.join(root, 'src.php');
    const dest = path.join(root, 'dest.php');
    fs.writeFileSync(outside, 'sentinel');
    fs.symlinkSync(outside, src);
    expect(() => mod.installFileAtomically(src, dest, 'adapter')).toThrow(/refusing symlink adapter source/);

    fs.unlinkSync(src);
    fs.writeFileSync(src, '<?php // adapter');
    fs.symlinkSync(outside, dest);
    expect(() => mod.installFileAtomically(src, dest, 'adapter')).toThrow(/refusing to overwrite symlink/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('sentinel');
  });

  it('refuses symlinked source directory', () => {
    const mod = require('../adapter-destination.js');
    const outside = path.join(root, 'outside-dir');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'php.sh'), '<?php // outside');
    const srcDir = path.join(root, 'src');
    fs.mkdirSync(srcDir);
    fs.symlinkSync(outside, path.join(srcDir, 'adapters'));
    expect(() => mod.installAdaptersBatch(srcDir, path.join(root, 'dst'), 'overwrite'))
      .toThrow(/refusing symlinked directory component/);
    expect(fs.existsSync(path.join(root, 'dst', 'adapters', 'php.sh'))).toBe(false);
  });

  it('merge (no-clobber) overwrites adapter-common.sh but preserves adapters', () => {
    const mod = require('../adapter-destination.js');
    const src = path.join(root, 'src');
    const dest = path.join(root, 'dst');
    fs.mkdirSync(path.join(src, 'adapters'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'adapters'), { recursive: true });
    fs.writeFileSync(path.join(src, 'adapter-common.sh'), 'new helper');
    fs.writeFileSync(path.join(src, 'adapters', 'php.sh'), 'new adapter');
    fs.writeFileSync(path.join(dest, 'adapter-common.sh'), 'old helper');
    fs.writeFileSync(path.join(dest, 'adapters', 'php.sh'), 'custom adapter');
    mod.installAdaptersBatch(src, dest, 'no-clobber');
    // the shared helper is versioned code: upgrade it, keeping the old one as .bak
    expect(fs.readFileSync(path.join(dest, 'adapter-common.sh'), 'utf8')).toBe('new helper');
    expect(fs.readFileSync(path.join(dest, 'adapter-common.sh.bak'), 'utf8')).toBe('old helper');
    // a locally customised adapter stays untouched under no-clobber
    expect(fs.readFileSync(path.join(dest, 'adapters', 'php.sh'), 'utf8')).toBe('custom adapter');
  });

  it('leaves no staging alias and single-link destination after successful no-clobber install', () => {
    const mod = require('../adapter-destination.js');
    const src = path.join(root, 'src.php');
    const dest = path.join(root, 'dest.php');
    fs.writeFileSync(src, '<?php // adapter');
    expect(mod.installFileAtomically(src, dest, 'adapter', { mode: 'no-clobber' })).toBe(true);
    expect(fs.readdirSync(root).filter(n => n.startsWith('.xp-adapter-'))).toEqual([]);
    expect(fs.statSync(dest).nlink).toBe(1);
    expect(mod.installFileAtomically(src, dest, 'adapter', { mode: 'no-clobber' })).toBe(false);
    expect(mod.installFileAtomically(src, dest, 'adapter', { mode: 'overwrite' })).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('<?php // adapter');
    expect(fs.readdirSync(root).filter(n => n.startsWith('.xp-adapter-'))).toEqual([]);
  });

  it('fails closed before creating any directory when /proc/self/fd is absent', () => {
    const origExists = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => (p === '/proc/self/fd' ? false : origExists(p)));
    vi.resetModules();
    try {
      const mod = require('../adapter-destination.js');
      expect(mod.preflight()).toEqual({ dirFd: false, supported: false, reason: 'no_dir_fd' });
      expect(() => mod.installFileAtomically(path.join(root, 'src.php'), path.join(root, 'nested', 'dest.php'), 'adapter'))
        .toThrow(/requires \/proc\/self\/fd/);
      expect(() => mod.ensureDirectory(path.join(root, 'nested'), 'nested'))
        .toThrow(/requires \/proc\/self\/fd/);
      expect(fs.existsSync(path.join(root, 'nested'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// The installer is shipped twice on purpose: `src/npm-package/lib/` is what the
// npm package's JS API loads, `githooks/lib/` is what the installed hooks tree
// ships (listed in the deploy manifest). A drift between them would mean a
// repo install and a packaged install run different security policy, so pin
// byte equality here (code-walkthrough AR-03).
describe('adapter-destination copy parity', () => {
  it('githooks/lib copy is byte-identical to the src/npm-package/lib copy', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..', '..', '..', '..');
    const a = fs.readFileSync(path.join(root, 'src', 'npm-package', 'lib', 'adapter-destination.js'));
    const b = fs.readFileSync(path.join(root, 'githooks', 'lib', 'adapter-destination.cjs'));
    expect(b.equals(a)).toBe(true);
  });
});

// The hooks tree ships through a gitignored mirror (`src/npm-package/hooks/`),
// regenerated by prepack. A reviewer reading only the diff cannot see it, so
// pin that the packaged install path is complete after sync (code-walkthrough
// TC-01).
describe('packaged hooks mirror carries the adapter installer', () => {
  it('src/npm-package/hooks/lib has adapter-install.sh and adapter-destination.cjs', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..', '..', '..', '..');
    for (const rel of ['hooks/lib/adapter-install.sh', 'hooks/lib/adapter-destination.cjs', 'hooks/install.sh']) {
      expect(fs.existsSync(path.join(root, 'src', 'npm-package', rel)), `${rel} must exist`).toBe(true);
    }
  });
});
