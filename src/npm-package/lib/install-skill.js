const fs = require('fs');
const path = require('path');
const { checkDeps, detectInstalledPlatforms, getSkillsDirs } = require('./detect-deps.js');
const { rollback } = require('./rollback.js');
const { CONFIG_DIR, detectPlatform } = require('./shared-paths.js');
const { copyDirRecursive } = require('./shared-utils');
const { contextualError } = require('./io-error');

/**
 * The skills directory for the platform `detectPlatform()` selects.
 *
 * This used to be a second, hand-written platform→directory table
 * (`.qoder` / `.claude` / `~/.config/opencode`). It drifted from
 * `PLATFORM_PROFILES` the moment `dsh` was added there in #635: the fallback row
 * kept returning `~/.config/opencode` on a DSH-only machine, so a plain
 * `install-skill` on a machine with no agent directory yet wrote the skill where
 * the running agent never reads it. Delegate to `getSkillsDirs()` so the mapping
 * has exactly one source of truth (Delphi R1 CI-01 / MA-01 on #635).
 *
 * @returns {string} absolute path to the detected platform's skills directory
 */
function getSkillsDir() {
  return getSkillsDirs(detectPlatform())[0];
}

/**
 * Every skills directory that belongs to an installed platform.
 *
 * #725 fixed the single-platform assumption, but the enumeration still hardcoded
 * the three pre-dsh platforms (`.qoder`, `.config/opencode`, `.claude`) and so
 * missed `~/.dsh/skills` -- the DSH platform `detectPlatform()` never returns and
 * `PLATFORM_PROFILES` does carry. Derive the target set from the profiles instead
 * of a parallel list: a machine with Qoder, OpenCode and DSH all present must
 * have all three updated, and a migration period (two tools live) must not leave
 * one silently frozen.
 *
 * A machine with no agent installed yet still needs one target, so fall back to
 * the platform `detectPlatform()` selects and keep plain `install-skill` working.
 *
 * @returns {string[]} home-relative skills directories, de-duplicated
 */
function deployedSkillsDirs() {
  const installed = detectInstalledPlatforms();
  if (installed.length === 0) return [getSkillsDir()];
  const dirs = installed.map((platform) => getSkillsDirs(platform)[0]);
  return [...new Set(dirs)];
}

// The npm package ships the canonical skill content; `files` includes skills/.
const BUNDLED_SKILLS_DIR = path.join(__dirname, '..', 'skills');

/**
 * The version of the CLI that is actually running.
 *
 * This used to read `../../../VERSION` relative to __dirname. Two things were
 * wrong with that (#713): three levels up from `node_modules/@boyingliu01/
 * xp-gate/lib` is `node_modules/`, and the package does not ship VERSION at all
 * (`files` omits it). The catch therefore returned `0.0.0` on every installed
 * machine, so `xp-gate 0.0.0 bundles: ...` -- printed as help when an unknown
 * skill is requested -- read as a corrupt installation rather than as a typo.
 *
 * package.json travels with the package by definition, so it is the only source
 * that is always present and always current.
 *
 * @returns {string} the package version, or 'unknown' if it cannot be read
 */
function getCliVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

// The table used to be a second, hand-maintained list of installable skills that
// could only ever lag behind the bundle. The bundle is the contract now: a skill
// the installed package does not carry is not installable, and must be answered
// by updating the package rather than by pulling a mismatched copy off GitHub.
function bundledSkills() {
  if (!fs.existsSync(BUNDLED_SKILLS_DIR)) return [];
  let entries;
  try { entries = fs.readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true }); }
  catch (err) { throw contextualError(`cannot list bundled skills ${BUNDLED_SKILLS_DIR}`, err); }
  return entries
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(BUNDLED_SKILLS_DIR, entry.name, 'SKILL.md')))
    .map((entry) => entry.name);
}

