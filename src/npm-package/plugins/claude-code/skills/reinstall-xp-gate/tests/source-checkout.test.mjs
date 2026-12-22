import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSourceCheckout } from '../scripts/lib/agents.mjs';

/**
 * A source checkout must not vote in skills parity.
 *
 * Measured 2026-12-01 and 2026-12-04: `~/xp-gate/skills` was compared against
 * the published package and reported `drift=3` on a healthy install, because
 * the checkout legitimately carries unreleased `AGENTS.md` edits and an
 * unpackaged `__tests__/`. Parity would then only pass while the developer had
 * nothing uncommitted.
 *
 * The first version of the check matched only `@boyingliu01/xp-gate` and found
 * nothing, because the repo's own package.json is named plain `xp-gate`. These
 * pin both spellings.
 */

/** Fixed set of shapes the detector must answer for; each row is one fixture. */
function makeRepo({ git = true, pkg = '{"name":"xp-gate"}' } = {}) {
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srccheck-'));
    const repo = path.join(tmp, 'xp-gate');
    fs.mkdirSync(path.join(repo, 'skills', 'demo'), { recursive: true });
    writeIf(repo, '.git', git ? '' : null);
    writeIf(repo, 'package.json', pkg);
    return { tmp, skillRoot: path.join(repo, 'skills') };
  } catch (err) {
    throw new Error(`cannot build source-checkout fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Write a fixture path: a directory when value is '', a file when text, skip when null. */
function writeIf(repo, name, value) {
  try {
    if (value === null) return;
    if (value === '') { fs.mkdirSync(path.join(repo, name)); return; }
    fs.writeFileSync(path.join(repo, name), value);
  } catch (err) {
    throw new Error(`cannot write fixture path ${name} under ${repo}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

test('the source repo spelling (plain `xp-gate`) is detected', () => {
  const { tmp, skillRoot } = makeRepo({ pkg: '{"name":"xp-gate"}' });
  try {
    assert.equal(isSourceCheckout(skillRoot), true, 'the repo package is named xp-gate, not scoped');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the published scoped spelling is detected too', () => {
  const { tmp, skillRoot } = makeRepo({ pkg: '{"name":"@boyingliu01/xp-gate"}' });
  try {
    assert.equal(isSourceCheckout(skillRoot), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a skill root without .git is an install, not a checkout', () => {
  const { tmp, skillRoot } = makeRepo({ git: false });
  try {
    assert.equal(isSourceCheckout(skillRoot), false, 'only a git working tree is a checkout');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a git repo for a different package is not the xp-gate checkout', () => {
  const { tmp, skillRoot } = makeRepo({ pkg: '{"name":"some-other-tool"}' });
  try {
    assert.equal(isSourceCheckout(skillRoot), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a git dir with an unreadable package.json is not a checkout', () => {
  const { tmp, skillRoot } = makeRepo({ pkg: '{ not json' });
  try {
    assert.equal(isSourceCheckout(skillRoot), false, 'malformed metadata must not silently exclude a root');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a git dir with no package.json is not a checkout', () => {
  const { tmp, skillRoot } = makeRepo({ pkg: null });
  try {
    assert.equal(isSourceCheckout(skillRoot), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the live checkout on this machine is recognised', () => {
  // Guards against the check drifting away from the real layout.
  const real = path.join(os.homedir(), 'xp-gate', 'skills');
  if (!fs.existsSync(real)) return; // not a dev machine: nothing to assert
  assert.equal(isSourceCheckout(real), true, `${real} should be recognised as the source checkout`);
});
