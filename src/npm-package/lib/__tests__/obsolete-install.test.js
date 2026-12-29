/**
 * @test REQ-S6-OBSOLETE-CLEANUP
 * @intent An upgraded install must not keep the deleted shell twins of gates
 *         2/3/4/6/7/8/10. A sync/install deletes those stale entry and gate
 *         scripts explicitly (walkthrough AR-01 / ARCH-1).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pruneObsoleteDeployedFiles } = require('../obsolete-install.js');
const { copyHooks } = require('../shared-utils.js');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('S6 obsolete deployed-file cleanup', () => {
  it('removes obsolete gate entries and gate scripts but keeps live files', () => {
    const hooks = mkTmp('xp-obsolete-hooks-');
    const adapters = mkTmp('xp-obsolete-adapters-');
    try {
      fs.mkdirSync(path.join(hooks, 'gate-entries'), { recursive: true });
      fs.writeFileSync(path.join(hooks, 'gate-entries', 'gate-3-entry.sh'), 'stale');
      fs.writeFileSync(path.join(hooks, 'gate-entries', 'gate-5-entry.sh'), 'live');
      fs.writeFileSync(path.join(adapters, 'gate-7.sh'), 'stale');
      fs.writeFileSync(path.join(adapters, 'gate-12-file-hygiene.sh'), 'live');

      const removed = pruneObsoleteDeployedFiles({ hooksDir: hooks, adaptersDir: adapters });

      expect(removed.length).toBe(2);
      expect(fs.existsSync(path.join(hooks, 'gate-entries', 'gate-3-entry.sh'))).toBe(false);
      expect(fs.existsSync(path.join(hooks, 'gate-entries', 'gate-3-entry.sh.bak'))).toBe(true);
      expect(fs.existsSync(path.join(hooks, 'gate-entries', 'gate-5-entry.sh'))).toBe(true);
      expect(fs.existsSync(path.join(adapters, 'gate-7.sh'))).toBe(false);
      expect(fs.existsSync(path.join(adapters, 'gate-12-file-hygiene.sh'))).toBe(true);
    } finally {
      fs.rmSync(hooks, { recursive: true, force: true });
      fs.rmSync(adapters, { recursive: true, force: true });
    }
  });

  it('dry run reports without deleting', () => {
    const hooks = mkTmp('xp-obsolete-dry-');
    try {
      fs.mkdirSync(path.join(hooks, 'gate-entries'), { recursive: true });
      fs.writeFileSync(path.join(hooks, 'gate-entries', 'gate-8-entry.sh'), 'stale');
      const removed = pruneObsoleteDeployedFiles({ hooksDir: hooks, dryRun: true });
      expect(removed.length).toBe(1);
      expect(fs.existsSync(path.join(hooks, 'gate-entries', 'gate-8-entry.sh'))).toBe(true);
    } finally {
      fs.rmSync(hooks, { recursive: true, force: true });
    }
  });

  it('the install path (copyHooks) deletes a stale installed gate entry', () => {
    const src = mkTmp('xp-obsolete-src-');
    const dest = mkTmp('xp-obsolete-dest-');
    try {
      fs.mkdirSync(path.join(src, 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(src, 'hooks', 'pre-commit'), 'hook');
      fs.mkdirSync(path.join(dest, 'gate-entries'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'gate-entries', 'gate-6-entry.sh'), 'stale');
      copyHooks(src, dest);
      expect(fs.existsSync(path.join(dest, 'gate-entries', 'gate-6-entry.sh'))).toBe(false);
      expect(fs.existsSync(path.join(dest, 'pre-commit'))).toBe(true);
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(dest, { recursive: true, force: true });
    }
  });
});
