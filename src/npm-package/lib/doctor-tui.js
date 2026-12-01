/**
 * TUI registration and installed-skills diagnostics for doctor.
 * Extracted from doctor.js to keep file size under the large-file threshold.
 */
const fs = require('fs');
const path = require('path');
const { HOME_DIR, detectPlatform } = require('./shared-paths.js');

// npm package source dir (template hooks/adapters)
const PKG_DIR = path.dirname(__dirname);

/**
 * TUI registration path and expected plugin entry.
 */
const OPENCODE_DIR = path.join(HOME_DIR, '.config', 'opencode');
const TUI_JSON_PATH = path.join(OPENCODE_DIR, 'tui.json');
/**
 * The plugin entry to register.
 *
 * #839: this used to be `@boyingliu01/opencode-plugin/tui`, a subpath the published
 * package has NEVER exported -- the plugin's own README says the TUI panel was
 * abandoned in v0.13.0 and the subpath export was removed in 0.35.15, because v2's
 * installer treats the whole string as a package name and fails with
 * NpmInstallFailedError. `doctor` was writing that broken reference, reporting it as
 * `✓ registered`, and `doctor --fix` would CREATE the fault.
 *
 * A failing check is information. A check that confirms a broken state is a lie that
 * happens to be green, and this one hid the fact that the TUI side never loaded.
 *
 * The bare package name is what the README tells users to register, and it is what
 * the manifest exports as ".".
 */
const TUI_PLUGIN_ENTRY = '@boyingliu01/opencode-plugin';

/**
 * Entries an older version wrote that no longer resolve.
 *
 * Reported rather than ignored: the user's config still contains them, OpenCode
 * still trips over them at startup, and silently accepting the file would leave
 * `doctor` green about a config that fails to load.
 */
const TUI_LEGACY_BROKEN_ENTRIES = [
  '@boyingliu01/opencode-plugin/tui',
];

/**
 * Read and parse tui.json, returning { data, error }.
 * data = parsed object on success, null on file missing, undefined on corrupt.
 */
function readTuiJson() {
  if (!fs.existsSync(TUI_JSON_PATH)) return { data: null, error: null };
  try {
    const raw = fs.readFileSync(TUI_JSON_PATH, 'utf8');
    const data = JSON.parse(raw);
    return { data, error: null };
  } catch (e) {
    return { data: undefined, error: `Corrupt JSON: ${e.message}` };
  }
}

/**
 * Check 9: TUI auto-registration in ~/.config/opencode/tui.json.
 * @returns {number} issue count
 */
function diagnoseTuiRegistration(checks) {
  const { data, error } = readTuiJson();

  if (error) {
    checks.push({ name: 'TUI registration', status: 'FAIL', detail: error });
    return 1;
  }

  // #840: "no OpenCode config directory" is not "the user failed to configure it".
  //
  // The missing directory means there is nothing to register a TUI INTO, and no
  // OpenCode-specific check should exist on that machine. Reporting FAIL made
  // `doctor` exit 1 on every box that has never had OpenCode -- while the
  // neighbouring OpenCode check on the same machine already said
  // `[SKIP] opencode plugin: 未检测到 OpenCode`. One check disagreeing with the
  // policy the rest of the file follows.
  //
  // A PRESENT directory with no registration stays FAIL below: that is the
  // auto-registration not happening, which is exactly what this check is for.
  if (!fs.existsSync(OPENCODE_DIR)) {
    checks.push({
      name: 'TUI registration',
      status: 'SKIP',
      detail: 'Not installed: no ~/.config/opencode on this machine',
    });
    return 0;
  }

  if (data === null) {
    checks.push({ name: 'TUI registration', status: 'FAIL', detail: 'Not registered' });
    return 1;
  }

  const plugins = Array.isArray(data.plugin) ? data.plugin : [];
  const verdict = judgePluginList(plugins);
  checks.push({ name: 'TUI registration', ...verdict });
  return verdict.status === 'PASS' ? 0 : 1;
}

