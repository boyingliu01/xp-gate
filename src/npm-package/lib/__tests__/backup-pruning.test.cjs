#!/usr/bin/env node
/**
 * @test REQ-756
 * @intent `~/.config/xp-gate/backup/` only ever grew. Every `install-skill` (and therefore
 *         every `update-skill`, which reuses the same path) left one full copy of the skill
 *         PER PLATFORM, with no pruning and no cleanup at uninstall:
 *
 *           $ xp-gate install-skill delphi-review --force   # five times
 *           backup dirs: 20        size: 2.6 MB
 *           # ten more runs
 *           backup dirs: 60        size: 7.8 MB         <- strictly linear
 *
 *         Measured on the author's real machine while this fix was written: 174 directories,
 *         11 MB. The backup exists so a failed install can be rolled back; keeping every
 *         copy ever made does not improve that, because only the newest one can be restored
 *         to.
 *
 * @intent THE RISK IN THE OBVIOUS FIX. Deleting the directory wholesale after a successful
 *         install removes the very thing the backup is for -- and a rollback is the one
 *         operation a user cannot recover from being unavailable. So the pruning keeps the
 *         MOST RECENT copies and drops the oldest, and the case below pins both directions:
 *         old copies go, the newest survive.
 * @covers AC-756-01, AC-756-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const LIB = path.join(__dirname, '..', 'install-skill.js');

/**
 * Load a module with CONFIG_DIR pointed at a scratch directory.
 *
 * `shared-paths.js` resolves CONFIG_DIR lazily, so stubbing HOME before the require is both
 * sufficient and honest -- the module then writes where the test can see it.
 */
function withScratchHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-756-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  // CONFIG_DIR is derived from HOME at load time, so EVERY module that captured it has to
  // be dropped, not just shared-paths: install-skill destructures it once at import.
  const loaded = [require.resolve('../shared-paths.js'), require.resolve('../install-skill.js')];
  const saved = loaded.map((id) => [id, require.cache[id]]);
  for (const id of loaded) delete require.cache[id];
  try {
    return fn(home, require(LIB));
  } finally {
    process.env.HOME = previous;
    for (const [id, mod] of saved) {
      if (mod) require.cache[id] = mod;
      else delete require.cache[id];
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Create `n` fake backup directories, oldest first. */
function seedBackups(configDir, n) {
  const backupRoot = path.join(configDir, 'backup');
  const names = [];
  try {
    fs.mkdirSync(backupRoot, { recursive: true });
    for (let i = 0; i < n; i += 1) {
      // Ascending timestamps so "newest" is unambiguous.
      const name = `delphi-review-${1000 + i}-skills`;
      fs.mkdirSync(path.join(backupRoot, name), { recursive: true });
      fs.writeFileSync(path.join(backupRoot, name, 'SKILL.md'), `v${i}\n`);
      names.push(name);
    }
  } catch (err) {
    throw new Error(`cannot seed backups under ${backupRoot}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return { backupRoot, names };
}

test('AC-756-01: pruning keeps the newest copies and removes the oldest', () => {
  const { pruneSkillBackups } = require(LIB);
  assert.strictEqual(typeof pruneSkillBackups, 'function',
    'no pruning entry point exists; the backup directory can only grow (#756)');

  withScratchHome((home) => {
    const configDir = path.join(home, '.config', 'xp-gate');
    const { backupRoot, names } = seedBackups(configDir, 10);

    pruneSkillBackups(3, configDir);

    const left = fs.readdirSync(backupRoot).sort();
    assert.deepStrictEqual(left, names.slice(-3).sort(),
      'pruning must keep the NEWEST copies: only they can be rolled back to, and a '
        + 'rollback the user cannot perform is worse than a full disk');
  });
});

test('AC-756-02 anti-vacuity: nothing is deleted when under the limit', () => {
  // A prune that emptied the directory would satisfy the case above and destroy the
  // rollback path entirely.
  const { pruneSkillBackups } = require(LIB);

  withScratchHome((home) => {
    const configDir = path.join(home, '.config', 'xp-gate');
    const { backupRoot } = seedBackups(configDir, 2);

    pruneSkillBackups(5, configDir);

    assert.strictEqual(fs.readdirSync(backupRoot).length, 2,
      'a directory under the limit was pruned; the rollback for a recent install is gone');
  });
});

test('AC-756-03: a missing backup directory is not an error', () => {
  // Every fresh install calls this before any backup exists.
  const { pruneSkillBackups } = require(LIB);
  withScratchHome(() => {
    assert.doesNotThrow(() => pruneSkillBackups(5));
  });
});
