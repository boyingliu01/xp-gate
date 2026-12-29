/**
 * @test REQ-265 update-hooks command
 * @intent Sync latest hook versions from xp-gate package to project or global directory
 * @covers AC-265-01, AC-265-02, AC-265-03, AC-265-04
 */
const fs = require('node:fs');
const path = require('node:path');
const { GLOBAL_HOOKS_DIR, GLOBAL_ADAPTERS_DIR, GLOBAL_MODULES_DIR, CONFIG_DIR } = require('./shared-paths.js');
const { contextualError } = require('./io-error');
const { assertSupportedPlatform, preflight, assertSafeDirectory, ensureDirectory, assertSafeDestination, assertSafeSource, installFileAtomically, backupFileAtomically } = require('./adapter-destination.js');

/**
 * Get the xp-gate package root directory (src/npm-package/).
 * @returns {string}
 */

function getPackageRoot() {
  return path.resolve(__dirname, '..');
}

/**
 * Get the project's git hooks directory.
 * @throws {Error} If not in a git repository
 * @returns {string}
 */
function getProjectHooksDir() {
  const gitDir = path.join(process.cwd(), '.git');
  if (!fs.existsSync(gitDir)) {
    throw new Error('Not a Git repository: .git directory not found');
  }
  return path.join(gitDir, 'hooks');
}

/**
 * Detect locally modified hook files by comparing source and destination contents.
 * @param {string} srcDir - Package root directory
 * @param {string} hooksDestDir - Destination hooks directory
 * @param {string} adaptersDestDir - Destination adapters directory
 * @returns {string[]} List of locally modified file names
 */
function detectLocalModifications(srcDir, hooksDestDir, adaptersDestDir, opts = {}) {
  const modified = [];
  // When the host cannot install adapters (no dir_fd), an adapter difference is
  // not a reason to abort the hook update: the adapter step is skipped anyway.
  const includeAdapters = opts.adapters !== false;

  // The hook list is the manifest's — a hook that gets installed is also one whose
  // local modifications get detected (REQ-DEPLOY-001).
  require('./deploy-manifest.js').HOOK_FILES.forEach(hook => {
    pushIfModified(path.join(srcDir, 'hooks', hook), path.join(hooksDestDir, hook), hook, modified);
  });
  if (includeAdapters) {
    pushIfModified(path.join(srcDir, 'adapter-common.sh'), path.join(adaptersDestDir, 'adapter-common.sh'), 'adapter-common.sh', modified);
  }

  const srcAdaptersDir = path.join(srcDir, 'adapters');
  if (includeAdapters && fs.existsSync(srcAdaptersDir)) {
    let adapterFiles;
    try { adapterFiles = fs.readdirSync(srcAdaptersDir); }
    catch (err) { throw contextualError(`cannot list ${srcAdaptersDir}`, err); }
    for (const f of adapterFiles) {
      if (f.endsWith('.sh') || f.endsWith('.php')) pushIfModified(path.join(srcAdaptersDir, f), path.join(adaptersDestDir, 'adapters', f), `adapters/${f}`, modified);
    }
  }

  if (fs.existsSync(srcDir)) {
    for (const f of fs.readdirSync(srcDir)) {
      if (f.startsWith('gate-') && f.endsWith('.sh')) pushIfModified(path.join(srcDir, f), path.join(adaptersDestDir, f), f, modified);
    }
  }

  // Gate MS resolves sprint-gate.sh in the hooks directory.
  pushIfModified(path.join(srcDir, 'sprint-gate.sh'), path.join(hooksDestDir, 'sprint-gate.sh'), 'sprint-gate.sh', modified);

  return modified;
}

/** Push `label` into `modified` when both files exist and their contents differ. */
function pushIfModified(srcPath, destPath, label, modified) {
  if (!fs.existsSync(destPath) || !fs.existsSync(srcPath)) return;
  let srcContent;
  let destContent;
  try {
    srcContent = fs.readFileSync(srcPath, 'utf8');
    destContent = fs.readFileSync(destPath, 'utf8');
  } catch (err) { throw contextualError(`cannot compare ${label}`, err); }
  if (srcContent !== destContent) modified.push(label);
}

/**
 * Atomically copy a file: write to .tmp then rename. Create .bak backup if enabled.
 * @param {string} src - Source file path
 * @param {string} dest - Destination file path
 * @param {boolean} dryRun - If true, only log what would happen
 * @param {boolean} noBackup - If true, skip backup creation
 * @param {string} label - Human-readable label for logging
 * @returns {boolean} Whether the file was copied
 */
