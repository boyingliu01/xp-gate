/**
 * Pure utility functions shared by CLI modules.
 * No module-level state — safe for tests that mock fs/path/os.
 */
const fs = require('fs');
const path = require('path');
const { contextualError } = require('./io-error');
const { assertSafeDirectory, installFileAtomically, preflight } = require('./adapter-destination.js');

/**
 * Recursively copy a directory.
 * Pure function: only uses fs/path params, no global config.
 *
 * A file that disappears between `readdirSync` and `copyFileSync` is skipped
 * rather than crashing the whole copy. That is not defensive padding: the
 * mirrored trees this walks (`hooks/`, `adapters/`) are rewritten in place by
 * `scripts/sync-package-content.js`, which unlinks and recreates each entry. A
 * concurrent `xp-gate init` (or a test suite that runs init while another test
 * invokes the sync) enumerates the directory, then finds the entry gone --
 * `ENOENT` on a file that will exist again microseconds later. Aborting the
 * install there would report a broken package for a transient race.
 *
 * Copies the CONTENT instead of `copyFileSync` so the read and the write both
 * see a consistent snapshot, and only ENOENT is tolerated -- permission and
 * disk errors still surface, because those are real failures.
 */
function copyDirRecursive(src, dest) {
  let entries;
  try {
    fs.mkdirSync(dest, { recursive: true });
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch (err) { throw contextualError(`cannot copy directory ${src} -> ${dest}`, err); }
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      copyFileContents(srcPath, destPath);
    }
  }
}

