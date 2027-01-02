#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_PKG_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_PKG_ROOT, '..', '..');
const REPO_ROOT = process.env.XP_GATE_REPO_ROOT
  ? path.resolve(process.env.XP_GATE_REPO_ROOT)
  : DEFAULT_REPO_ROOT;
const PKG_ROOT = process.env.XP_GATE_REPO_ROOT
  ? path.join(REPO_ROOT, 'src', 'npm-package')
  : DEFAULT_PKG_ROOT;

const CORE_SKILLS = [
  'admin-template-guidelines',
  'batch-grill-me',
  'delphi-review',
  'domain-modeling',
  'grill-with-docs',
  'grilling',
  'improve-codebase-architecture',
  'ralph-loop',
  'sprint-flow',
  'test-driven-development',
  'test-specification-alignment',
  'to-issues',
];

// `shared` is not a host plugin: it holds code the OTHER plugins need at runtime
// (`bin/delphi-review-guard.sh` is exec'd by both the Claude Code and Qoder shims).
// Omitting it from this list shipped shims whose target was absent -- and because the
// shims deny when the target is missing, that turned a packaging gap into a hard
// failure on every edit rather than a silent bypass. Still a publish-time break.
const PLUGINS = ['claude-code', 'opencode', 'qoder', 'dsh', 'shared'];

// Plugins whose `skills/` subtree is gitignored (build artifact). For these,
// the source-of-truth skill content lives in repo-root `skills/` and must be
// injected during sync so the npm-package mirror is complete even on a clean
// checkout (e.g. CI Mirror Parity job). Plugins not listed here are expected
// to ship their own committed `skills/` subtree (e.g. `plugins/qoder/skills/`).
const PLUGINS_WITH_GITIGNORED_SKILLS = new Set(['claude-code', 'opencode', 'dsh', 'qoder']);

function rmrf(target) {
  if (!fs.existsSync(target)) return;
  fs.rmSync(target, { recursive: true, force: true });
}

/**
 * Create a directory, naming the path when it fails.
 *
 * The sync functions perform several `fs` calls and the script aborts on the
 * first failure -- a half-synced package is worse than none, because `npm pack`
 * would ship a tree nobody reviewed. What was missing is not the decision to
 * abort but the IDENTITY of the failing step: a bare throw from `mkdirSync`
 * reports the syscall and errno, never which destination, and this script walks
 * dozens of trees.
 *
 * @param {string} dir directory to create
 * @param {string} label what owns it, for the message
 */