function atomicCopyFile(src, dest, dryRun, noBackup, label) {
  if (!fs.existsSync(src)) {
    console.warn(`  ⚠ ${label} not found, skipping`);
    return false;
  }

  if (dryRun) {
    console.log(`  would update: ${label}`);
    return true;
  }

  try {
    // Ensure destination directory exists
    const destDir = path.dirname(dest);
    fs.mkdirSync(destDir, { recursive: true });

    // Create backup if enabled
    if (!noBackup && fs.existsSync(dest)) {
      fs.copyFileSync(dest, `${dest}.bak`);
    }

    // Atomic write: temp file + rename
    const tmpDest = `${dest}.tmp`;
    fs.copyFileSync(src, tmpDest);
    fs.renameSync(tmpDest, dest);
    fs.chmodSync(dest, 0o755);
  } catch (err) { throw contextualError(`cannot update ${label}`, err); }
  console.log(`  ✓ ${label}`);
  return true;
}

/**
 * Copy hook files (pre-commit, pre-push, post-merge) from package to destination.
 * @param {string} srcDir - Package root directory
 * @param {string} destDir - Destination hooks directory
 * @param {boolean} dryRun
 * @param {boolean} noBackup
 */
function copyHooks(srcDir, destDir, dryRun, noBackup) {
  const hooksSrcDir = path.join(srcDir, 'hooks');
  // REQ-DEPLOY-001 (AC-DEPLOY-09): this listed only three hooks, so
  // `update-hooks --scope hooks` produced a directory with no
  // hook-module-resolution.sh — and pre-commit loads that file before any tier
  // decision and fails closed, making every commit FATAL. post-commit was
  // missing too (its audit-attribution flush never ran). Both now come from the
  // manifest, so the installer and the updater cannot disagree again.
  require('./deploy-manifest.js').HOOK_FILES.forEach(hook => {
    const src = path.join(hooksSrcDir, hook);
    const dest = path.join(destDir, hook);
    atomicCopyFile(src, dest, dryRun, noBackup, hook);
  });
  // Non-hook modules (lib/*, adapter-common.sh, deploy-manifest.sh, install.sh)
  // come from MODULE_FILES rather than a directory enumeration.
  //
  // REQ-DEPLOY-002: enumerating `hooks/lib/` meant the updater installed whatever
  // happened to be in that directory — including files no manifest declared — and
  // left adapter-common.sh / deploy-manifest.sh / install.sh uninstalled entirely.
  // Enumerating the manifest instead makes the install plan readable.
  const { MODULE_FILES } = require('./deploy-manifest.js');
  MODULE_FILES.forEach(rel => {
    atomicCopyFile(
      path.join(hooksSrcDir, rel),
      path.join(destDir, rel),
      dryRun,
      noBackup,
      rel
    );
  });
}

/**
 * Copy adapter files (adapter-common.sh + adapters/*.sh) from package to destination.
 * @param {string} srcDir - Package root directory
 * @param {string} destDir - Destination directory (githooks/ for local, adapters/ for global)
 * @param {boolean} dryRun
 * @param {boolean} noBackup
 */
/**
 * Whether `dest`'s parent directory already exists.
 *
 * A dry run creates nothing, so the test is about the PARENT: when it exists a
 * dangling symlink at `dest` is observable and must be refused, exactly like a
 * real run; when it does not, there is no entry to judge yet.
 *
 * @param {string} dest destination path being checked
 * @returns {boolean} true when the parent directory exists
 */
function parentExists(dest) {
  try {
    return fs.statSync(path.dirname(dest)).isDirectory();
  } catch {
    return false;
  }
}

