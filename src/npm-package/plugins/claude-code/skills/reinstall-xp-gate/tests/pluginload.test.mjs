import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  pluginLoadVerdict, loadStatus, isHmrEnabled, startTimeMs, readRuntimeState,
} from '../scripts/lib/pluginload.mjs';

/**
 * There is no API for "which plugin version is the process running" (checked
 * 2026-12-04: the only plugin-manager route serves images, ESM is not mmapped,
 * the inspector is off). These pin the weaker question the filesystem CAN
 * answer -- could the running process have loaded the files on disk -- so the
 * check never claims a version it did not observe.
 */

const T = 1_000_000;

test('a plugin written before the process started is loaded', () => {
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T - 1000, hmrEnabled: false });
  assert.equal(r.verdict, 'loaded');
  assert.equal(loadStatus(r.verdict), 'PASS');
});

test('a plugin written after start with HMR on is hot-swappable, never asserted as loaded', () => {
  // Measured 2026-12-07: `dsh plugin add` bumped the package, HMR was on, and the
  // running plugin still reported the OLD version -- dsh-hmr reloads on profile
  // recomposition, and the bundles list had not changed. Reporting this as PASS
  // was false confidence, so it is a WARN now.
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T + 1000, hmrEnabled: true });
  assert.equal(r.verdict, 'hot-swappable');
  assert.notEqual(r.verdict, 'loaded', 'must not claim the new version is running');
  assert.equal(loadStatus(r.verdict), 'WARN', 'unobserved reload must not read as success');
  assert.match(r.detail, /重新组合/, 'detail must name the actual trigger');
  assert.match(r.detail, /delphi-review/, 'detail must say how to confirm');
});

test('a plugin written after start without HMR needs a restart', () => {
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T + 1000, hmrEnabled: false });
  assert.equal(r.verdict, 'stale-needs-restart');
  assert.equal(loadStatus(r.verdict), 'FAIL');
});

test('missing timestamps degrade to unknown, never to a pass', () => {
  for (const input of [
    { startedAt: 0, pluginMtime: T, hmrEnabled: true },
    { startedAt: T, pluginMtime: 0, hmrEnabled: true },
  ]) {
    const r = pluginLoadVerdict(input);
    assert.equal(r.verdict, 'unknown');
    assert.notEqual(loadStatus(r.verdict), 'PASS');
  }
});

test('equal timestamps count as loaded (install and start in the same instant)', () => {
  assert.equal(pluginLoadVerdict({ startedAt: T, pluginMtime: T, hmrEnabled: false }).verdict, 'loaded');
});

test('HMR follows the profile-context default for a web host', () => {
  // dsh-base: disabled: !!js "!ctx.get('profileContext')"
  assert.equal(isHmrEnabled({ cmdline: 'node dsh web --no-open', profilePatch: '' }), true);
  assert.equal(isHmrEnabled({ cmdline: 'node dsh run', profilePatch: '' }), false);
});

test('an explicit profile override wins over the default', () => {
  const off = '  - id: hmr\n    disabled: true\n';
  const on = '  - id: hmr\n    disabled: false\n';
  assert.equal(isHmrEnabled({ cmdline: 'node dsh web', profilePatch: off }), false);
  assert.equal(isHmrEnabled({ cmdline: 'node dsh run', profilePatch: on }), true);
});

test('startTimeMs returns 0 instead of throwing when the process is gone', () => {
  const read = () => { throw new Error('ENOENT'); };
  assert.equal(startTimeMs('999999', read, 100), 0);
});

test('readRuntimeState degrades to empty when web.pid is missing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtstate-'));
  try {
    const st = readRuntimeState({ home: tmp, readFileSync: fs.readFileSync });
    assert.equal(st.pid, '');
    assert.equal(st.startedAt, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('startTimeMs parses a real /proc entry', () => {
  // Field 22 of this very process: proves the parser against live data.
  const ms = startTimeMs(String(process.pid), fs.readFileSync, 100);
  assert.ok(ms > 0, 'must resolve a real process start');
  assert.ok(ms <= Date.now(), 'start cannot be in the future');
});