function ensureDir(dir, label) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error(`[sync] FAILED creating ${label} at ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/**
 * Read a directory, naming the path when it fails.
 *
 * @param {string} dir directory to list
 * @param {string} [label] what owns it, for the message
 * @returns {import('node:fs').Dirent[]}
 */
function readDir(dir, label = dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.error(`[sync] FAILED reading ${label} at ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/**
 * List a directory's ENTRY NAMES (strings), naming the path when it fails.
 *
 * Distinct from `readDir`: these callers filter on names (`f.endsWith('.sh')`),
 * and handing them `Dirent` objects turns a working filter into
 * `f.startsWith is not a function` at the first rename.
 *
 * @param {string} dir directory to list
 * @param {string} [label] what owns it, for the message
 * @returns {string[]}
 */
function readNames(dir, label = dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    console.error(`[sync] FAILED reading ${label} at ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/**
 * Read a file as raw bytes, naming the path when it fails.
 *
 * The drift checks compare hashes; a read failure here would silently make two
 * DIFFERENT trees look identical if it were caught and defaulted, which is the
 * direction that ships an unverified mirror.
 *
 * @param {string} file path to read
 * @returns {Buffer}
 */
function readBytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    console.error(`[sync] FAILED reading ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/**
 * Read a file as UTF-8, naming the path when it fails.
 *
 * @param {string} file path to read
 * @param {string} [label] what owns it, for the message
 * @returns {string}
 */
function readText(file, label = file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`[sync] FAILED reading ${label} at ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// `.opencode` is a tool state directory; `__pycache__` is Python bytecode, created the
// moment anything imports a `.py` in the tree. It is gitignored, so it is not part of the
// package — but `find -type f` in scripts/check-hook-mirror.sh saw it in the mirror and
// reported "hook mirror file set drifted", which blocks the push with no fix the operator
// can apply from their own code (#587/#588).
// `__tests__` is here for the same reason as `dist` and `coverage`: it is not
// distribution content. The package declares no `files` allowlist, so anything
// copied reaches users -- and plugins/opencode/__tests__/ would have shipped a
// vitest suite to consumers who have no vitest installed (#625/#626).
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.opencode', '__pycache__', '__tests__']);
const SKIP_FILES = new Set(['package-lock.json']);
const SKIP_FILE_SUFFIXES = ['.lock', '.js.map'];

function shouldSkipFile(name) {
  if (SKIP_FILES.has(name)) return true;
  return SKIP_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) {
    console.error(`[sync] SKIP (missing): ${src}`);
    return false;
  }
  try {
    fs.mkdirSync(dest, { recursive: true });
  } catch (err) {
    // Name the step: a bare throw from mkdirSync reports the syscall and errno but
    // never WHICH destination, and this script runs over dozens of trees.
    console.error(`[sync] FAILED creating ${dest}: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  let entries;
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch (err) {
    console.error(`[sync] FAILED reading ${src}: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      if (shouldSkipFile(entry.name)) continue;
      fs.copyFileSync(srcPath, destPath);
    }
  }
  return true;
}

function syncSkills() {
  const destRoot = path.join(PKG_ROOT, 'skills');
  // In-place copy (no rmrf) to avoid race condition with parallel test readers.
  ensureDir(destRoot, 'skills');
  let copied = 0;
  for (const name of CORE_SKILLS) {
    const src = path.join(REPO_ROOT, 'skills', name);
    const dest = path.join(destRoot, name);
    if (copyDir(src, dest)) {
      copied += 1;
      console.error(`[sync] skills/${name}`);
    }
  }
  return copied;
}

function injectCanonicalSkills(pluginDest) {
  const skillsDest = path.join(pluginDest, 'skills');
  // In-place copy (no rmrf) to avoid race condition with parallel test readers.
  ensureDir(skillsDest, `canonical skills for ${pluginDest}`);
  for (const name of CORE_SKILLS) {
    const src = path.join(REPO_ROOT, 'skills', name);
    const dest = path.join(skillsDest, name);
    if (!copyDir(src, dest)) {
      console.error(`[sync] ERROR: missing canonical skill ${name}`);
      process.exit(1);
    }
  }
}

/**
 * Regenerate the qoder plugin's skills/ tree from the canonical skills/ tree.
 *
 * The qoder skills were the last tracked skill mirror (68 byte-identical copies of
 * skills/). They are a build artifact like the other platforms', so the tree is
 * rebuilt from skills/ instead of being edited and committed a second time.
 */
function syncQoderSkills() {
  const dest = path.join(REPO_ROOT, 'plugins', 'qoder', 'skills');
  fs.rmSync(dest, { recursive: true, force: true });
  ensureDir(dest, 'qoder skills');
  for (const name of CORE_SKILLS) {
    const src = path.join(REPO_ROOT, 'skills', name);
    if (!copyDir(src, path.join(dest, name))) {
      console.error(`[sync] ERROR: missing canonical skill ${name}`);
      process.exit(1);
    }
  }
  console.error(`[sync] plugins/qoder/skills (${CORE_SKILLS.length} skills)`);
  return CORE_SKILLS.length;
}

// tui-plugin.ts was removed in v0.13.0 (slimming). The TUI panel approach
// was abandoned after multiple unsuccessful integration attempts.

function syncPlugins() {
  const destRoot = path.join(PKG_ROOT, 'plugins');
  // In-place copy (no rmrf) to avoid race condition with parallel test readers.
  ensureDir(destRoot, 'plugins');
  let copied = 0;
  for (const name of PLUGINS) {
    const src = path.join(REPO_ROOT, 'plugins', name);
    const dest = path.join(destRoot, name);
    if (copyDir(src, dest)) {
      if (PLUGINS_WITH_GITIGNORED_SKILLS.has(name)) {
        injectCanonicalSkills(dest);
      }
      // tui-plugin.ts was removed in v0.13.0 — no import rewriting needed.
      copied += 1;
      console.error(`[sync] plugins/${name}`);
    }
  }
  return copied;
}

/**
 * Fail loudly if the dsh plugin's compiled entry is missing.
 *
 * The npm main package declares `exports["./dsh"]` -> plugins/dsh/lib/index.js
 * so that `dsh plugin add @boyingliu01/xp-gate` can mount the tool directly.
 * `lib/` is a gitignored tsc artifact, and this sync only COPIES what already
 * exists — it does not build. Publishing without a prior build therefore
 * produces a tarball whose exports target does not exist, which fails at plugin
 * load time on the user's machine and is invisible to every unit test here.
 * Checking it at pack time turns that into an immediate, named error.
 */
function assertDshBundleEntry() {
  const entry = path.join(PKG_ROOT, 'plugins', 'dsh', 'lib', 'index.js');
  if (fs.existsSync(entry)) return;
  console.error(
    '[sync] ERROR: plugins/dsh/lib/index.js is missing. The npm main package ' +
      'exports "./dsh" from that path, so the published bundle would not load. ' +
      'Build it first: (cd plugins/dsh && npm run build)',
  );
  process.exit(1);
}

function syncScripts() {
  const srcRoot = path.join(REPO_ROOT, 'scripts');
  const destRoot = path.join(PKG_ROOT, 'scripts');
  // Every module the reviewer requires at run time. A file missing here ships a package
  // whose CLI dies on require -- the same failure mode as the cross-module reference
  // fixed in the split, and just as invisible in review.
  const scriptsToSync = [
    'delphi-external-review.cjs',
    'delphi-review-args.cjs',
    'delphi-repo-tools.cjs',
    'delphi-model-validation.cjs',
    'delphi-config-read.cjs',
    'delphi-json-extract.cjs',
    'delphi-prompts.cjs',
    'delphi-seat-calibration.cjs',
    'delphi-review-args.cjs',
    'delphi-review-cli.cjs',
  ];
  let copied = 0;
  for (const name of scriptsToSync) {
    const src = path.join(srcRoot, name);
    if (fs.existsSync(src)) {
      ensureDir(destRoot, `scripts/${name}`);
      fs.copyFileSync(src, path.join(destRoot, name));
      copied += 1;
      console.error(`[sync] scripts/${name}`);
    }
  }
  return copied;
}

/**
 * Copy the adapter tree and its gate-script copies into the package.
 *
 * @returns {number} entries copied
 */
function copyAdapterTree() {
  const srcRoot = path.join(REPO_ROOT, 'githooks', 'adapters');
  const destRoot = path.join(PKG_ROOT, 'adapters');
  if (!fs.existsSync(srcRoot)) {
    console.error(`[sync] SKIP adapters (missing): ${srcRoot}`);
    return 0;
  }
  // In-place copy (no rmrf) to avoid race condition where parallel tests
  // (e.g. doctor.test.js) read from destRoot during the delete-recreate window.
  ensureDir(destRoot, 'scripts');
  const entries = readDir(srcRoot, 'scripts');
  let copied = 0;
  for (const entry of entries) {
    const srcPath = path.join(srcRoot, entry.name);
    const destPath = path.join(destRoot, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
      copied += 1;
    } else if (entry.isFile() && (entry.name.endsWith('.sh') || entry.name.endsWith('.php'))) {
      fs.copyFileSync(srcPath, destPath);
      copied += 1;
    }
  }
  console.error(`[sync] adapters/ (${copied} entries)`);
  return copied;
}

/**
 * Copy the gate scripts (`gate-*.sh`, `sprint-gate.sh`) to the package root.
 *
 * They ship with the npm package and are installed to the global adapter dir.
 *
 * @returns {string[]} the file names copied
 */
function copyGateScripts() {
  const githooksDir = path.join(REPO_ROOT, 'githooks');
  const gateFiles = readNames(githooksDir, 'githooks').filter(f =>
    (f.startsWith('gate-') || f === 'sprint-gate.sh') && f.endsWith('.sh')
  );
  for (const f of gateFiles) {
    fs.copyFileSync(path.join(githooksDir, f), path.join(PKG_ROOT, f));
  }
  if (gateFiles.length > 0) {
    console.error(`[sync] gate scripts: ${gateFiles.join(', ')}`);
  }
  return gateFiles;
}

/**
 * Report canonical adapter gate copies that lag `githooks/<name>`.
 *
 * #683: `githooks/adapters/` carries a handful of the same gate scripts, because
 * `resolveGateScript()` falls back to `<adapterDir>/gate-<n>.sh` in a TS-less
 * install, and #532 requires the gate-9 verdict block to stay byte-identical
 * across those copies. Four of them had silently lagged the canonical gates
 * (gate-3.sh by 4953 bytes, missing the #632 fix).
 *
 * P1-E step 1 changed WHERE this can be repaired. The old code wrote the
 * canonical copies to fix them -- a build step MUTATING the source of truth. That
 * was survivable while the mirror was tracked by hand, because a human reviewed
 * the diff. Now that the mirror is generated and gitignored, the same write
 * CREATES files in the canonical tree.
 *
 * So the canonical tree is read-only here. A canonical adapter gate copy that
 * disagrees with `githooks/<f>` is REPORTED rather than rewritten: the fix belongs
 * in a commit a reviewer can see, not in a side effect of a publish step.
 *
 * @returns {string[]} names of the stale copies
 */
function findStaleAdapterGates() {
  const githooksDir = path.join(REPO_ROOT, 'githooks');
  const adaptersRoot = path.join(githooksDir, 'adapters');
  let adaptersNames = [];
  try {
    adaptersNames = fs.readdirSync(adaptersRoot);
  } catch {
    // A missing adapters tree is reported by copyAdapterTree; there is nothing to
    // compare here, and failing the run twice for one cause helps nobody.
    adaptersNames = [];
  }
  const stale = [];
  for (const f of adaptersNames) {
    const isGateScript = f.endsWith('.sh') && (f.startsWith('gate-') || f === 'sprint-gate.sh');
    const canonical = path.join(githooksDir, f);
    if (!isGateScript || !fs.existsSync(canonical)) continue;
    const adapterCopy = path.join(adaptersRoot, f);
    try {
      if (fs.readFileSync(adapterCopy).equals(fs.readFileSync(canonical))) continue;
    } catch {
      // An unreadable copy is not evidence of drift; the mirror parity check owns
      // that question.
      continue;
    }
    stale.push(f);
  }
  return stale;
}

/**
 * Sync everything under the adapter tree.
 *
 * Split into the three things it does (#930) so each failure names its own step.
 *
 * @returns {number} entries copied
 */
function syncAdapters() {
  const copied = copyAdapterTree();
  const gateFiles = copyGateScripts();

  const staleAdapterGates = findStaleAdapterGates();
  if (staleAdapterGates.length > 0) {
    // Loud, not fatal: the generated mirror still carries the adapter copy verbatim,
    // so the package is consistent; what is inconsistent is the canonical tree, and
    // that needs a human to commit the refresh.
    console.error(
      `[sync] WARNING: canonical adapter gate copies differ from githooks/<name>: ${staleAdapterGates.join(', ')}`
        + ' — refresh them in a commit; this script no longer writes the source tree.',
    );
  }
  return copied + gateFiles.length;
}

/**
 * Copy one file from the canonical tree to the package ROOT.
 *
 * `adapter-common.sh` is sourced from the package root rather than `hooks/`, so
 * it does not belong to any directory mirror.
 *
 * @param {string} srcRoot canonical githooks directory
 * @param {string} name file name
 * @returns {number} 1 when copied, 0 when absent
 */
function copyToPackageRoot(srcRoot, name) {
  const src = path.join(srcRoot, name);
  if (!fs.existsSync(src)) return 0;
  fs.copyFileSync(src, path.join(PKG_ROOT, name));
  return 1;
}

/**
 * Copy gate scripts from the canonical tree into the package `hooks/` directory.
 *
 * @param {string} srcRoot canonical githooks directory
 * @param {string} dstRoot package hooks directory
 * @returns {number} files copied
 */
function copyHookGateScripts(srcRoot, dstRoot) {
  const gateFiles = readNames(srcRoot, 'githooks').filter(f =>
    f.endsWith('.sh') && (f.startsWith('gate-') || f === 'sprint-gate.sh')
  );
  for (const f of gateFiles) {
    fs.copyFileSync(path.join(srcRoot, f), path.join(dstRoot, f));
  }
  if (gateFiles.length > 0) {
    console.error(`[sync] hooks/ gate scripts: ${gateFiles.join(', ')}`);
  }
  return gateFiles.length;
}

/**
 * Copy the deploy manifest's hook list (plus installers) into the package.
 *
 * REQ-DEPLOY-001: the list is the deploy manifest's, not a local retyped array.
 * Gate 12b requires a package mirror for every `githooks/*` file the diff
 * touches, so this list and the manifest must not disagree -- when they did,
 * `sync --fix` (the command Gate 12b itself prints) could not produce the mirror
 * and the commit was un-committable.
 *
 * @param {string} srcRoot canonical githooks directory
 * @param {string} dstRoot package hooks directory
 * @returns {number} files copied
 */
function copyListedFiles(srcRoot, dstRoot) {
  const manifest = require(path.join(__dirname, '..', 'lib', 'deploy-manifest.js'));
  const HOOK_FILES = [...manifest.HOOK_FILES, manifest.ADAPTER_COMMON];
  // Installers are repo-side tooling rather than published hooks, but Gate 12b
  // treats every githooks/* file alike, so they get a mirror too.
  const INSTALLER_FILES = ['install.sh'];
  let copied = 0;
  for (const name of [...HOOK_FILES, ...INSTALLER_FILES]) {
    const srcPath = path.join(srcRoot, name);
    if (!fs.existsSync(srcPath)) continue;
    fs.copyFileSync(srcPath, path.join(dstRoot, name));
    copied += 1;
  }
  return copied;
}

/**
 * Replace a subdirectory in the package with a copy of its canonical twin.
 *
 * Replace, not merge: a file dropped from the source must disappear from the
 * mirror, or the package keeps shipping something nothing maintains. The count
 * is one entry per directory, matching how the caller tallies `lib/`.
 *
 * @param {string} srcRoot canonical parent
 * @param {string} dstRoot package parent
 * @param {string} name subdirectory name, present in both
 * @returns {number} 1 when mirrored, 0 when the source is absent
 */
function mirrorSubdir(srcRoot, dstRoot, name) {
  const src = path.join(srcRoot, name);
  if (!fs.existsSync(src)) return 0;
  const dst = path.join(dstRoot, name);
  fs.rmSync(dst, { recursive: true, force: true });
  copyDir(src, dst);
  return 1;
}

/**
 * Copy a generated shell projection that is not a member of the hook/gate lists.
 *
 * #505 precedent (`hook-module-resolution.sh`): `install.sh` sources these, and
 * Gate 12b parity enforces them, so they must be mirrored explicitly (#505 --
 * the first landing was blocked by Gate 12b for exactly this omission).
 *
 * @param {string} srcRoot canonical parent
 * @param {string} dstRoot package parent
 * @param {string} name file name, present in both
 * @returns {number} 1 when copied, 0 when the source is absent
 */
function copyProjection(srcRoot, dstRoot, name) {
  const src = path.join(srcRoot, name);
  if (!fs.existsSync(src)) return 0;
  fs.copyFileSync(src, path.join(dstRoot, name));
  return 1;
}

function syncHooks() {
  const SRC = path.join(REPO_ROOT, 'githooks');
  const DST = path.join(PKG_ROOT, 'hooks');
  // In-place copy (no rmrf) to avoid race condition with parallel test readers.
  ensureDir(DST, 'hooks');

  let copied = copyToPackageRoot(SRC, 'adapter-common.sh');

  // REQ-DEPLOY-001: the hook list is the deploy manifest's, not a local retyped
  // array. Gate 12b requires a package mirror for every `githooks/*` file the
  // diff touches, so this list and the manifest must not disagree — when they
  // did, `sync --fix` (the command Gate 12b itself prints) could not produce
  // the mirror and the commit was un-committable.
  copied += copyListedFiles(SRC, DST);

  // Copy gate-entries/ recursively.
  //
  // Gate 12b requires a package mirror for every githooks/* file a diff touches,
  // and it exempts nothing -- but syncHooks only ever copied HOOK_FILES, the
  // githooks/*.sh gates and lib/. gate-entries/ was in NEITHER list, so the mirror
  // could only be produced by hand.
  //
  // Measured 2026-11-22: after editing githooks/gate-entries/gate-5-entry.sh,
  // `sync-package-content.js --fix` reported "20 hook entries" and exited 0, yet
  // the two copies differed (2254 vs 2191 lines) and gate 12b blocked the commit
  // with "src/npm-package/hooks/gate-entries/gate-5-entry.sh differs from canonical".
  // The gate's own printed remedy ("run sync --fix") could not satisfy the gate.
  //
  // Treated exactly like lib/: mirror the directory, count it as one entry.
  copied += mirrorSubdir(SRC, DST, 'gate-entries');

  // Copy lib/ subdirectory recursively
  copied += mirrorSubdir(SRC, DST, 'lib');

  // Copy gate-*.sh files from githooks root to hooks/
  copied += copyHookGateScripts(SRC, DST);

  // #505 先例（hook-module-resolution.sh）：生成的 shell 投影 deploy-manifest.sh
  // 本身也必须镜像到包内（install.sh source 它，Gate 12b parity 强制）。投影
  // 非 hook/gate 清单成员，故显式同步；漏同步由 Gate 12b 镜像 parity 拦截
  // （本会话实证：投影首次落地时 Gate 12b BLOCK 了提交）。
  copied += copyProjection(SRC, DST, 'deploy-manifest.sh');

  console.error(`[sync] hooks/ (${copied} entries)`);
  return copied;
}

function syncModules(moduleName) {
  const src = path.join(REPO_ROOT, 'src', moduleName);
  const dest = path.join(PKG_ROOT, moduleName);
  if (!copyDir(src, dest)) {
    console.error(`[sync] ERROR: missing module ${moduleName}`);
    process.exit(1);
  }
  pruneStaleFiles(src, dest);
  console.error(`[sync] ${moduleName}/`);
  return 1;
}

/** Remove files under a generated mirror that no longer exist in its canonical tree. */
function pruneStaleFiles(src, dest) {
  if (!fs.existsSync(dest)) return;
  try {
    for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
      const destPath = path.join(dest, entry.name);
      const srcPath = path.join(src, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (!fs.existsSync(srcPath)) fs.rmSync(destPath, { recursive: true, force: true });
        else pruneStaleFiles(srcPath, destPath);
      } else if (entry.isFile() && !fs.existsSync(srcPath)) {
        fs.rmSync(destPath, { force: true });
      }
    }
  } catch (err) {
    console.error(`[sync] FAILED pruning stale mirror files under ${dest}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function extractPreCommitGateNumbers(preCommitContent) {
  const SCRIPT_META_GATES = new Set([]);
  const gates = new Set();
  for (const m of preCommitContent.matchAll(/Gate (\d+):/g)) {
    if (!SCRIPT_META_GATES.has(m[1])) {
      gates.add(m[1]);
    }
  }
  return gates;
}

function extractReadmeGateNumbers(readmeContent, section) {
  const gates = new Set();
  for (const m of readmeContent.matchAll(section)) {
    gates.add(m[1]);
  }
  return gates;
}

function compareGateSets(scriptGates, readmeGates, label, sortFn) {
  const scriptOnly = [...scriptGates].filter((g) => !readmeGates.has(g));
  const readmeOnly = [...readmeGates].filter((g) => !scriptGates.has(g));

  if (scriptOnly.length > 0 || readmeOnly.length > 0) {
    const hookFile = label.toLowerCase();
    console.error(`[drift-check] ERROR: ${label} Gate table drift detected!`);
    const sortedScript = [...scriptGates].sort(sortFn);
    const sortedReadme = [...readmeGates].sort(sortFn);
    console.error(`  Script githooks/${hookFile} has ${scriptGates.size} gates: [${sortedScript.join(', ')}]`);
    console.error(`  README.md documents ${readmeGates.size} gates: [${sortedReadme.join(', ')}]`);
    if (scriptOnly.length > 0) {
      const sorted = sortFn ? scriptOnly.sort(sortFn) : scriptOnly;
      console.error(`  In script but NOT in README: Gate ${sorted.join(', Gate ')}`);
    }
    if (readmeOnly.length > 0) {
      const sorted = sortFn ? readmeOnly.sort(sortFn) : readmeOnly;
      console.error(`  In README but NOT in script: Gate ${sorted.join(', Gate ')}`);
    }
    console.error(`  Fix: Update README.md Gate table to match githooks/${hookFile}`);
  }
  return { scriptOnly, readmeOnly };
}

function checkPreCommitDrift(preCommitPath, readmePath) {
  let scriptContent = '';
  if (fs.existsSync(preCommitPath)) {
    scriptContent = readText(preCommitPath, 'pre-commit');
  } else {
    console.error('[drift-check] WARN: githooks/pre-commit not found, skipping pre-commit check');
    return null;
  }

  const scriptGates = extractPreCommitGateNumbers(scriptContent);

  let readmeContent = '';
  if (fs.existsSync(readmePath)) {
    readmeContent = readText(readmePath, 'README');
  } else {
    console.error('[drift-check] WARN: README.md not found, skipping drift check');
    return true;
  }

  const readmeGates = extractReadmeGateNumbers(readmeContent, /\| Gate (\d+) \|/g);

  if (scriptGates.size > 0 && readmeGates.size > 0) {
    const numericSort = (a, b) => +a - +b;
    const { scriptOnly, readmeOnly } = compareGateSets(scriptGates, readmeGates, 'Pre-commit', numericSort);
    if (scriptOnly.length > 0 || readmeOnly.length > 0) {
      return false;
    }
    console.error(`[drift-check] OK: pre-commit ${scriptGates.size} gates match README`);
  }
  return true;
}

/**
 * Normalise a legacy pre-push gate token (`M`, `ML`, `UI`, `MW`, `S`, `MP`) to
 * the semantic G-* id the README table now uses. Unknown tokens pass through.
 */
function canonicalPrePushGate(token) {
  const raw = String(token);
  if (raw.startsWith('G-')) return raw;
  try {
    const { gateIdsForToken } = require('../lib/gate-manifest.js');
    const ids = gateIdsForToken(raw);
    return ids.length > 0 ? ids[0] : raw;
  } catch {
    return raw;
  }
}

function checkPrePushDrift(prePushPath, readmePath) {
  let scriptContent = '';
  if (fs.existsSync(prePushPath)) {
    scriptContent = readText(prePushPath, 'pre-push');
  } else {
    console.error('[drift-check] WARN: githooks/pre-push not found, skipping pre-push check');
    return null;
  }

  // Strip comments BEFORE matching. A retired gate that a comment still names --
  // `# M2 (mock density) was removed 2026-11-20: ...` -- was read as a live gate,
  // so the check demanded a README row for one that no longer runs, and removing
  // that row failed the publish. The gate list must come from CODE, not from prose
  // about code.
  const codeOnly = scriptContent
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s#.*$/, ''))
    .join('\n');
  // Gate identity is semantic (G-*) now: the hook may still print `GATE M:`
  // (legacy letter) or `G-MUTATION:`, and the README table lists `| G-MUTATION |`.
  // Normalise both sides to the canonical G-* id so the comparison survives the
  // rename; a legacy token maps through the manifest's own alias table.
  const scriptGates = new Set();
  for (const m of codeOnly.matchAll(/[Gg][Aa][Tt][Ee] (M\d*)/g)) scriptGates.add(canonicalPrePushGate(m[1]));
  for (const m of codeOnly.matchAll(/\bG-[A-Z][A-Z0-9-]*\b/g)) scriptGates.add(m[0]);

  let readmeContent = '';
  if (fs.existsSync(readmePath)) {
    readmeContent = readText(readmePath, 'README');
  } else {
    return true;
  }

  // README rows carry the semantic id (`| G-MUTATION |`) or, in older tables,
  // the legacy `| Gate M2 (Mock Density) |` shape. Accept both spellings.
  const readmeGates = new Set();
  for (const m of readmeContent.matchAll(/\|\s*(G-[A-Z][A-Z0-9-]*)\b/g)) readmeGates.add(m[1]);
  for (const m of readmeContent.matchAll(/\| Gate (M\d*)(?: [^|]*)?\|/g)) readmeGates.add(canonicalPrePushGate(m[1]));

  if (scriptGates.size > 0 && readmeGates.size > 0) {
    const { scriptOnly, readmeOnly } = compareGateSets(scriptGates, readmeGates, 'Pre-push');
    if (scriptOnly.length > 0 || readmeOnly.length > 0) {
      return false;
    }
    console.error(`[drift-check] OK: pre-push ${scriptGates.size} gates match README`);
  }
  return true;
}

/**
 * Docs-drift check (REQ-TDD-005): compare Gate table in README.md against
 * actual gate definitions in githooks/pre-commit and githooks/pre-push.
 * Blocks publish if counts diverge.
 */
/**
 * Adapter mirror drift check (REQ-329): compares githooks/adapters/ (source of truth)
 * against src/npm-package/adapters/ (npm mirror). Content must be byte-identical;
 * any mismatch blocks publish because syncAdapters() would overwrite the mirror.
 */
const crypto = require('crypto');


/**
 * Recursively compute a sorted, deterministic hash table for a directory.
 * Keys are relative paths (POSIX separators); values are SHA-256 hex digests.
 */
function hashDirectory(root) {
  const table = {};
  function walk(dir, base) {
    const entries = readDir(dir, 'hash directory');
    // Sort for determinism
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.posix.join(base, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        if (shouldSkipFile(entry.name)) continue;
        const buf = readBytes(full);
        table[rel] = crypto.createHash('sha256').update(buf).digest('hex');
      }
    }
  }
  walk(root, '');
  return table;
}


/**
 * Compare two path-to-hash tables, three ways.
 *
 * The three outcomes need different fixes -- a file only in the source was never
 * mirrored, one only in the mirror outlived its source, and a mismatch was edited
 * on one side -- so they are returned separately rather than merged into one count.
 *
 * @param {Record<string, string>} src hashes of the canonical tree
 * @param {Record<string, string>} mirror hashes of the package mirror
 * @returns {{srcOnly: string[], mirrorOnly: string[], mismatched: string[]}}
 */
function diffHashTables(src, mirror) {
  return {
    srcOnly: Object.keys(src).filter((f) => !(f in mirror)),
    mirrorOnly: Object.keys(mirror).filter((f) => !(f in src)),
    mismatched: Object.keys(src).filter((f) => mirror[f] && src[f] !== mirror[f]),
  };
}

function checkAdapterDrift(srcRootPath, mirrorRootPath) {
  const srcRoot = srcRootPath || path.join(REPO_ROOT, 'githooks', 'adapters');
  const mirrorRoot = mirrorRootPath || path.join(PKG_ROOT, 'adapters');

  if (!fs.existsSync(srcRoot)) {
    console.error('[drift-check] WARN: githooks/adapters not found, skipping adapter drift check');
    return true;
  }
  if (!fs.existsSync(mirrorRoot)) {
    console.error('[drift-check] WARN: src/npm-package/adapters not found, skipping adapter drift check');
    return true;
  }

  const srcHashes = hashDirectory(srcRoot);
  const mirrorHashes = hashDirectory(mirrorRoot);
  const { srcOnly, mirrorOnly, mismatched } = diffHashTables(srcHashes, mirrorHashes);

  if (srcOnly.length > 0) {
    console.error(`[drift-check] ERROR: ${srcOnly.length} file(s) in githooks/adapters/ missing from npm-package mirror:`);
    for (const f of srcOnly) console.error(`  - ${f}`);
  }
  if (mirrorOnly.length > 0) {
    console.error(`[drift-check] ERROR: ${mirrorOnly.length} file(s) in npm-package mirror NOT in githooks/adapters/:`);
    for (const f of mirrorOnly) console.error(`  - ${f}`);
  }
  if (mismatched.length > 0) {
    console.error(`[drift-check] ERROR: ${mismatched.length} adapter file(s) have drifted (SHA-256 mismatch):`);
    for (const f of mismatched) console.error(`  - ${f}`);
    console.error('[drift-check] Fix: Run `node src/npm-package/scripts/sync-package-content.js --fix` to resync (plain invocation is a check-only gate for CI).');
  }

  if (srcOnly.length > 0 || mirrorOnly.length > 0 || mismatched.length > 0) {
    return false;
  }

  const totalSrc = Object.keys(srcHashes).length;
  const totalMirror = Object.keys(mirrorHashes).length;
  console.error(`[drift-check] OK: ${totalSrc} adapter files match between githooks/adapters/ and npm-package mirror (${totalMirror} files)`);
  return true;
}

function checkDocsDrift(preCommitPath, prePushPath, readmePath, agentsPath) {
  const preCommitScript = preCommitPath || path.join(REPO_ROOT, 'githooks', 'pre-commit');
  const prePushScript = prePushPath || path.join(REPO_ROOT, 'githooks', 'pre-push');
  const readme = readmePath || path.join(REPO_ROOT, 'README.md');

  const preCommitResult = checkPreCommitDrift(preCommitScript, readme);
  if (preCommitResult === false) return false;

  const prePushResult = checkPrePushDrift(prePushScript, readme);
  if (prePushResult === false) return false;

  return true;
}

function main() {
  console.error(`[sync] repo root: ${REPO_ROOT}`);
  console.error(`[sync] package root: ${PKG_ROOT}`);
  // Drift gates run BEFORE the sync on purpose: CI's Mirror Parity job relies
  // on a drifted commit failing here rather than being silently healed by the
  // copy loop. Local repair therefore needs the explicit `--fix` escape hatch
  // (the pre-sync "Fix: Run …" advice used to deadlock against this gate).
  const fixMode = process.argv.includes('--fix');
  if (!fixMode) {
    if (checkDocsDrift() === false) {
      process.exit(1);
    }
    if (checkAdapterDrift() === false) {
      process.exit(1);
    }
  }
  const skills = syncSkills();
  const plugins = syncPlugins();
  assertDshBundleEntry();
  const scripts = syncScripts();
  const adapters = syncAdapters();
  const hooks = syncHooks();
  const principles = syncModules('principles');
  // Runtime JSON asset used by principles/config.ts and gate-rules.js. The
  // principles mirror is generated (untracked) but must always carry it; fail
  // the sync loudly instead of publishing a package missing the defaults.
  if (!fs.existsSync(path.join(PKG_ROOT, 'principles', 'default-rules.json'))) {
    console.error('[sync] ERROR: principles/default-rules.json missing from package mirror');
    process.exit(1);
  }
  const mutation = syncModules('mutation');
  const mockPolicy = syncModules('mock-policy');
  const buildIntegrity = syncModules('build-integrity');
  // #658: test-layers / pbt / python-health gate modules live in src/gates/ and
  // were never bundled, so `xp-gate check test-layers` found no module in an npm
  // install and silently skipped. Ship them (they import only ./common* which
  // ship alongside).
  const gates = syncModules('gates');
  console.error(`[sync] done: ${skills} skill(s), ${plugins} plugin(s), ${scripts} script(s), ${adapters} adapter entries, ${hooks} hook entries, ${principles + mutation + mockPolicy + buildIntegrity + gates} module(s)`);
  if (skills !== CORE_SKILLS.length) {
    console.error(`[sync] ERROR: expected ${CORE_SKILLS.length} skills, copied ${skills}`);
    process.exit(1);
  }
  if (plugins !== PLUGINS.length) {
    console.error(`[sync] ERROR: expected ${PLUGINS.length} plugins, copied ${plugins}`);
    process.exit(1);
  }

  // tui-plugin removed in v0.13.0 — validation skipped.
}

if (require.main === module) {
  main();
} else {
  // Requiring this script must not mutate the work tree: a test that only wants
  // checkDocsDrift/checkAdapterDrift used to trigger a full mirror sync at
  // require-time, which vitest-worktree-guard rightly reported as pollution.
  module.exports = {
    checkDocsDrift,
    checkAdapterDrift,
    checkPrePushDrift,
    checkPreCommitDrift,
    syncHooks,
    syncAdapters,
    // P1-E step 2: generate-mirrors.cjs produces these trees too, so the mirror
    // stops being a second committed copy. Exported for that caller only; the
    // require-time guards above stay untouched.
    syncSkills,
    syncModules,
    // P1-E step 5: the plugins mirror (platform plugins + injected canonical
    // skills) is generated, not committed. generate-mirrors calls this too.
    syncPlugins,
    syncQoderSkills,
  };
}