function copyAdapterFile(src, dest, dryRun, noBackup, label) {
  // lstat, not existsSync: existsSync follows the link, so a DANGLING symlink
  // source reads as absent and prints "not found, skipping" while the canonical
  // installer refuses exactly that entry (review AR-02).
  let srcExists = true;
  try { fs.lstatSync(src); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    srcExists = false;
  }
  if (!srcExists) {
    console.warn(`  ⚠ ${label} not found, skipping`);
    return false;
  }
  if (dryRun) {
    // A dry run must still report the same destination refusal a real run
    // would hit -- otherwise --dry-run says "would update" for a path the
    // installer then refuses (review TC-02). Test with lstat, not existsSync:
    // a DANGLING symlink is exactly what the real run refuses, and existsSync
    // reports false for it.
    try {
      // Check the SOURCE as well: existsSync follows a symlinked source, so a
      // dry run would otherwise promise an update the real run refuses
      // (review TC-02).
      assertSafeSource(src, label);
      if (parentExists(dest)) assertSafeDestination(dest, label);
      // The real run only backs up when dest exists (existsSync semantics);
      // mirror that condition so dry-run refuses the same .bak targets (TC-02).
      if (!noBackup && fs.existsSync(dest)) assertSafeDestination(`${dest}.bak`, `${label}.bak`);
    } catch (err) { throw contextualError(`cannot update ${label}`, err); }
    console.log(`  would update: ${label}`);
    return true;
  }
  try {
    // Validate the SOURCE before mutating anything: a refused source must not
    // leave a fresh ${dest}.bak behind (review TC-01/AR-01).
    assertSafeSource(src, label);
    assertSafeDestination(dest, label);
    if (!noBackup && fs.existsSync(dest)) {
      backupFileAtomically(dest, `${dest}.bak`, `${label}.bak`);
    }
    installFileAtomically(src, dest, label);
  } catch (err) { throw contextualError(`cannot update ${label}`, err); }
  console.log(`  ✓ ${label}`);
  return true;
}

function copyAdapters(srcDir, destDir, dryRun, noBackup) {
  if (dryRun) {
    assertSafeDirectory(destDir, 'adapter destination directory');
    assertSafeDirectory(path.join(destDir, 'adapters'), 'adapters directory');
  } else {
    ensureDirectory(destDir, 'adapter destination directory');
    ensureDirectory(path.join(destDir, 'adapters'), 'adapters directory');
  }
  // Copy adapter-common.sh from package root
  const adapterCommonSrc = path.join(srcDir, 'adapter-common.sh');
  const adapterCommonDest = path.join(destDir, 'adapter-common.sh');
  copyAdapterFile(adapterCommonSrc, adapterCommonDest, dryRun, noBackup, 'adapter-common.sh');

  // Copy adapters/*.sh and adapters/*.php
  const srcAdaptersDir = path.join(srcDir, 'adapters');
  if (fs.existsSync(srcAdaptersDir)) {
    let adapterFiles;
    try { adapterFiles = fs.readdirSync(srcAdaptersDir); }
    catch (err) { throw contextualError(`cannot list ${srcAdaptersDir}`, err); }
    adapterFiles.forEach(f => {
      if (f.endsWith('.sh') || f.endsWith('.php')) {
        const src = path.join(srcAdaptersDir, f);
        const dest = path.join(destDir, 'adapters', f);
        copyAdapterFile(src, dest, dryRun, noBackup, `adapters/${f}`);
      }
    });
  }
}

/**
 * Copy gate-*.sh scripts from package root to destination.
 * @param {string} srcDir - Package root directory
 * @param {string} destDir - Destination directory
 * @param {boolean} dryRun
 * @param {boolean} noBackup
 */
function copyGateScripts(srcDir, destDir, dryRun, noBackup) {
  if (!fs.existsSync(srcDir)) return;
  let gateFiles;
  try { gateFiles = fs.readdirSync(srcDir); }
  catch (err) { throw contextualError(`cannot list gate scripts ${srcDir}`, err); }
  gateFiles.forEach(f => {
    if (f.startsWith('gate-') && f.endsWith('.sh')) {
      const src = path.join(srcDir, f);
      const dest = path.join(destDir, f);
      atomicCopyFile(src, dest, dryRun, noBackup, f);
    }
  });
}

/**
 * Copy sprint-gate.sh from package root to the hooks directory.
 * The pre-push Gate MS resolves it at $(dirname "$0")/sprint-gate.sh, i.e.
 * alongside pre-commit/pre-push — NOT the adapters directory.
 * @param {string} srcDir - Package root directory
 * @param {string} hooksDestDir - Destination hooks directory
 * @param {boolean} dryRun
 * @param {boolean} noBackup
 */
function copySprintGate(srcDir, hooksDestDir, dryRun, noBackup) {
  const src = path.join(srcDir, 'sprint-gate.sh');
  if (!fs.existsSync(src)) return;
  atomicCopyFile(src, path.join(hooksDestDir, 'sprint-gate.sh'), dryRun, noBackup, 'sprint-gate.sh');
}

/**
 * Copy quality gate modules (principles, mutation, mock-policy, build-integrity)
 * into the modules directory. These ship in the npm package but were never
 * installed by an already-initialized global setup, so update-hooks must
 * re-deploy them to repair Gate 9/10 (build-integrity) on existing installs.
 * @param {string} srcDir - Package root directory
 * @param {string} modulesDestDir - Destination modules directory
 * @param {boolean} dryRun
 * @param {boolean} noBackup
 */
