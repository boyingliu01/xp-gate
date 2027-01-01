/**
 * @test REQ-E1, REQ-790
 * @intent #790 方案 B: 8 棵生成镜像树虽从 git 移除，但必须出现在发布的 tarball
 *         中。npm 的 files[] allowlist + .gitignore 组合可能静默丢树，必须有
 *         npm pack 实测守护，而不是只看 package.json。
 * @covers AC-790-B-01
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '../..');
const PKG_DIR = path.join(REPO_ROOT, 'src', 'npm-package');
const TREES = [
  'adapters', 'principles', 'hooks/lib', 'build-integrity',
  'skills', 'mutation', 'mock-policy', 'gates',
];

/**
 * Build a scratch checkout for the generator. Running generate-mirrors against
 * the live repo recreates src/npm-package/<mirror>/ in place while other vitest
 * workers walk the same trees (resolve-orphan-copy reads them), producing
 * intermittent ENOENT; XP_GATE_REPO_ROOT keeps the write out of the checkout.
 */
function makeScratchCheckout() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-tarball-'));
  const copy = (rel) => {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) return;
    const dest = path.join(scratch, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
  };
  for (const rel of [
    'githooks/adapters', 'githooks/lib',
    'src/build-integrity', 'skills',
    'src/mutation', 'src/mock-policy', 'src/principles',
    'src/gates',
    'src/npm-package/scripts', 'src/npm-package/lib',
    'src/npm-package/package.json',
  ]) copy(rel);
  return scratch;
}

describe('generated mirrors are published (#790 B)', () => {
  it('REQ-790-B-01: npm pack --dry-run includes all 8 generated trees', () => {
    const scratch = makeScratchCheckout();
    try {
      execFileSync(process.execPath, [path.join(PKG_DIR, 'scripts', 'generate-mirrors.cjs'), '--quiet'], {
        cwd: REPO_ROOT, encoding: 'utf8', timeout: 180000,
        env: { ...process.env, XP_GATE_REPO_ROOT: scratch },
      });
      const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: path.join(scratch, 'src', 'npm-package'), encoding: 'utf8', timeout: 180000,
        maxBuffer: 20 * 1024 * 1024,
      });
      const pack = JSON.parse(out)[0];
      const files = pack.files.map((f) => f.path);
      for (const tree of TREES) {
        const prefix = `${tree}/`;
        const count = files.filter((f) => f.startsWith(prefix)).length;
        assert.ok(count > 0, `tarball must include ${tree}/ (0 files found); check package.json files[]`);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
