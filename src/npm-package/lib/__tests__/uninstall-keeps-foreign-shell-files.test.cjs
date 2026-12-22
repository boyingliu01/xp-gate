#!/usr/bin/env node
/**
 * @test REQ-770
 * @intent After #664 the uninstaller knows the global `core.hooksPath` directory is SHARED,
 *         so it classifies before deleting: xp-gate's files go, other people's stay and are
 *         reported. That works for `post-checkout` -- and fails for every `.sh` file, which
 *         is deleted unconditionally:
 *
 *           ~/.config/xp-gate/hooks/post-checkout   -> correctly kept, reported
 *           ~/.config/xp-gate/hooks/my-custom.sh    -> DELETED
 *           ~/.config/xp-gate/hooks/gate-99.sh      -> DELETED
 *
 *         The classification rule is:
 *
 *           if (OWNED_HOOK_NAMES.includes(name) || name.endsWith('.sh') || name === 'lib')
 *
 *         So an extension is treated as proof of ownership. It is not: `.sh` says what a
 *         file IS, not who wrote it, and the shared directory is exactly where other tools
 *         put their own shell scripts. The prior deletion preview did not list them either,
 *         so the loss is silent as well as unrequested.
 *
 * @intent WHY THE LIST IS THE RIGHT ANSWER. `OWNED_HOOK_NAMES` is already an exact
 *         enumeration of the entry points this package ships; `.sh` was an extra,
 *         broader branch beside it. Removing that branch makes ownership a question of
 *         identity rather than of naming, which is the only form that cannot delete a
 *         file it has never seen. `lib` stays because it is a directory this package owns
 *         wholesale, not an extension rule.
 * @covers AC-770-01, AC-770-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const UNINSTALL = path.join(__dirname, '..', 'uninstall.js');

/** The module under test, freshly loaded. */
function loadModule() {
  delete require.cache[require.resolve(UNINSTALL)];
  return require(UNINSTALL);
}

/** A hooks directory containing xp-gate's own files plus some foreign ones. */
function fixture(t, { owned, foreign }) {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-770-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const name of [...owned, ...foreign]) {
      fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n');
    }
    return dir;
  } catch (err) {
    throw new Error(`cannot build foreign-shell fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

test('AC-770-01: a foreign .sh file is not classified as xp-gate\'s', (t) => {
  const mod = loadModule();
  assert.strictEqual(typeof mod.planHooksDirRemoval, 'function');

  const dir = fixture(t, {
    owned: ['pre-commit'],
    foreign: ['my-custom.sh', 'gate-99.sh'],
  });

  const plan = mod.planHooksDirRemoval(dir);
  assert.strictEqual(plan.action, 'remove-owned-only',
    'the directory has foreign files, so it must be classified rather than removed wholesale');

  const foreignNames = plan.foreign.map((f) => f.name).sort();
  assert.deepStrictEqual(foreignNames, ['gate-99.sh', 'my-custom.sh'],
    'a `.sh` extension was read as proof of ownership; uninstall would delete a user\'s '
      + 'own script that was never listed in the preview (#770)');
});

test('AC-770-02 anti-vacuity: xp-gate\'s own hooks are still removed', (t) => {
  // A fix that kept everything would satisfy the case above and leave the package behind.
  const mod = loadModule();
  const dir = fixture(t, {
    owned: ['pre-commit', 'pre-push', 'post-commit'],
    foreign: ['my-custom.sh'],
  });

  const plan = mod.planHooksDirRemoval(dir);
  const ownedNames = plan.owned.sort();
  assert.deepStrictEqual(ownedNames, ['post-commit', 'pre-commit', 'pre-push'],
    'the package\'s own hook entry points are no longer classified as its own');
});

test('AC-770-03: a directory with nothing foreign is still removed wholesale', (t) => {
  const mod = loadModule();
  const dir = fixture(t, { owned: ['pre-commit', 'pre-push'], foreign: [] });
  const plan = mod.planHooksDirRemoval(dir);
  assert.strictEqual(plan.action, 'remove-all',
    'a directory holding only xp-gate files should be removed as a whole, not itemised');
});