const MODULES = ['principles', 'mutation', 'mock-policy', 'build-integrity'];
function copyModules(srcDir, modulesDestDir, dryRun, noBackup) {
  MODULES.forEach(module => {
    const srcDirPath = path.join(srcDir, module);
    if (!fs.existsSync(srcDirPath)) return;
    const destDirPath = path.join(modulesDestDir, module);
    let entries;
    try {
      fs.mkdirSync(destDirPath, { recursive: true });
      entries = fs.readdirSync(srcDirPath);
    } catch (err) { throw contextualError(`cannot prepare module ${module}`, err); }
    entries.forEach(entry => {
      const srcEntry = path.join(srcDirPath, entry);
      const destEntry = path.join(destDirPath, entry);
      let stats;
      try { stats = fs.statSync(srcEntry); }
      catch (err) { throw contextualError(`cannot stat ${srcEntry}`, err); }
      if (stats.isDirectory()) {
        copyRecursiveDir(srcEntry, destEntry, dryRun, noBackup, module);
      } else if (!dryRun) {
        atomicCopyFile(srcEntry, destEntry, dryRun, noBackup, `${module}/${entry}`);
      }
    });
    if (!dryRun) console.log(`  ${module}/ -> ${modulesDestDir}/${module}/`);
  });
}

function copyRecursiveDir(src, dest, dryRun, noBackup, label) {
  let entries;
  try {
    fs.mkdirSync(dest, { recursive: true });
    entries = fs.readdirSync(src);
  } catch (err) { throw contextualError(`cannot copy directory ${src} -> ${dest}`, err); }
  entries.forEach(entry => {
    const srcEntry = path.join(src, entry);
    const destEntry = path.join(dest, entry);
    let stats;
    try { stats = fs.statSync(srcEntry); }
    catch (err) { throw contextualError(`cannot stat ${srcEntry}`, err); }
    if (stats.isDirectory()) {
      copyRecursiveDir(srcEntry, destEntry, dryRun, noBackup, label);
    } else {
      atomicCopyFile(srcEntry, destEntry, dryRun, noBackup, `${label}/${entry}`);
    }
  });
}

function resolveSrcDir() {
  return module.exports?.getPackageRoot
    ? module.exports.getPackageRoot()
    : getPackageRoot();
}

function resolveDirs(global) {
  if (global) return { hooksDestDir: GLOBAL_HOOKS_DIR, adaptersDestDir: GLOBAL_ADAPTERS_DIR, modulesDestDir: GLOBAL_MODULES_DIR };
  return { hooksDestDir: getProjectHooksDir(), adaptersDestDir: path.join(process.cwd(), 'githooks'), modulesDestDir: path.join(process.cwd(), '.xp-gate', 'modules') };
}

function ensureDirsExist(adaptersDestDir, hooksDestDir, modulesDestDir) {
  try {
    fs.mkdirSync(hooksDestDir, { recursive: true });
    fs.mkdirSync(adaptersDestDir, { recursive: true });
    fs.mkdirSync(path.join(adaptersDestDir, 'adapters'), { recursive: true });
    if (modulesDestDir) fs.mkdirSync(modulesDestDir, { recursive: true });
  } catch (err) { throw contextualError('cannot create destination directories', err); }
}

function printUpdateHeader(opts) {
  const { global, srcDir, hooksDestDir, adaptersDestDir, modulesDestDir, scope, dryRun } = opts;
  console.log(`XP-Gate Update Hooks`);
  console.log(`====================`);
  console.log(`Mode: ${global ? 'Global' : 'Local'}`);
  console.log(`Source: ${srcDir}`);
  console.log(`Hooks destination: ${hooksDestDir}`);
  console.log(`Adapters destination: ${adaptersDestDir}`);
  if (modulesDestDir) console.log(`Modules destination: ${modulesDestDir}`);
  console.log(`Scope: ${scope}`);
  if (dryRun) console.log(`Dry run: yes (no files will be modified)`);
  console.log('');
}

function checkLocalModifications(srcDir, hooksDestDir, adaptersDestDir, force, dryRun, includeAdapters = true) {
  if (force || dryRun) return 0;
  const localMods = includeAdapters
    ? detectLocalModifications(srcDir, hooksDestDir, adaptersDestDir)
    : detectLocalModifications(srcDir, hooksDestDir, adaptersDestDir, { adapters: false });
  if (localMods.length === 0) return 0;
  console.warn(`[WARN] Detected ${localMods.length} locally modified file(s):`);
  localMods.forEach(f => {
    console.warn(`  - ${f}`);
  });
  console.warn('Use --force to overwrite, or manually backup first.');
  return 1;
}

