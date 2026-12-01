const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  HOME_DIR,
  CONFIG_DIR,
  CONFIG_FILE,
  TEMPLATE_DIR,
  GLOBAL_HOOKS_DIR,
  GLOBAL_ADAPTERS_DIR,
  GLOBAL_MODULES_DIR,
} = require('./shared-paths.js');
const { HOOK_FILES } = require('./deploy-manifest.js');

const BACKUP_DIR = path.join(CONFIG_DIR, '.uninstall-backup');

/**
 * Skill directory roots the CLI installs into, per platform (mirror of the
 * installers in install-skill.js). Read at call time so a test can point HOME at a
 * throwaway tree.
 */
function globalSkillRoots() {
  return [
    path.join(HOME_DIR(), '.qoder', 'skills'),
    path.join(HOME_DIR(), '.config', 'opencode', 'skills'),
    path.join(HOME_DIR(), '.claude', 'skills'),
  ];
}

/**
 * Directories and files inside ~/.config/xp-gate/ that `setup-global` creates
 * and that `uninstall` used to leave behind (#663).
 *
 * `ownedByPath: true` marks entries the installer writes at a FIXED path under
 * our own config directory -- there is no other way they got there, so a content
 * signature is the wrong test for them (#714). It matters most for
 * `package.json`: its body is nothing but dependency pins (`js-yaml`, `zod`), so
 * no signature string can ever match it, and demanding one meant the file was
 * scheduled for deletion and then skipped at delete time. `xp-gate.json` is
 * equally ours -- the uninstaller itself writes `mode: "uninstalled"` into it
 * moments earlier -- and was likewise reported as foreign.
 */
const GLOBAL_INSTALL_RESIDUE = [
  { key: 'modules', label: 'modules/', ownedByPath: true },
  { key: 'node_modules', label: 'node_modules/', ownedByPath: true },
  { key: 'package.json', label: 'package.json', ownedByPath: true },
  { key: 'package-lock.json', label: 'package-lock.json', ownedByPath: true },
  { key: 'xp-gate.json', label: 'xp-gate.json', ownedByPath: true },
];

/** User DATA that must survive an uninstall, and must be reported as retained. */
const GLOBAL_USER_DATA = [
  { key: '.delphi-config.json', label: '.delphi-config.json (your Delphi expert config)' },
];

/**
 * Directories under the config dir that the uninstall snapshot must NOT copy.
 *
 * #724: `createBackupSnapshot()` copied every plan entry, so an uninstall wrote a
 * full second copy of `node_modules/` (~1000 files, ~12 MB) into
 * `.uninstall-backup/`. That is the one thing here with no rollback value: it is
 * a dependency tree npm regenerates from `package.json` in seconds, and it was
 * the difference between a snapshot of a few config files and a 12 MB directory.
 */
const UNBACKUPABLE_DIRS = new Set(['node_modules', 'modules']);

/**
 * How many uninstall snapshots to keep.
 *
 * #724: the snapshot directory is named `uninstall-<timestamp>` and nothing ever
 * pruned it, so every uninstall added another full copy and the directory only
 * grew. Keeping the most recent few preserves the "I uninstalled by accident"
 * recovery path without letting the directory become unbounded.
 */
const BACKUP_RETENTION = 3;

/**
 * Signature strings used to verify file ownership.
 * Each hook/adapter file contains a unique marker string.
 */
const SIGNATURES = {
  'pre-commit': 'OpenCode Quality Gates - Pre-Commit Hook',
  'pre-push': 'Pre-push Hook - Code Walkthrough Result Validator',
  'post-merge': 'XP-Gate VERSION sync hook',
  'adapter-common.sh': 'detect_project_lang()'
};

function isXpGateFile(filePath, signature) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.includes(signature);
  } catch {
    return false;
  }
}

/**
 * Verify file ownership using manifest sha256 first, then fall back to signature.
 * Returns true if the file belongs to xp-gate (by either method).
 */