/** Report a failed dependency check; return true when deps are OK. */
async function reportDepCheckFailure(depCheck) {
  if (depCheck.ok) return true;
  if (depCheck.missing) {
    console.error(`Error: ${depCheck.missing} is required but not installed`);
    console.error('Please install superpowers and gstack first');
    console.error('See: https://github.com/boyingliu01/superpowers');
    return false;
  }
  if (depCheck.versionMismatch) {
    console.error(`Error: ${depCheck.versionMismatch.name} version too old`);
    console.error(`Need: ${depCheck.versionMismatch.required}, Found: ${depCheck.versionMismatch.found}`);
    return false;
  }
  return true;
}

/** Install one skill into one target dir; return exit code, or null on duplicate/failure. */
async function installToTarget(name, targetDir, force, verbose, targetCount) {
  const dupError = checkDuplicateInstall(targetDir, force);
  if (dupError) { console.error(dupError); return null; }
  // Platform tag keeps concurrent per-platform backups distinct (bare Date.now() collided).
  const platformTag = path.basename(path.dirname(targetDir));
  const installId = `${name}-${Date.now()}-${platformTag}`;
  backupExisting(targetDir, installId, path.join(CONFIG_DIR, 'backup', installId));
  // #756: after the new backup exists, so the newest copy is never pruned.
  pruneSkillBackups();
  try {
    if (verbose && targetCount > 1) console.log(`Target: ${targetDir}`);
    return await performInstall(name, targetDir, verbose);
  } catch (err) {
    console.error(`Error: Install failed - ${err.message}`);
    await rollback(installId);
    return null;
  }
}

async function installSkill(name, options = {}) {
  const { verbose = false, force = false } = options;

  const platform = detectPlatform();
  if (!await reportDepCheckFailure(await checkDeps(platform))) return 1;

  // Checked before any destructive step, because backupExisting() rmSyncs the
  // target directory: a skill this package does not carry must never be
  // installed by wiping what the user already has.
  const available = bundledSkills();
  if (!available.includes(name)) {
    console.error(`Error: Unknown skill: ${name}`);
    console.error(
      `xp-gate ${getCliVersion()} bundles: ${available.join(', ')}. ` +
      'Update the package (npm install -g @boyingliu01/xp-gate@latest) if you need ' + name + '.'
    );
    return 1;
  }

  // #725: update EVERY platform that already carries this skill, not just the
  // one `detectPlatform()` picks. A machine with both Qoder and OpenCode used to
  // get one silently-frozen copy. Each target is installed independently so a
  // failure on one platform does not abort the others -- a half-updated machine
  // that reports success is exactly the bug being fixed.
  //
  // deployedSkillsDirs() already falls back to the detected platform when nothing
  // is deployed anywhere, so it never returns an empty list.
  const finalTargets = deployedSkillsDirs().map((dir) => path.join(dir, name));

  // `lastError` alone was wrong: an unreadable platform (e.g. ~/.qoder/skills is
  // a file, so readdir throws ENOTDIR) set it to 1 and nothing reset it when the
  // other platform installed fine -- the CLI then reported failure for a machine
  // that had in fact been updated. Track successes instead: the command failed
  // only when EVERY target failed.
  let succeeded = 0;
  let lastError = 0;
  for (const targetDir of finalTargets) {
    const result = await installToTarget(name, targetDir, force, verbose, finalTargets.length);
    if (result === null) lastError = 1;
    else if (result === 0) succeeded += 1;
    else lastError = result;
  }

  if (succeeded > 0) return 0;
  return lastError || 1;
}

function checkDuplicateInstall(targetDir, force) {
  if (fs.existsSync(targetDir) && !force) {
    return `Error: ${path.basename(targetDir)} is already installed\nUse --force to overwrite`;
  }
  return null;
}

function backupExisting(targetDir, installId, backupDir) {
  if (fs.existsSync(targetDir)) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      copyDirRecursive(targetDir, backupDir);
      // CRITICAL: remove original BEFORE fresh install so old reference/ files don't leak
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch (err) { throw contextualError(`cannot back up ${targetDir}`, err); }
  }
}

