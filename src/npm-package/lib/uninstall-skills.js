/**
 * Which installed skill directories an uninstall may remove (#741, #663).
 *
 * Split out of uninstall.js, which was at its 1050-line bound: this is a self-contained
 * decision -- read the bundled tree, compare each installed copy, return what is safe --
 * and it needs nothing from the rest of the uninstaller.
 *
 * Both halves of this used to exist WITHOUT RUNNING. `globalSkillRoots()` had no call
 * site and threw on first use (`HOME_DIR` is a lazy getter, not a function), and
 * `planSkillRemovals()` was exported only so tests could reach it. An uninstall
 * therefore printed "Uninstall complete" while all 36 directories -- 12 skills across
 * Qoder, Claude Code and OpenCode -- stayed on disk and kept being loaded.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { HOME_DIR } = require('./shared-paths.js');

/**
 * Skill directory roots the CLI installs into, per platform (mirror of the
 * installers in install-skill.js). Read at call time so a test can point HOME at a
 * throwaway tree.
 */
function globalSkillRoots() {
  // #741: HOME_DIR is a LAZY GETTER, not a function. Calling it threw TypeError on
  // first use, which is why this helper had no call site and the skills always stayed.
  return [
    path.join(HOME_DIR, '.qoder', 'skills'),
    path.join(HOME_DIR, '.config', 'opencode', 'skills'),
    path.join(HOME_DIR, '.claude', 'skills'),
  ];
}
/**
 * The skill names this package ships -- read from the bundled tree, because
 * `installedSkills` is empty on a fully deployed machine (#682).
 */
function bundledSkillNames(bundledRoot) {
  try {
    return fs.readdirSync(bundledRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
/**
 * Decide which installed skill directories an uninstall may remove (#663).
 *
 * `uninstall` never touched skills at all, so 12 of them stayed in
 * ~/.qoder/skills/ and ~/.config/opencode/skills/ after `uninstall --global`, and
 * the next `init` treated them as already installed.
 *
 * Safety rule from the issue: only remove a directory whose content still matches
 * the bundled copy. A user's edits are not residue, and deleting them is a far
 * worse outcome than leaving a stale skill behind -- the user can always delete a
 * leftover, but cannot recover an edit we removed.
 *
 * Returns [{ path, label }] for the directories that are safe to delete.
 */
function planSkillRemovals(skillNames, installedRoot, bundledRoot) {
  const removals = [];
  if (!Array.isArray(skillNames)) return removals;

  for (const name of skillNames) {
    if (typeof name !== 'string' || !name) continue;
    const installedDir = path.join(installedRoot, name);
    const bundledDir = path.join(bundledRoot, name);
    if (!fs.existsSync(installedDir)) continue;
    // No bundled copy to compare against -> cannot prove it is untouched, so keep it.
    if (!fs.existsSync(bundledDir)) continue;
    if (directoryContentMatches(installedDir, bundledDir)) {
      removals.push({ path: installedDir, label: `${installedRoot}/${name}/` });
    }
  }
  return removals;
}
/**
 * Add the installed skill directories this package may remove (#741).
 *
 * Both halves existed and neither ran, so an uninstall printed "Uninstall complete"
 * while 36 directories stayed loaded. Planned per SKILL, not per platform root: the
 * safety rule keeps a modified copy, and collapsing them would delete the neighbours.
 */
function planGlobalSkillRemovalsInto(plan) {
  const bundledSkills = path.join(__dirname, '..', 'skills');
  const names = bundledSkillNames(bundledSkills);
  for (const root of globalSkillRoots()) {
    for (const removal of planSkillRemovals(names, root, bundledSkills)) {
      plan.push({ type: 'dir', path: removal.path, label: removal.label });
    }
  }
}

/**
 * True when two directory trees hold the same files with the same bytes.
 * Skips `.git` and node_modules, which are never part of a skill bundle.
 */
function directoryContentMatches(a, b) {
  const filesA = listFilesRelative(a);
  const filesB = listFilesRelative(b);
  if (filesA.length !== filesB.length) return false;
  for (let i = 0; i < filesA.length; i++) {
    if (filesA[i] !== filesB[i]) return false;
    try {
      if (!fs.readFileSync(path.join(a, filesA[i])).equals(fs.readFileSync(path.join(b, filesB[i])))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Sorted relative file paths under a directory. */
function listFilesRelative(root) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

module.exports = { globalSkillRoots, planSkillRemovals, planGlobalSkillRemovalsInto, bundledSkillNames };