/** Copy one file, treating "vanished mid-copy" as a skip. @returns {boolean} whether it was copied */
function copyFileContents(srcPath, destPath) {
  let data;
  try {
    data = fs.readFileSync(srcPath);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  fs.writeFileSync(destPath, data);
  return true;
}

function readXpGateConfig() {
  const cfgPath = path.join(require('os').homedir(), '.xp-gate', 'config.json');
  try {
    if (!fs.existsSync(cfgPath)) return null;
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return null;
  }
}

function copyHooks(srcDir, destDir) {
  // post-commit carries the audit-attribution flush and --no-verify detection.
  // It was absent here, so neither ever ran for installed users (the source
  // existed but no installer copied it).
  //
  // hook-module-resolution.sh (#655/#631) is loaded by pre-commit BEFORE any tier
  // decision and fails closed — omitting it made every commit FATAL on a fresh
  // install. It is generated, but it must still ship beside the hooks.
  // REQ-DEPLOY-001: the list comes from the single deploy-manifest module. A
  // hand-kept copy here was one of four divergent ones (#789 root cause ②), and
  // it is exactly how post-commit silently stopped being installed before.
  const hookFiles = require('./deploy-manifest.js').HOOK_FILES;
  hookFiles.forEach(hook => {
    const src = path.join(srcDir, 'hooks', hook);
    const dest = path.join(destDir, hook);
    if (fs.existsSync(src)) {
      try {
        fs.copyFileSync(src, dest);
        fs.chmodSync(dest, 0o755);
      } catch (err) { throw contextualError(`cannot copy hook ${hook}`, err); }
    }
  });

  // Copy the non-hook modules (lib/*.sh, lib/*.cjs, lib/*.py, lib/*.ps1,
  // adapter-common.sh, deploy-manifest.sh, install.sh) from the manifest.
  //
  // REQ-DEPLOY-002: this used to be `copyDirRecursive(path.join(srcDir,'hooks','lib'))`
  // — a hardcoded directory copy that bypassed the manifest entirely. Two problems,
  // and the second is worse than the first:
  //   1. adapter-common.sh, deploy-manifest.sh and install.sh were never installed,
  //      because they are not under lib/ and HOOK_FILES did not list them.
  //   2. Copying an entire directory means the manifest cannot describe what gets
  //      installed. A file added under hooks/lib/ appeared on users' disks with no
  //      manifest entry, so "is the manifest complete" was unanswerable by reading
  //      the manifest — the exact question REQ-DEPLOY-002 exists to make answerable.
  // Copying the declared list makes the manifest the actual install plan.
  const { MODULE_FILES } = require('./deploy-manifest.js');
  MODULE_FILES.forEach(rel => {
    const src = path.join(srcDir, 'hooks', rel);
    if (!fs.existsSync(src)) return;
    const dest = path.join(destDir, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      // Only executables need the bit; a .ps1/.cjs/.py helper does not, but
      // setting it is harmless and keeps shell modules runnable as before.
      fs.chmodSync(dest, 0o755);
    } catch (err) { throw contextualError(`cannot copy module ${rel}`, err); }
  });
  require('./obsolete-install.js').pruneObsoleteDeployedFiles({ hooksDir: destDir });
}


function copyAdapters(srcDir, destDir) {
  // The adapter copy goes through the dir_fd installer, which needs Linux
  // /proc/self/fd. On Windows/macOS that step is skipped (with a warning) and
  // the cross-platform helpers below still run (code-walkthrough TC-01).
  const dirFd = preflight();
  if (dirFd.reason === 'python3_missing' || dirFd.reason === 'python3_error') {
    throw new Error('python3 is required for the adapter installer but was not found');
  }
  if (dirFd.supported) assertSafeDirectory(destDir, 'destination directory');
  const adaptersDir = path.join(srcDir, 'adapters');
  const { ADAPTER_COMMON } = require('./deploy-manifest.js');
  const adapterCommon = path.join(srcDir, ADAPTER_COMMON);
  if (dirFd.supported && fs.existsSync(adapterCommon)) {
    installFileAtomically(adapterCommon, path.join(destDir, ADAPTER_COMMON), ADAPTER_COMMON);
  }
  // Shared shell helpers the fragments `source` at runtime (ccn-ratchet.sh and
  // friends). Without this, gate-3.sh resolves $GATE_DIR/lib/ccn-ratchet.sh to a
  // path that no installer ever created, and `.` failing there silently disabled
  // the complexity ratchet: a CCN regression was graded PASS.
  const libSrc = path.join(srcDir, 'hooks', 'lib');
  if (fs.existsSync(libSrc)) {
    copyDirRecursive(libSrc, path.join(destDir, 'lib'));
  }
  if (dirFd.supported && fs.existsSync(adaptersDir)) {
    let adapterFiles;
    try { adapterFiles = fs.readdirSync(adaptersDir); }
    catch (err) { throw contextualError(`cannot list ${adaptersDir}`, err); }
    adapterFiles.forEach(f => {
      if (f.endsWith('.sh') || f.endsWith('.php')) {
        try { installFileAtomically(path.join(adaptersDir, f), path.join(destDir, f), `adapters/${f}`); }
        catch (err) { throw contextualError(`cannot copy adapter ${f}`, err); }
      }
    });
  } else if (!dirFd.supported) {
    console.warn('  ! adapter copy skipped (safe dir_fd installer unavailable)');
  }
  const githooksDir = path.resolve(srcDir, '..', '..', 'githooks');
  if (fs.existsSync(githooksDir)) {
    let gateFiles;
    try { gateFiles = fs.readdirSync(githooksDir); }
    catch (err) { throw contextualError(`cannot list ${githooksDir}`, err); }
    gateFiles.forEach(f => {
      if ((f.startsWith('gate-') || f === 'sprint-gate.sh') && f.endsWith('.sh')) {
        fs.copyFileSync(path.join(githooksDir, f), path.join(destDir, f));
      }
    });
  }
  // Gate scripts ship at the package root — sync-package-content.js copies them
  // from githooks/ during prepack. Installed environments have no repo-level
  // githooks/, so the package root is the only reliable source.
  if (fs.existsSync(srcDir)) {
    fs.readdirSync(srcDir).forEach(f => {
      if ((f.startsWith('gate-') || f === 'sprint-gate.sh') && f.endsWith('.sh')) {
        fs.copyFileSync(path.join(srcDir, f), path.join(destDir, f));
      }
    });
  }
  require('./obsolete-install.js').pruneObsoleteDeployedFiles({ adaptersDir: destDir });
}

/**
 * The flags each skill command consumes. A flag outside that command's list used
 * to be dropped silently, so `xp-gate install-skill <name> --offline` — the form
 * the CLI documented until the bundle-only installer (#416) removed it — exited 0
 * having done nothing with the flag. Same defect class as the one #488 fixed for
 * `doctor --sync-hooks`: an ignored option must be answered loudly. A flag that
 * parses but is never destructured by the handler is ignored too, so the table is
 * keyed per command (Round 2 architecture MI-04).
 */
const SKILL_FLAGS_BY_COMMAND = {
  'install-skill': ['--verbose', '--force'],
  'update-skill': ['--verbose', '--all', '--check'],
  'uninstall-skill': ['--force'],
};

/**
 * @param {string[]} args - arguments after the skill name
 * @param {string} command - the subcommand whose flags are accepted
 * @returns {{options: Object.<string, boolean>, unknown: string[]}}
 */
function parseSkillFlags(args, command) {
  const options = { verbose: false, force: false, all: false, check: false };
  const allowed = SKILL_FLAGS_BY_COMMAND[command] || [];
  const unknown = [];
  for (const arg of args) {
    if (!allowed.includes(arg)) {
      unknown.push(arg);
      continue;
    }
    options[arg.slice(2)] = true;
  }
  return { options, unknown };
}

module.exports = { copyDirRecursive, readXpGateConfig, copyHooks, copyAdapters, SKILL_FLAGS_BY_COMMAND, parseSkillFlags };