async function performInstall(name, targetDir, verbose) {
  console.log(`Installing ${name}...`);

  // The package ships skills/<name>/ with its references/, templates/ and
  // scripts/, and that copy is what doctor compares against. A single SKILL.md
  // downloaded from `main` used to be the whole install, so 8 of 13 skills
  // landed without the files their own SKILL.md tells the agent to read,
  // update-skill wiped complete directories down to that one file, and the
  // installed content drifted from the CLI version (#416).
  copyDirRecursive(path.join(BUNDLED_SKILLS_DIR, name), targetDir);

  ensureConfigDir();

  // Read actual CLI version from VERSION file
  const version = getCliVersion();

  updateConfig({
    installedSkills: {
      ...(getConfig().installedSkills || {}),
      [name]: { version, installedAt: new Date().toISOString() }
    }
  });

  if (verbose) console.log(`Installed to ${targetDir}`);
  console.log(`✓ ${name} installed`);
  return 0;
}

function ensureConfigDir() {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); }
  catch (err) { throw contextualError(`cannot create config dir ${CONFIG_DIR}`, err); }
}

function getConfig() {
  const configFile = path.join(CONFIG_DIR, 'xp-gate.json');
  if (fs.existsSync(configFile)) {
    try {
      return JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch {}
  }
  return {};
}

function updateConfig(updates) {
  const configFile = path.join(CONFIG_DIR, 'xp-gate.json');
  const config = getConfig();
  Object.assign(config, updates);
  try { fs.writeFileSync(configFile, JSON.stringify(config, null, 2)); }
  catch (err) { throw contextualError(`cannot write config ${configFile}`, err); }
}


/**
 * How many skill backups to keep.
 *
 * One per platform per install, so 8 covers two full installs of all four platforms -- still
 * enough to roll back the change you just made, which is the only thing a backup is for.
 */
const BACKUP_KEEP = 8;

/**
 * Remove the OLDEST skill backups, keeping the newest `keep` (#756).
 *
 * `~/.config/xp-gate/backup/` only grew: every `install-skill` left one full copy per
 * platform, `update-skill` reuses that path, and nothing ever pruned. Measured on the
 * author's machine while writing this: 174 directories, 11 MB, growing linearly with
 * installs.
 *
 * The newest copies are the ones that matter: a rollback restores the state before the MOST
 * RECENT install, so older copies have no use -- and a rollback the user cannot perform is
 * worse than the disk they would reclaim.
 *
 * @param {number} [keep] how many directories to leave; defaults to BACKUP_KEEP
 * @param {string} [configDir] config root; defaults to CONFIG_DIR
 * @returns {number} how many were removed
 */
function pruneSkillBackups(keep = BACKUP_KEEP, configDir = CONFIG_DIR) {
  const backupRoot = path.join(configDir, 'backup');
  let entries;
  try {
    entries = fs.readdirSync(backupRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    // No backup directory yet: every fresh install lands here, and it is not an error.
    return 0;
  }
  if (entries.length <= keep) return 0;

  // The install id is `<skill>-<Date.now()>-<platform>`, so ordering by the embedded
  // timestamp is more faithful than mtime -- a restore or a copy can rewrite mtime.
  const stamp = (name) => {
    // `\d+` rather than `\d{10,}`: the real ids carry a Date.now() value, but a shorter
    // one must still order correctly rather than collapsing to 0 and being sorted as
    // "oldest" -- which would delete the newest copies in exactly the case this protects.
    const m = /-(\d+)-/.exec(name);
    return m ? Number(m[1]) : 0;
  };
  entries.sort((a, b) => stamp(a) - stamp(b));

  let removed = 0;
  for (const name of entries.slice(0, entries.length - keep)) {
    try {
      fs.rmSync(path.join(backupRoot, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      // A backup that cannot be removed is not worth failing an install over; the next run
      // tries again.
    }
  }
  return removed;
}

module.exports = { installSkill, pruneSkillBackups };