function copyByScope(opts) {
  const { scope, srcDir, hooksDestDir, adaptersDestDir, modulesDestDir, dryRun, noBackup } = opts;
  if (scope === 'all' || scope === 'hooks') {
    printInfo('hooks');
    copyHooks(srcDir, hooksDestDir, dryRun, noBackup);
  }
  if (scope === 'all' || scope === 'adapters') {
    // Only the adapter copy needs the dir_fd installer; every other step is a
    // plain Node copy that works on Windows/macOS too.
    if (supportsDirFd()) {
      printInfo('adapters');
      copyAdapters(srcDir, adaptersDestDir, dryRun, noBackup);
    } else {
      console.log('  ! adapters skipped (safe dir_fd installer unavailable)');
    }
  }
  if (scope === 'all') {
    printInfo('gate scripts');
    copyGateScripts(srcDir, adaptersDestDir, dryRun, noBackup);
    if (modulesDestDir) {
      printInfo('modules');
      copyModules(srcDir, modulesDestDir, dryRun, noBackup);
    }
  }
  if (scope === 'all' || scope === 'hooks') {
    copySprintGate(srcDir, hooksDestDir, dryRun, noBackup);
  }
}

function warnMissingModuleDeps(global, dryRun) {
  if (!global || dryRun) return;
  // Copied gate modules (e.g. mock-policy) import js-yaml/zod installed into
  // <CONFIG_DIR>/node_modules by setup-global. If absent (e.g. an install made
  // before that step existed), Gate ML would crash at push — guide the user to
  // re-run setup-global rather than silently failing.
  const depsDir = path.join(CONFIG_DIR, 'node_modules', 'js-yaml');
  if (!fs.existsSync(depsDir)) {
    console.warn('\n[warn] Global quality-gate module runtime deps not found.');
    console.warn(`  Expected: ${path.join(CONFIG_DIR, 'node_modules')}`);
    console.warn('  Run `xp-gate setup-global` once to install them (Gate ML needs js-yaml/zod).');
  }
}

function printInfo(label) { console.log(`Updating ${label}...`); }

/**
 * Main entry point: sync latest hook versions from xp-gate package to project or global directory.
 */
function updateHooks(options = {}) {
  const { global = false, force = false, dryRun = false, noBackup = false, scope = 'all' } = options;
  const srcDir = resolveSrcDir();
  const { hooksDestDir, adaptersDestDir, modulesDestDir } = resolveDirs(global);

  ensureDirsExist(adaptersDestDir, hooksDestDir, modulesDestDir);
  printUpdateHeader({ global, srcDir, hooksDestDir, adaptersDestDir, modulesDestDir, scope, dryRun });

  const modCheck = checkLocalModifications(srcDir, hooksDestDir, adaptersDestDir, force, dryRun, supportsDirFd());
  if (modCheck !== 0) return modCheck;

  // The adapter copy needs the dir_fd installer; the hook/module copy is a
  // plain Node copy. Windows/macOS keep working: only the adapter step skips
  // (the same contract the shell installers follow, code-walkthrough TC-01).
  copyByScope({ scope, srcDir, hooksDestDir, adaptersDestDir, modulesDestDir, dryRun, noBackup });
  require('./obsolete-install.js').pruneObsoleteDeployedFiles({
    hooksDir: hooksDestDir,
    adaptersDir: adaptersDestDir,
    dryRun,
    log: (m) => console.log(m),
  });
  warnMissingModuleDeps(global, dryRun);

  if (!dryRun) console.log('\nUpdate complete!');
  return 0;
}

/**
 * Whether this host can run the dir_fd adapter installer.
 *
 * @returns {boolean} true when /proc/self/fd + python3 support exist
 */
function supportsDirFd() {
  // Distinguish "this OS has no dir_fd" (skip adapters, keep going) from a
  // dir_fd-capable Linux that is BROKEN (no python3): the latter must fail
  // loudly rather than leave adapters stale (review TC-02/SEC-03).
  const pf = preflight();
  if (pf.supported) return true;
  if (pf.reason === 'python3_missing' || pf.reason === 'python3_error') {
    throw new Error('python3 is required for the adapter installer but was not found');
  }
  return false;
}

module.exports = {
  updateHooks,
  detectLocalModifications,
  copyHooks,
  copyAdapters,
  copyGateScripts,
  copySprintGate,
  copyModules,
  warnMissingModuleDeps,
  preflight,
  atomicCopyFile,
  getPackageRoot,
  getProjectHooksDir,
};
