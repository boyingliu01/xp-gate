/**
 * Remove obsolete deployed gate files left behind by an upgrade (S6 removed
 * the shell twins of gates 2/3/4/6/7/8/10). Called by every install/sync path:
 * shared-utils copyHooks/copyAdapters, update-hooks and doctor sync.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { OBSOLETE_MODULE_FILES, OBSOLETE_GATE_FILES } = require('./deploy-manifest.js');

/**
 * @param {{hooksDir?: string, adaptersDir?: string, hooksDirs?: string[],
 *   adaptersDirs?: string[], dryRun?: boolean, log?: (s: string) => void}} opts
 * @returns {string[]} resolved paths that were (or would be) removed
 */
function pruneObsoleteDeployedFiles(opts = {}) {
  const { hooksDir, adaptersDir, hooksDirs = [], adaptersDirs = [], dryRun = false, log } = opts;
  const hDirs = [...hooksDirs, ...(hooksDir ? [hooksDir] : [])];
  const aDirs = [...adaptersDirs, ...(adaptersDir ? [adaptersDir] : [])];
  const removed = [];
  const remove = (dir, rel) => {
    const target = path.join(dir, rel);
    if (!fs.existsSync(target)) return;
    if (!dryRun) {
      // Never silently destroy a customized leftover: keep a .bak copy before
      // removing it (walkthrough AR-1).
      let backup = `${target}.bak`;
      let n = 1;
      while (fs.existsSync(backup)) { backup = `${target}.bak.${n}`; n += 1; }
      try {
        fs.copyFileSync(target, backup);
        fs.unlinkSync(target);
      } catch {
        return;
      }
      if (log) log(`  backed up obsolete file ${target} -> ${backup}`);
    }
    removed.push(target);
    if (log) log(`  ${dryRun ? 'would remove obsolete' : 'removed obsolete'}: ${target}`);
  };
  for (const dir of hDirs) {
    for (const rel of OBSOLETE_MODULE_FILES) remove(dir, rel);
    for (const rel of OBSOLETE_GATE_FILES) remove(dir, rel);
  }
  for (const dir of aDirs) {
    for (const rel of OBSOLETE_MODULE_FILES) remove(dir, rel);
    for (const rel of OBSOLETE_GATE_FILES) remove(dir, rel);
  }
  return removed;
}

module.exports = { pruneObsoleteDeployedFiles };
