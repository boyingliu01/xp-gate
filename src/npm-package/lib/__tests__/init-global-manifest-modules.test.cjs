#!/usr/bin/env node
/**
 * @test REQ-837
 * @intent A global install DEPLOYED 42 files under `hooks/` -- including all 17
 *         gate bodies and all 21 `lib/` modules -- and the manifest it wrote
 *         RECORDED none of them. Measured on a clean `npm i -g` + `init --global`
 *         + `bootstrap` + `doctor --fix`:
 *
 *           manifest tracked total      = 30
 *           deployed files under hooks/ = 47
 *           untracked under hooks/      = 42
 *
 *         The official uninstaller decides ownership from that manifest, so it
 *         classified xp-gate's own gate bodies as somebody else's files:
 *
 *           ⚠️  Kept 1 file(s) that are not xp-gate's: gate-entries
 *
 *         and exited 0 anyway. The user is told "some items could not be removed"
 *         with no hint that the leftovers ARE xp-gate's, and the next install finds
 *         a half-populated hooks directory.
 *
 *         The list was never missing: `MODULE_FILES` in deploy-manifest.js names
 *         every one of those files, and lists `lib/` file by file rather than by
 *         directory precisely so a new module cannot slip out unnoticed. The
 *         installer simply never iterated it for the global manifest -- `HOOK_FILES`
 *         only.
 * @covers AC-837-01, AC-837-02
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PKG = path.resolve(__dirname, '..', '..');
const { MODULE_FILES, HOOK_FILES } = require('../deploy-manifest.js');

/**
 * Build a fake package tree containing every HOOK_FILES and MODULE_FILES entry,
 * then return what the installer recorded.
 *
 * The manifest generator is driven against a real directory rather than a mocked
 * filesystem: it decides what to record by `existsSync`, so a mock that lies about
 * existence would measure the mock.
 */
function manifestFor() {
  const { generateGlobalManifest } = require('../init-manifest.js');
  expectStrictEqual(typeof generateGlobalManifest, 'function',
    'init-manifest.js must export generateGlobalManifest so the manifest it writes can be inspected');

  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-837-'));
  } catch (err) {
    throw new Error(`cannot create manifest fixture dir: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  // Cleanup is owned by the describe's afterEach: `t.after` is a node:test API that
  // vitest does not provide, and this file runs under both.
  scratch.push(dir);

  try {
    const hooksDir = path.join(dir, 'hooks');
    const adaptersDir = path.join(dir, 'adapters');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.mkdirSync(adaptersDir, { recursive: true });

    for (const rel of [...HOOK_FILES, ...MODULE_FILES]) {
      const full = path.join(hooksDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `#!/bin/sh\n# ${rel}\n`);
    }
    fs.writeFileSync(path.join(adaptersDir, 'adapter-common.sh'), '#!/bin/sh\n');
  } catch (err) {
    throw new Error(`cannot build manifest fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }

  return generateGlobalManifest(dir);
}

const scratch = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('AC-837-01: every deployed MODULE_FILES entry is recorded in the manifest', () => {
  const manifest = manifestFor();
  const recorded = manifest.files || {};

  const untracked = MODULE_FILES.filter((rel) => !Object.prototype.hasOwnProperty.call(recorded, `hooks/${rel}`));

  expectDeepEqual(untracked, [],
    `the installer deployed ${MODULE_FILES.length} module file(s) and recorded ${untracked.length} `
      + `of them as unowned:\n  ${untracked.slice(0, 10).join('\n  ')}\n`
      + 'The uninstaller decides ownership from this manifest, so these are reported as '
      + '"not xp-gate\'s files" and left behind (#837).');
});

it('AC-837-02 anti-vacuity: the manifest records real hashes, not bare names', () => {
  // Recording a name with no hash would satisfy the case above while making the
  // manifest useless for the other thing it is for: detecting an edited hook.
  const manifest = manifestFor();
  const sample = manifest.files[`hooks/${MODULE_FILES[0]}`];

  expectOk(sample, 'the first module file was not recorded');
  expectMatch(String(sample.sha256 || ''), /^[0-9a-f]{64}$/,
    'a recorded file must carry its sha256, or the manifest cannot detect drift');
  expectOk(Number(sample.size) > 0, 'a recorded file must carry its size');
});

/** Minimal assertion shims so the same file runs under vitest and node --test. */
function expectStrictEqual(actual, expected, msg) {
  expect(actual, msg).toBe(expected);
}
function expectNotStrictEqual(actual, expected, msg) {
  expect(actual, msg).not.toBe(expected);
}
function expectDeepEqual(actual, expected, msg) {
  expect(actual, msg).toEqual(expected);
}
function expectOk(value, msg) {
  expect(Boolean(value), msg).toBe(true);
}
function expectMatch(value, pattern, msg) {
  expect(value, msg).toMatch(pattern);
}
function expectNotMatch(value, pattern, msg) {
  expect(value, msg).not.toMatch(pattern);
}