/**
 * The verdict for a plugin list, without the check plumbing.
 *
 * Split out because `diagnoseTuiRegistration` crossed 50 lines as four returns
 * accumulated -- one per reason it can decline. Those reasons are about the LIST,
 * not about reading files, so they read better on their own.
 *
 * @param {string[]} plugins
 * @returns {{status: string, detail: string}}
 */
function judgePluginList(plugins) {
  // #839: an entry an older version wrote, which resolves to nothing. Reported
  // separately from "not registered" because the repair is different -- this one
  // has to be REMOVED, and leaving it makes OpenCode fail on every startup.
  const broken = plugins.filter((p) => TUI_LEGACY_BROKEN_ENTRIES.includes(p));
  if (broken.length > 0) {
    return {
      status: 'FAIL',
      detail: `${broken.join(', ')} does not exist in the published plugin (no /tui export) and breaks OpenCode startup — remove it from tui.json`,
    };
  }

  if (plugins.includes(TUI_PLUGIN_ENTRY)) {
    return { status: 'PASS', detail: `${TUI_PLUGIN_ENTRY} registered` };
  }

  return { status: 'FAIL', detail: 'Not registered' };
}

/**
 * Extract version from SKILL.md YAML frontmatter (between first --- and second ---).
 * Returns version string or undefined if no version field found.
 * @param {string} content - SKILL.md file content
 * @returns {string|undefined}
 */
function extractSkillVersion(content) {
  // A line terminator, not "LF": a working tree checked out with
  // core.autocrlf=true ships CRLF SKILL.md files, and the LF-only pattern
  // returned undefined for every one of them -- pushing each skill into the
  // byte-comparison branch and reporting it Outdated (#439).
  const match = content.match(/^---(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)---/);
  if (!match) return undefined;
  const frontmatter = match[1];
  const versionMatch = frontmatter.match(/version:\s*(\S+)/);
  return versionMatch ? versionMatch[1] : undefined;
}

/**
 * Compare two SKILL.md bodies ignoring line-ending style. Bundled copies come from
 * whichever checkout packed them, installed copies come from whatever the platform's
 * writer chose, so endings are never evidence of staleness (#439). Every convention
 * normalizes: a lone CR is as much a line ending as CRLF, which is what this name
 * already promises.
 */
function sameContentIgnoringLineEndings(a, b) {
  const normalize = (s) => s.replace(/\r\n|\r|\n/g, '\n');
  return normalize(a) === normalize(b);
}

/**
 * Drop the frontmatter `version:` line, if any. Version METADATA is not content:
 * when one side lacks a version, that line alone would otherwise read as a real
 * content difference and every pre-#439-format installed copy would be flagged
 * forever (#439).
 */
function withoutVersionLine(content) {
  return content.replace(/^version:[^\n]*\r?\n/m, '');
}

/**
 * Compare two semver strings. Returns:
 *   -1 if a < b, 0 if a == b, 1 if a > b, undefined if either is not valid semver.
 * @param {string} a
 * @param {string} b
 * @returns {number|undefined}
 */