function verifyFileOwnership(filePath, manifestEntry, signature) {
  if (!fs.existsSync(filePath)) return false;

  // Level 1: manifest sha256 check
  if (manifestEntry && manifestEntry.sha256) {
    try {
      const content = fs.readFileSync(filePath);
      const actualSha256 = crypto.createHash('sha256').update(content).digest('hex');
      if (actualSha256 === manifestEntry.sha256) {
        return true; // Exact sha256 match
      }
      console.warn(`  Warning: sha256 mismatch for ${path.basename(filePath)}, falling back to signature check`);
    } catch (e) {
      // Fall through to signature check
    }
  }

  // Level 2: signature string fallback
  return isXpGateFile(filePath, signature);
}

function getConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Persist the config, or throw with the path.
 *
 * Uninstall edits this file to drop what it removed; a silent failure would leave the
 * config pointing at things that no longer exist.
 */
function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch (err) {
    throw new Error(`cannot save config to ${CONFIG_FILE}: ${err.message}`);
  }
}

function getGitDir() {
  try {
    const { execSync } = require('child_process');
    return execSync('git rev-parse --git-dir', { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function getCurrentHooksPath() {
  try {
    const { execSync } = require('child_process');
    const result = execSync('git config --global core.hooksPath', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return result.trim();
  } catch {
    return null;
  }
}

function unsetHooksPath() {
  try {
    const { execSync } = require('child_process');
    execSync('git config --global --unset core.hooksPath', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return true;
  } catch (e) {
    console.warn(`  Warning: Could not unset core.hooksPath: ${e.message}`);
    return false;
  }
}

/**
 * Create a backup snapshot of files/dirs before deletion.
 *
 * #724: two scoping rules keep this proportionate. `node_modules/` and
 * `modules/` are skipped outright -- they are regenerable from package.json, and
 * copying them made the snapshot ~1000 files / 12 MB. Everything else is copied
 * as before, so the recovery path for real config is unchanged.
 */
function createBackupSnapshot(plan) {
  // Use a unique backup dir for this uninstall session
  const sessionBackup = path.join(BACKUP_DIR, `uninstall-${Date.now()}`);
  fs.mkdirSync(sessionBackup, { recursive: true });

  const backupMeta = { sessionBackup, entries: [] };

  for (const item of plan) {
    if (!item.path || !fs.existsSync(item.path)) continue;
    // Retained user data is not being deleted, so there is nothing to roll back.
    if (item.retain === true) continue;
    if (UNBACKUPABLE_DIRS.has(path.basename(item.path))) continue;

    const relPath = path.basename(item.path);
    const destPath = path.join(sessionBackup, relPath);

    try {
      const stat = fs.statSync(item.path);
      if (stat.isDirectory()) {
        copyDirSync(item.path, destPath);
      } else {
        fs.copyFileSync(item.path, destPath);
      }
      backupMeta.entries.push({ rel: relPath, original: item.path });
    } catch (e) {
      console.warn(`  Warning: Could not backup ${item.path}: ${e.message}`);
    }
  }

  pruneOldBackups(sessionBackup);

  return backupMeta;
}

/**
 * Keep only the newest BACKUP_RETENTION uninstall snapshots (#724).
 *
 * Snapshots are named `uninstall-<epoch-ms>`, so a plain reverse-sort of the
 * directory names is a correct newest-first order without reading any metadata.
 * An empty snapshot (every entry was skipped) is removed rather than counted
 * toward the retention budget -- otherwise a run that backed up nothing would
 * evict a snapshot that actually held config.
 */
function pruneOldBackups(sessionBackup) {
  try {
    if (isDirEmpty(sessionBackup)) {
      fs.rmdirSync(sessionBackup);
      return;
    }
    const sessions = fs
      .readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('uninstall-'))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const stale of sessions.slice(BACKUP_RETENTION)) {
      fs.rmSync(path.join(BACKUP_DIR, stale), { recursive: true, force: true });
    }
  } catch {
    // Pruning is housekeeping. Failing it must never fail the uninstall, which
    // has already done the work the user asked for.
  }
}

function isDirEmpty(dir) {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/**
 * Copy a directory tree.
 *
 * An unreadable source aborts with the path named: a partial backup is worse than
 * none, because it looks like a backup.
 */
function copyDirSync(src, dest) {
  let entries;
  try {
    fs.mkdirSync(dest, { recursive: true });
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot copy ${src} to ${dest}: ${err.message}`);
  }
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function cleanupBackup(backupMeta) {
  if (!backupMeta || !backupMeta.sessionBackup) return;
  try {
    fs.rmSync(backupMeta.sessionBackup, { recursive: true, force: true });
    // Remove parent backup dir if empty
    try {
      const parent = path.dirname(backupMeta.sessionBackup);
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    } catch {
      // Ignore cleanup failures
    }
  } catch {
    // Ignore cleanup failures
  }
}

/**
 * Build the uninstall plan based on mode.
 * Returns an array of operation objects: { type, path, signature, label, critical }
 */
/**
 * Append the project-local uninstall entries to `plan`.
 *
 * Split out of `buildPlan`, which measured CCN 17 over 158 lines by holding
 * both modes. `plan` is passed in rather than returned so the two halves
 * compose without either owning the list, and the shared template entry stays
 * in `buildPlan` where it belongs to neither.
 *
 * @param {Array<object>} plan
 * @param {object|null} manifest
 */
/**
 * Plan the five entries every local install creates.
 *
 * All fully owned (signature checked) and all `critical`: these are the files that
 * make the gates run, so uninstalling must not leave one behind.
 */
function pushHookEntries(plan, hooksDir, githooksDir) {
  const owned = (base, name, manifestKey) => plan.push({
    type: 'file',
    path: path.join(base, name),
    signature: SIGNATURES[name],
    label: manifestKey,
    manifestKey,
    critical: true,
  });

  owned(hooksDir, 'pre-commit', '.git/hooks/pre-commit');
  owned(hooksDir, 'pre-push', '.git/hooks/pre-push');
  owned(hooksDir, 'post-merge', '.git/hooks/post-merge');
  owned(githooksDir, 'adapter-common.sh', 'githooks/adapter-common.sh');

  const adaptersDir = path.join(githooksDir, 'adapters');
  if (fs.existsSync(adaptersDir)) {
    plan.push({ type: 'dir', path: adaptersDir, label: 'githooks/adapters/', critical: true });
  }
}

/**
 * Plan the project-level config files `init` generates.
 *
 * Matched by a content SIGNATURE rather than by ownership, and non-critical: a
 * project that edited its own baseline keeps it.
 */
function pushProjectConfigEntries(plan, projectRoot) {
  const files = [
    { name: '.xp-gate-config.json', signature: '"languages"' },
    { name: '.warnings-baseline.json', signature: '"warnings"' },
  ];
  for (const { name, signature } of files) {
    const target = path.join(projectRoot, name);
    if (!fs.existsSync(target)) continue;
    plan.push({ type: 'file', path: target, signature, label: name, critical: false });
  }
}

function buildLocalPlanInto(plan, manifest) {
    const gitDir = getGitDir();
    if (gitDir) {
      const projectRoot = path.dirname(gitDir);
      const hooksDir = path.join(projectRoot, '.git', 'hooks');
      const githooksDir = path.join(projectRoot, 'githooks');

      pushHookEntries(plan, hooksDir, githooksDir);
      pushProjectConfigEntries(plan, projectRoot);
    }
}

/**
 * Append the global uninstall entries to `plan`.
 *
 * @param {Array<object>} plan
 * @param {object|null} manifest
 */
/**
 * Plan the files `setup-global` writes outside the hook/config entries.
 *
 * #663: setup-global also writes `modules/`, a `node_modules/` tree, `package.json`,
 * `package-lock.json` and the `xp-gate.json` manifest. None were in the plan, so
 * uninstall printed "Uninstall complete" over an installation still ~1000 files on
 * disk. The residue is not cosmetic: a leftover `node_modules/` makes the NEXT
 * setup-global skip its own install and reuse a stale dependency tree, and a leftover
 * `xp-gate.json` carries the previous manifest into `doctor`, which reports it as the
 * current installation.
 */
function planGlobalInstallResidue(plan) {
  for (const item of GLOBAL_INSTALL_RESIDUE) {
    const target = path.join(CONFIG_DIR, item.key);
    // One stat, not exists-then-stat: the pair has a window in which the entry can
    // vanish and the second call throws.
    let isDir;
    try {
      isDir = fs.statSync(target).isDirectory();
    } catch {
      continue; // absent or unreadable: nothing to plan
    }
    plan.push({
      type: isDir ? 'dir' : 'file',
      path: target,
      label: item.label,
      critical: false,
      // #714: a fixed-path file we install ourselves needs no content signature.
      // Carrying the flag through the plan is what makes the delete happen instead
      // of stopping at "does not contain xp-gate signature".
      ownedByPath: item.ownedByPath === true,
    });
  }
}

function buildGlobalPlanInto(plan, manifest) {
    plan.push({
      type: 'gitconfig',
      action: 'unset-hooks-path',
      expectedPath: GLOBAL_HOOKS_DIR,
      label: 'git config --global core.hooksPath',
      critical: true
    });
    if (fs.existsSync(GLOBAL_HOOKS_DIR)) {
      plan.push({
        type: 'dir',
        path: GLOBAL_HOOKS_DIR,
        label: '~/.config/xp-gate/hooks/',
        critical: true
      });
    }
    if (fs.existsSync(GLOBAL_ADAPTERS_DIR)) {
      plan.push({
        type: 'dir',
        path: GLOBAL_ADAPTERS_DIR,
        label: '~/.config/xp-gate/adapters/',
        critical: true
      });
    }

    planGlobalInstallResidue(plan);

    // User data is deliberately NOT deleted. Reporting it is the second half of
    // the fix: leaving it behind silently is how a user ends up with a stray
    // config they cannot attribute.
    for (const item of GLOBAL_USER_DATA) {
      const target = path.join(CONFIG_DIR, item.key);
      if (fs.existsSync(target)) {
        plan.push({
          type: 'retain',
          retain: true,
          path: target,
          label: item.label,
          critical: false
        });
      }
    }
}

function buildPlan(mode) {
  const config = getConfig();
  const manifest = config && config.manifest ? config.manifest : null;
  const plan = [];
  if (mode === 'local') {
    buildLocalPlanInto(plan, manifest);
  } else if (mode === 'global') {
    buildGlobalPlanInto(plan, manifest);
  }

  // Template dir is common to both modes
  if (fs.existsSync(TEMPLATE_DIR)) {
    plan.push({
      type: 'dir',
      path: TEMPLATE_DIR,
      label: '~/.config/opencode/git-hooks-template/',
      critical: true
    });
  }

  return plan;
}

/**
 * Remove a single file item with ownership verification.
 * @returns {boolean} true on success, false on skip (not xp-gate owned)
 */
function removeFile(item, config, state) {
  // #714: `ownedByPath` entries are files the installer writes at a fixed path
  // inside our own ~/.config/xp-gate/ directory, so ownership is established by
  // the path itself. Without this branch the residue files fell through to
  // verifyFileOwnership() with neither a manifest entry nor a signature, and
  // isXpGateFile() evaluated `content.includes(undefined)` -- always false. The
  // file was listed in the plan, "uninstall complete" was printed, and the file
  // stayed.
  if (item.ownedByPath === true) {
    if (!fs.existsSync(item.path)) return false;
    try {
      fs.unlinkSync(item.path);
    } catch (err) {
      // Report a failure AS a failure: printing "Removed" for a file still on disk
      // is the residue problem this command exists to end.
      console.error(`  ✗ Could not remove ${item.label}: ${err.message}`);
      if (state) state.any = true;
      return false;
    }
    console.log(`  Removed ${item.label}`);
    return true;
  }

  const manifestEntry = config.manifest && config.manifest.files
    ? config.manifest.files[item.manifestKey]
    : null;

  if (!verifyFileOwnership(item.path, manifestEntry, item.signature)) {
    if (fs.existsSync(item.path)) {
      console.warn(`  Warning: ${item.label} does not contain xp-gate signature — skipping`);
      if (state) state.kept += 1;
    }
    return false;
  }

  fs.unlinkSync(item.path);
  console.log(`  Removed ${item.label}`);
  return true;
}

/**
 * Remove a directory item.
 * @returns {boolean} true if dir existed and was removed, false otherwise
 */
function removeDir(item, config, state) {
  if (!fs.existsSync(item.path)) return false;

  // #664: the global `core.hooksPath` is a SHARED directory -- `git lfs install`
  // writes its own hooks into it -- so a blind recursive delete of a hooks dir
  // removes another tool's working files. Classify first; when foreign content is
  // present, delete only xp-gate's own entries and say what was kept.
  //
  // Restricted to directories that ARE a hooks dir. The template dir and the
  // adapters dir are wholly xp-gate-owned (the template legitimately contains an
  // `adapters/` subdir, which would otherwise be read as foreign), so only a path
  // that looks like a hooks root gets the conservative treatment.
  const isHooksDir = /(^|[\/])hooks$/.test(item.path) || item.label.includes('hooks/');
  const removal = isHooksDir ? planHooksDirRemoval(item.path) : { action: 'remove-all' };
  if (removal.action === 'remove-owned-only') {
    for (const name of removal.owned) {
      fs.rmSync(path.join(item.path, name), { recursive: true, force: true });
    }
    try { fs.rmdirSync(item.path); } catch { /* non-empty: foreign files remain */ }
    const sources = removal.foreign.map((f) => (f.source ? `${f.name} (${f.source})` : f.name));
    console.log(`  Removed xp-gate hooks from ${item.label}`);
    console.log(`  ⚠️  Kept ${removal.foreign.length} file(s) that are not xp-gate's: ${sources.join(', ')}`);
    console.log('     The global core.hooksPath is a shared directory; other tools (e.g. git lfs) install here.');
    if (state && removal.foreign.length > 0) state.kept += 1;
    return true;
  }

  fs.rmSync(item.path, { recursive: true, force: true });
  console.log(`  Removed ${item.label}`);
  return true;
}

/**
 * Unset core.hooksPath if it matches the expected xp-gate path.
 * @returns {boolean} true if unset was performed or already unset, false on mismatch
 */
function unsetGitConfigIfMatch(item) {
  const currentPath = getCurrentHooksPath();
  if (currentPath === null || currentPath === '') {
    console.log(`  ${item.label} — not set`);
    return true;
  }
  // #656: git returns a forward-slash path ("C:/Users/.../hooks"), while
  // item.expectedPath is built with path.join (backslashes on Windows). A raw
  // === compares these as different and the unset is silently skipped, leaving
  // a dangling core.hooksPath. Normalize both sides to an absolute, real path.
  if (sameHooksPath(currentPath, item.expectedPath)) {
    unsetHooksPath();
    console.log(`  Unset ${item.label}`);
    return true;
  }
  console.warn(`  Warning: core.hooksPath (${currentPath}) does not match xp-gate path — skipping unset`);
  return false;
}

/**
 * True when two hook-directory paths refer to the same location (#656), tolerant
 * of forward/back slashes, trailing separators, and case differences on Windows.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameHooksPath(a, b) {
  const norm = (p) => {
    let r = path.resolve(p);
    try { r = fs.realpathSync.native(r); } catch { /* path need not exist */ }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * Execute a single plan item (file/dir/gitconfig).
 * @returns {boolean} true on success, false on skip/failure
 */
function executePlanItem(item, config, state) {
  if (item.type === 'file') return removeFile(item, config, state);
  if (item.type === 'dir') return removeDir(item, config, state);
  if (item.type === 'gitconfig' && item.action === 'unset-hooks-path') return unsetGitConfigIfMatch(item);
  return false;
}

/**
 * @param {string[]} args CLI arguments
 * @returns {number} exit code (0 = success, 1 = error)
 */
/**
 * Print what is about to happen, with removal and retention stated separately.
 *
 * #724: 'retain' entries used to be printed under "The following will be removed"
 * and then kept, with no further mention anywhere in the output. A user scripting
 * cleanup from this preview would delete a directory they had been told was already
 * gone. The two groups are separate now, and the retained list is echoed again at the
 * end of the run.
 *
 * @param {string} mode
 * @param {Array} plan
 * @param {Array} purgeDirs
 * @param {{purge?: boolean}} options
 * @returns {Array} the retained entries, which the caller restates at the end
 */
function printUninstallPlan(mode, plan, purgeDirs, options) {
  console.log(`XP-Gate Uninstall (${mode} mode)`);
  console.log('=======================\n');

  const removable = plan.filter((item) => item.retain !== true);
  const retained = plan.filter((item) => item.retain === true);

  console.log('The following will be removed:\n');
  for (const item of removable) {
    console.log(`  • ${item.label}`);
  }

  if (retained.length > 0) {
    console.log('\nThe following will be KEPT (your data):\n');
    for (const item of retained) {
      console.log(`  • ${item.label}`);
    }
  }

  if (options.purge) {
    console.log('\nPurge mode — additional cleanup:');
    for (const d of purgeDirs) {
      console.log(`  • ${d.label}`);
    }
  }
  return retained;
}

/**
 * Run the plan: state machine, backup, removals, purge, final state write.
 *
 * The ORDER is the safety property. The state moves to `uninstalling` BEFORE anything
 * is removed, so a crash halfway leaves a config saying "do not trust this
 * installation" rather than one claiming to be active. The backup is taken before the
 * destructive loop for the same reason.
 *
 * Errors do not stop the run: one unwritable file must not strand the rest. They are
 * collected into the return value, which decides whether the backup is cleaned up.
 *
 * @returns {{hadErrors: boolean, backupMeta: object}} `backupMeta` is returned so the
 *   caller can decide whether to keep or discard the snapshot.
 */
/**
 * Delete the whole directories `--purge` asks for.
 *
 * Separate from the plan loop because these are trees removed with `force`, not
 * owned files: there is no signature to check and no partial failure to report
 * beyond "could not remove". A dry run prints them in the preview's shape, because
 * the preview only lists what the PLAN will touch.
 *
 * @param {Array<{label: string, path: string}>} purgeDirs
 * @param {{dryRun?: boolean}} options
 * @returns {boolean} whether anything failed
 */
function runPurge(purgeDirs, options) {
  let failed = false;
  for (const dir of purgeDirs) {
    if (options.dryRun) {
      console.log(`  • ${dir.label}`);
      continue;
    }
    if (!fs.existsSync(dir.path)) continue;
    try {
      fs.rmSync(dir.path, { recursive: true, force: true });
      console.log(`  Removed ${dir.label}`);
    } catch (err) {
      console.warn(`  Warning: Could not remove ${dir.label}: ${err.message}`);
      failed = true;
    }
  }
  return failed;
}

function executeUninstallPlan(plan, config, purgeDirs, options) {
  // §4.8 State machine: active → uninstalling
  saveConfig({ ...config, mode: 'uninstalling' });

  // §4.12 Step 4: Create backup snapshot before destructive operations
  const backupMeta = createBackupSnapshot(plan);

  // §4.12 Execute operations in order (non-destructive first, then destructive)
  let hadErrors = false;

  // #771: `false` means SKIP as often as FAILURE -- absent file, or kept on purpose
  // (#770). Only removeFile knows which happened, so it sets the flag there.
  const state = { any: false, kept: 0 };
  for (const item of plan) {
    try {
      executePlanItem(item, config, state);
    } catch (e) {
      console.warn(`  Warning: Could not remove ${item.label}: ${e.message}`);
      state.any = true;
    }
  }
  hadErrors = state.any;

  const purgeErrors = options.purge ? runPurge(purgeDirs, options) : false;

  // §4.8 State machine: uninstalling → uninstalled
  try {
    saveConfig({
      ...getConfig() || config,
      mode: 'uninstalled',
      uninstalled: new Date().toISOString(),
      manifest: undefined,
    });
  } catch (e) {
    // purge mode: config dir has been deleted, save is non-critical
    if (!options.purge) throw e;
    console.warn(`  Warning: Could not save config: ${e.message}`);
  }

  // §4.12 Step 11: Clean up backup on success
  // #771: a kept file still needs a rollback, so it holds the snapshot open even
  // though keeping it is correct behaviour (#770) and not an error (#724).
  if (!hadErrors && state.kept === 0) {
    cleanupBackup(backupMeta);
  }
    return { hadErrors: hadErrors || purgeErrors, backupMeta };
}

/**
 * Decide the install mode and build the plan (plus purge targets).
 *
 * Returns `mode: null` when there is nothing xp-gate-shaped on this machine, which
 * the caller reports as a clean exit -- uninstalling twice is not an error, and
 * saying so twice is idempotency (#AC-09), not noise.
 *
 * Purge targets are scoped to the MODE: a local install has a project `.xp-gate/`
 * worth removing, a global one does not, and `force` flags override the recorded
 * mode so a half-broken config can still be cleaned up.
 *
 * @param {object} config
 * @param {{forceLocal?: boolean, forceGlobal?: boolean, purge?: boolean}} options
 * @returns {{mode: string|null, plan: Array, purgeDirs: Array}}
 */
function prepareUninstallPlan(config, options) {
  // §4.3 Step 2: Determine mode
  let mode = config.mode;
  if (options.forceLocal) mode = 'local';
  if (options.forceGlobal) mode = 'global';

  if (mode !== 'local' && mode !== 'global') {
    console.log('No xp-gate installation found');
    return 0;
  }

  // §4.3 Step 3: Build uninstall plan
  const plan = buildPlan(mode);

  // §4.3 Step 3b: Add purge items if --purge
  const purgeDirs = [];
  if (options.purge) {
    const configDir = CONFIG_DIR;
    const xpGateDir = path.join(HOME_DIR, '.xp-gate');
    purgeDirs.push({ label: '~/.xp-gate/', path: xpGateDir });
    purgeDirs.push({ label: '~/.config/xp-gate/', path: configDir });
    if (mode === 'local') {
      const gitDir = getGitDir();
      if (gitDir) {
        const projectXpGate = path.join(path.dirname(gitDir), '.xp-gate');
        purgeDirs.push({ label: '.xp-gate/ (project)', path: projectXpGate });
      }
    }
  }

  return { mode, plan, purgeDirs };
}

/**
 * Whether there is nothing to uninstall.
 *
 * Two conditions, one message: no config at all, and a config that already records
 * the uninstalled state. Both are the AC-09 idempotency case -- running `uninstall`
 * twice is not an error, and the second run has nothing to report beyond that.
 *
 * @param {object|null} config
 * @returns {boolean}
 */
function isAlreadyGone(config) {
  if (!config || config.mode === 'uninstalled') {
    console.log('No xp-gate installation found');
    return true;
  }
  return false;
}

/**
 * Record that the plan was empty.
 *
 * The config is still moved to `uninstalled`: the installation may consist only of
 * entries the guard refused to touch, and leaving the mode `active` would make the
 * next run repeat the same no-op. Saying "nothing to uninstall" is a result, not a
 * failure.
 *
 * @param {object} config
 * @returns {number} exit code
 */
function recordNothingToDo(config) {
  console.log('Nothing to uninstall');
  saveConfig({ ...config, mode: 'uninstalled', uninstalled: new Date().toISOString() });
  return 0;
}

/**
 * Say that a dry run changed nothing.
 *
 * @returns {number} exit code
 */
function reportDryRun() {
  console.log('\nDry-run mode — no files were modified');
  return 0;
}

async function uninstall(args) {
  const options = {
    dryRun: args.includes('--dry-run'),
    force: args.includes('--force'),
    forceLocal: args.includes('--local'),
    forceGlobal: args.includes('--global'),
    purge: args.includes('--purge'),
  };

  // §4.3 Step 1: Read config
  const config = getConfig();

  // §4.3 Step 1: nothing installed, or already uninstalled → clean exit (AC-09)
  if (isAlreadyGone(config)) return 0;

  const prepared = prepareUninstallPlan(config, options);
  if (prepared.mode === null) return 0;
  const { mode, plan, purgeDirs } = prepared;

  if (plan.length === 0 && purgeDirs.length === 0) return recordNothingToDo(config);

  const retained = printUninstallPlan(mode, plan, purgeDirs, options);
  if (options.dryRun) return reportDryRun();

  // §4.3 Step 6: Confirm -- skipped with --force / non-interactive; a TTY would prompt.

  const { hadErrors, backupMeta } = executeUninstallPlan(plan, config, purgeDirs, options);

  // Print summary
  console.log('\nUninstall complete');
  console.log('Note: Qoder Delphi expert agents (.qoder/agents/delphi-*.md) are user-owned files');
  console.log('      that init never overwrites, so they were left in place — delete them by hand');
  console.log('      (then restart the Qoder session) if you want them gone.');
  // #724: restate the retained data. The preview said it once, but the last thing
  // a user reads before closing the terminal is the summary -- and an uninstall
  // that leaves files behind owes them an explicit accounting of what it kept.
  for (const item of retained) {
    console.log(`Kept: ${item.label}`);
  }
  if (backupMeta && backupMeta.entries.length > 0) {
    console.log(`Rollback snapshot: ${backupMeta.sessionBackup}`);
  }
  if (hadErrors) {
    console.log('Some items could not be removed. Run doctor for diagnostics.');
    return 1;  // #771: do not claim success while leaving failures unnamed and unreported
  }

  return 0;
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

/**
 * Decide how a hooks directory may be removed (#664).
 *
 * `uninstall` did `rmSync(GLOBAL_HOOKS_DIR, {recursive: true})`. The global
 * `core.hooksPath` is a SHARED directory: `git lfs install` writes its own hooks
 * there, and a recursive delete took them with it. The user then had a broken
 * git-lfs setup and no idea which command caused it — deleting another tool's
 * working files is a worse outcome than leaving residue the user can see.
 *
 * Returns:
 *   { action: 'remove-all', foreign: [] }        — only xp-gate content, safe
 *   { action: 'remove-owned-only', foreign }     — foreign files present, keep them
 *   { action: 'absent', foreign: [] }            — nothing to do
 */
function planHooksDirRemoval(hooksDir) {
  if (!fs.existsSync(hooksDir)) return { action: 'absent', foreign: [] };

  const foreign = [];
  const owned = [];
  let entries;
  try {
    entries = fs.readdirSync(hooksDir, { withFileTypes: true });
  } catch {
    // Unreadable is not "empty": report it as foreign so nothing is deleted blind.
    return { action: 'remove-owned-only', foreign: [{ name: hooksDir, source: null }] };
  }

  for (const entry of entries) {
    const name = entry.name;
    // xp-gate's own hook entry points and support files.
    if (OWNED_HOOK_NAMES.includes(name) || name.endsWith('.sh') || name === 'lib') {
      owned.push(name);
    } else {
      foreign.push({ name, source: foreignHookSource(path.join(hooksDir, name)) });
    }
  }

  return foreign.length > 0
    ? { action: 'remove-owned-only', foreign, owned }
    : { action: 'remove-all', foreign: [], owned };
}

/**
 * Hook entry points xp-gate installs.
 *
 * This must stay in sync with the list of hooks actually installed, which is
 * what `copyHooks()` puts on disk. `post-commit` was missing here once (#714),
 * so the uninstaller classified its own hook as a third party's and kept it —
 * the file contains nine `xp-gate` references and is installed unconditionally
 * by setup-global. The set is now read from the deploy manifest (REQ-DEPLOY-001,
 * AC-DEPLOY-05) rather than retyped, so installer and uninstaller cannot drift
 * apart again — and hook-module-resolution.sh is claimed too, which the old
 * retyped list missed.
 */
const OWNED_HOOK_NAMES = HOOK_FILES;

/** 'git-lfs' when the file proves it, else null. Content-based: see doctor.js. */
function foreignHookSource(filePath) {
  try {
    return /\bgit\s+lfs\b/.test(fs.readFileSync(filePath, 'utf8')) ? 'git-lfs' : null;
  } catch {
    return null;
  }
}

module.exports = { uninstall, isXpGateFile, SIGNATURES, buildPlan, planSkillRemovals, planHooksDirRemoval };
