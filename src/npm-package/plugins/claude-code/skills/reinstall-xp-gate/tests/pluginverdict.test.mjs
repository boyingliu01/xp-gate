import test from 'node:test';
import assert from 'node:assert/strict';
import { pluginVerdict } from '../scripts/lib/pluginverdict.mjs';

/**
 * The check that compared an agent plugin against the xp-gate CLI version
 * reported two FAILs on a current install on 2026-12-01 (CLI 0.41.10, plugins
 * 0.41.51). These pin the replacement: compare a plugin to its OWN latest
 * release, and never let a failed lookup pass as "current".
 */

test('an identical version is PASS', () => {
  const r = pluginVerdict({ installed: '0.41.51', latest: '0.41.51' });
  assert.equal(r.status, 'PASS');
});

test('a version behind its own latest is FAIL', () => {
  const r = pluginVerdict({ installed: '0.39.1', latest: '0.41.51', pkgName: '@boyingliu01/opencode-plugin' });
  assert.equal(r.status, 'FAIL');
  assert.match(r.detail, /0\.39\.1/);
  assert.match(r.detail, /0\.41\.51/);
  assert.match(r.detail, /@boyingliu01\/opencode-plugin/, 'the FAIL must name what to upgrade');
});

test('a version ahead of latest is PASS, not FAIL', () => {
  // A local build or a yanked release must not read as "needs downgrade".
  assert.equal(pluginVerdict({ installed: '0.41.52', latest: '0.41.51' }).status, 'PASS');
});

test('an unknown latest is WARN, never PASS', () => {
  // A failed registry lookup is not evidence of being up to date -- the exact
  // false-positive this project keeps hitting.
  const r = pluginVerdict({ installed: '0.41.51', latest: '' });
  assert.equal(r.status, 'WARN');
  assert.notEqual(r.status, 'PASS');
  assert.match(r.detail, /无法确认最新版/);
});

test('the CLI version is not the comparison target', () => {
  // The regression that motivated this module: plugin 0.41.51 beside CLI
  // 0.41.10 is CORRECT (they are independent packages). Passing the CLI
  // version in as `latest` would wrongly FAIL it -- this asserts the plugin's
  // own latest wins.
  assert.equal(pluginVerdict({ installed: '0.41.51', latest: '0.41.51' }).status, 'PASS');
  assert.equal(pluginVerdict({ installed: '0.41.51', latest: '0.41.10' }).status, 'PASS');
});

test('a missing installed version does not crash', () => {
  const r = pluginVerdict({ installed: '', latest: '' });
  assert.equal(r.status, 'WARN');
  assert.match(r.detail, /\?/);
});

test('the lookup failure reason is carried into the WARN', () => {
  // "could not check" without "why" trains the operator to ignore the line.
  const r = pluginVerdict({ installed: '0.41.52', latest: '', lookupError: 'timeout after 3 attempt(s)' });
  assert.equal(r.status, 'WARN');
  assert.match(r.detail, /timeout/, 'the reason must survive into the detail');
});

test('a successful lookup carries no stray error text', () => {
  const r = pluginVerdict({ installed: '0.41.52', latest: '0.41.52', lookupError: '' });
  assert.equal(r.status, 'PASS');
  assert.doesNotMatch(r.detail, /无法确认|timeout/);
});