function compareSemver(a, b) {
  const aParts = a.split('.').map(Number);
  const bParts = b.split('.').map(Number);
  if (aParts.some(n => isNaN(n)) || bParts.some(n => isNaN(n))) return undefined;
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
    const na = aParts[i] || 0;
    const nb = bParts[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

/**
 * Every skills directory `xp-gate init` deploys to, derived from
 * PLATFORM_PROFILES so the platform-to-directory mapping has one source of
 * truth. A hardcoded copy here would drift the moment a platform is added
 * (Delphi R1 MA-01).
 *
 * init deploys to all of these at once, so doctor has to verify all of them —
 * resolving a single "current" platform silently left the others unchecked
 * (#635). `.dsh` is included because the package ships `plugins/dsh` and
 * `sync-package-content.js` treats `dsh` as a first-class platform, even
 * though `detectPlatform()` never returns it.
 *
 * Resolved through getSkillsDirs() at call time: the home directory and the
 * profile list are read lazily, and tests reassign process.env.HOME.
 *
 * @returns {Array<{platform: string, dir: string}>}
 */
function skillsDeployTargets() {
  const { PLATFORM_PROFILES, getSkillsDirs } = require('./detect-deps.js');
  return Object.keys(PLATFORM_PROFILES).map((platform) => ({
    platform,
    // skillsDirs[0] is the skills directory; [1] is the broader platform dir.
    dir: getSkillsDirs(platform)[0],
  }));
}

/**
 * List the skill names actually present in a skills directory.
 *
 * A skill counts as installed when `<dir>/<name>/SKILL.md` exists — the same
 * shape `install-skill` writes. Returns [] when the directory is missing or
 * unreadable; a missing directory is "not deployed here", not an error.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function listInstalledSkillNames(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

/**
 * Check 9: Installed skills vs package-bundled skills (#332).
 * Uses semver version comparison on SKILL.md frontmatter when available;
 * falls back to byte-for-byte content comparison for skills without version field.
 *
 * The skill list comes from the filesystem, not from `config.installedSkills`:
 * `xp-gate init` never writes that field, so keying off it made this check
 * report "No skills installed" on a fully deployed machine and return before
 * touching disk (#635). An explicit `config.installedSkills` is still honoured
 * when present, so callers and older tests keep their behaviour.
 *
 * @param {object} config
 * @param {Array} checks
 * @returns {number} issue count
 */
/**
 * Check a NAMED set of skills in every platform directory that has them (#755).
 *
 * The explicit `installedSkills` list names which skills, not which directories. It used
 * to narrow the check to the current platform's directory, so a corrupted copy elsewhere
 * reported `✓ Up to date` -- and the list is written by `install-skill`, not only by
 * `init`, so real installs take this branch.
 *
 * @param {string[]} names skills to check
 * @param {Array<{platform: string, dir: string}>} targets every known platform directory
 * @param {string} bundledSkillsDir this package's own skills
 * @param {Array} checks collector
 * @returns {number} issue count
 */
function checkNamedSkillsEverywhere(names, targets, bundledSkillsDir, checks) {
  let issues = 0;
  for (const target of targets) {
    if (!fs.existsSync(target.dir)) continue;
    issues += diagnoseSkillsInDir(names, target.dir, bundledSkillsDir, checks, target.platform);
  }
  return issues;
}

function diagnoseInstalledSkills(config, checks) {
  const bundledSkillsDir = path.join(PKG_DIR, 'skills');
  if (!fs.existsSync(bundledSkillsDir)) {
    checks.push({ name: 'Installed skills', status: 'SKIP', detail: 'Package skills dir not found' });
    return 0;
  }

  const explicit = config && config.installedSkills ? Object.keys(config.installedSkills) : [];
  const targets = skillsDeployTargets();

  // An explicit `installedSkills` list names WHICH SKILLS to check. It says nothing
  // about which DIRECTORIES they live in.
  //
  // #755: this branch used to read it as a scope narrowing and check only the current
  // platform's directory. Measured on 0.36.0 with the opencode copy deliberately broken:
  // doctor reported `✓ Skill: delphi-review: Up to date` -- because it had checked the
  // qoder copy and nothing else. Removing `installedSkills` from the config made the same
  // corruption appear immediately across four platforms.
  //
  // The old comment justified the asymmetry with "`xp-gate init` never writes this field".
  // That is true of `init` and false of the product: `install-skill` writes it (see
  // install-skill.js), so any user who has installed a single skill by name gets the
  // narrowed branch -- and loses multi-platform drift detection, which is precisely what
  // doctor is for.
  if (explicit.length > 0) {
    return checkNamedSkillsEverywhere(explicit, targets, bundledSkillsDir, checks);
  }

  // No explicit list: verify every directory that actually has skills deployed.
  const deployed = targets.filter((t) => listInstalledSkillNames(t.dir).length > 0);
  if (deployed.length === 0) {
    checks.push({
      name: 'Installed skills',
      status: 'SKIP',
      detail: `No skills deployed in any known location (${targets.map((t) => t.platform).join(', ')})`,
    });
    return 0;
  }

  let issues = 0;
  for (const target of deployed) {
    const names = listInstalledSkillNames(target.dir);
    issues += diagnoseSkillsInDir(names, target.dir, bundledSkillsDir, checks, target.platform);
  }
  return issues;
}

/**
 * Compare one deployed skills directory against the bundled copy.
 *
 * @param {string[]} skillNames
 * @param {string} userSkillsDir
 * @param {string} bundledSkillsDir
 * @param {Array} checks
 * @param {string|null} platformLabel - prefix for check names, or null for the
 *   legacy unprefixed names (explicit-installedSkills callers).
 * @returns {number} issue count
 */
function diagnoseSkillsInDir(skillNames, userSkillsDir, bundledSkillsDir, checks, platformLabel) {
  const label = (name) => (platformLabel ? `Skill [${platformLabel}]: ${name}` : `Skill: ${name}`);

  let issues = 0;
  for (const name of skillNames) {
    const verdict = diagnoseOneSkill(name, userSkillsDir, bundledSkillsDir);
    if (verdict === null) continue;
    checks.push({ ...verdict, name: label(name) });
    if (verdict.status !== 'PASS') issues++;
  }

  return issues;
}

/**
 * Read a skill file, or null when it is absent.
 *
 * Guarded because a missing file is a NORMAL outcome here (the caller distinguishes
 * "not installed" from "differs"), and an unguarded read turns that into an
 * exception that aborts the whole doctor run.
 */
function readSkillOrNull(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The verdict for one skill, or null when it does not need reporting.
 *
 * Extracted from `diagnoseSkillsInDir`, which read at 94 lines with five levels of
 * nesting: the file's own "too long / too deep / unguarded IO" findings all pointed
 * at the same function, and all three were the SHAPE of the loop rather than
 * anything about a skill. Splitting the per-skill decision out lets each branch be
 * read on its own.
 *
 * @returns {{status: string, detail: string} | null}
 */
function diagnoseOneSkill(name, userSkillsDir, bundledSkillsDir) {
  const bundledContent = readSkillOrNull(path.join(bundledSkillsDir, name, 'SKILL.md'));
  if (bundledContent === null) return null;

  const userContent = readSkillOrNull(path.join(userSkillsDir, name, 'SKILL.md'));
  if (userContent === null) {
    return { status: 'FAIL', detail: 'Installed SKILL.md missing' };
  }

  const bundledVersion = extractSkillVersion(bundledContent);
  const userVersion = extractSkillVersion(userContent);
  if (bundledVersion === undefined || userVersion === undefined) {
    return compareBodies(bundledContent, userContent, null, null);
  }

  const cmp = compareSemver(userVersion, bundledVersion);
  if (cmp === undefined || cmp < 0) {
    // An unparseable pair falls back to the same content comparison, and both
    // cases prescribe update-skill: a lower installed version is genuinely behind.
    const verdict = compareBodies(bundledContent, userContent, userVersion, bundledVersion);
    return verdict.status === 'WARN' && cmp !== undefined
      ? { status: 'WARN', detail: `Outdated — run xp-gate update-skill --all (installed: ${userVersion}, bundled: ${bundledVersion})` }
      : verdict;
  }

  return compareBodies(bundledContent, userContent, userVersion, bundledVersion);
}

/**
 * Compare skill bodies when the version cannot decide it.
 *
 * Three situations reach here, and the ADVICE differs between them:
 *   - equal semver:  the version did not get bumped, so "compare manually" (#681)
 *   - unparseable:   same advice
 *   - no version:    same advice, never `update-skill`, which pulls from main and
 *                    may be OLDER than the installed copy (#439)
 *
 * The version line itself is excluded: it is metadata, not content.
 */
function compareBodies(bundledContent, userContent, userVersion, bundledVersion) {
  const same = sameContentIgnoringLineEndings(
    withoutVersionLine(bundledContent),
    withoutVersionLine(userContent),
  );
  if (same) return { status: 'PASS', detail: 'Up to date' };

  if (userVersion && bundledVersion) {
    return {
      status: 'WARN',
      detail: `Content differs at the same version ${userVersion} — the version was not bumped when the skill changed; compare manually before running update-skill`,
    };
  }
  return {
    status: 'WARN',
    detail: 'Content differs and version cannot be determined (missing version frontmatter) — compare manually before running update-skill (it pulls from main, which may be older than the installed copy)',
  };
}

/**
 * Fix TUI registration: ensure @boyingliu01/opencode-plugin/tui is in tui.json.
 * Uses atomic write (tmp + renameSync) for JSON safety.
 * On corrupt JSON: backup to .corrupt-{timestamp}.bak then rebuild.
 * Idempotent: skips if already registered.
 * @returns {boolean} Whether a fix was applied
 */
function fixTuiRegistration() {
  const { data, error } = readTuiJson();

  // Corrupt JSON: backup old file, rebuild from scratch
  if (error && data === undefined) {
    const ts = Date.now();
    const backupPath = `${TUI_JSON_PATH}.corrupt-${ts}.bak`;
    try {
      fs.copyFileSync(TUI_JSON_PATH, backupPath);
      console.log(`  ⚠ TUI config corrupted — backed up to ${backupPath}`);
    } catch { /* non-critical */ }
    // Rebuild fresh
    const dir = path.dirname(TUI_JSON_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const newConfig = { plugin: [TUI_PLUGIN_ENTRY] };
    const tmpPath = `${TUI_JSON_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(newConfig, null, 2));
    fs.renameSync(tmpPath, TUI_JSON_PATH);
    console.log(`  ✓ Registered ${TUI_PLUGIN_ENTRY} in TUI (rebuilt after corrupt backup)`);
    return true;
  }

  // File doesn't exist: create it
  if (data === null) {
    const dir = path.dirname(TUI_JSON_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const newConfig = { plugin: [TUI_PLUGIN_ENTRY] };
    const tmpPath = `${TUI_JSON_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(newConfig, null, 2));
    fs.renameSync(tmpPath, TUI_JSON_PATH);
    console.log(`  ✓ Created TUI config with ${TUI_PLUGIN_ENTRY}`);
    return true;
  }

  // File exists, check if plugin already registered (idempotent)
  const plugins = Array.isArray(data.plugin) ? data.plugin : [];
  if (plugins.includes(TUI_PLUGIN_ENTRY)) return false;

  // Append plugin entry
  data.plugin = plugins.concat([TUI_PLUGIN_ENTRY]);
  const tmpPath = `${TUI_JSON_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, TUI_JSON_PATH);
  console.log(`  ✓ Added ${TUI_PLUGIN_ENTRY} to TUI config`);
  return true;
}

/**
 * Wrapper for init.js: ensure TUI is registered without console output.
 * Returns true if the plugin is already registered or was just added.
 */
function ensureTuiRegistration() {
  const { data } = readTuiJson();
  if (data === null || data === undefined) {
    fixTuiRegistration();
    return;
  }
  const plugins = Array.isArray(data.plugin) ? data.plugin : [];
  if (!plugins.includes(TUI_PLUGIN_ENTRY)) {
    fixTuiRegistration();
  }
}

module.exports = {
  TUI_JSON_PATH,
  TUI_PLUGIN_ENTRY,
  TUI_LEGACY_BROKEN_ENTRIES,
  readTuiJson,
  diagnoseTuiRegistration,
  diagnoseInstalledSkills,
  fixTuiRegistration,
  ensureTuiRegistration,
  extractSkillVersion,
  compareSemver,
};
