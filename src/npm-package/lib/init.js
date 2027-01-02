const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkDeps, checkBash, autoInstallDeps, detectPlatform, GATE_CLI_TOOLS, checkCliTool } = require('./detect-deps.js');
const { copyHooks, copyAdapters } = require('./shared-utils.js');
const { ARCH_CONFIG_TEMPLATE, CONFIG_FILENAME: ARCH_CONFIG_FILENAME } = require('./arch-config-template.js');
const { BASELINE_FILES } = require('./gate-baselines.js');
const {
  HOME_DIR,
  CONFIG_DIR,
  CONFIG_FILE,
  TEMPLATE_DIR,
  GLOBAL_HOOKS_DIR,
  GLOBAL_ADAPTERS_DIR,
} = require('./shared-paths.js');

/**
 * Copy a file or directory tree.
 *
 * Guarded so a failure names the path it was working on: the recursive form reports
 * whichever entry failed, and "ENOENT" with no path is the least useful error an
 * installer can produce.
 */
function copyRecursive(src, dest) {
  try {
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      fs.readdirSync(src).forEach(entry => {
        copyRecursive(path.join(src, entry), path.join(dest, entry));
      });
    } else {
      fs.copyFileSync(src, dest);
    }
  } catch (err) {
    throw new Error(`cannot copy ${src} to ${dest}: ${err.message}`);
  }
}

// Third-party packages imported by the copied quality-gate modules. When the
// modules run via `npx tsx` from <CONFIG_DIR>/modules/<module>, these must be
// resolvable from an ancestor directory, so they are installed once into
// <CONFIG_DIR>/node_modules. Keep in sync with each module's imports.

const { sha256File, generateManifest, generateGlobalManifest } = require('./init-manifest.js');
const { askYesNo, detectAndReportLanguages } = require('./init-languages.js');
const { injectKarpathyPrinciples } = require('./init-md-injection.js');
const { installLocal, setupGlobal } = require('./init-install.js');

// #951: `smol-toml` was missing while `mutmut-runner.ts` imports it at MODULE
// SCOPE, so Gate M crashed on load -- ERR_MODULE_NOT_FOUND -- and pre-push maps
// that exit to "PUSH BLOCKED". Every Stryker-configured TypeScript project was
// blocked from pushing by a dependency manifest that had drifted from the code it
// describes. The comment above said "keep in sync" and nothing checked that it was.
// `module-runtime-deps.test.cjs` now derives the set from the imports.
const MODULE_RUNTIME_DEPS = {
  'js-yaml': '^5.2.2',
  'smol-toml': '^1.9.1',
  zod: '^4.4.3',
};

/**
 * The runtime dependency manifest, as code sees it.
 *
 * Exported so the DRIFT CHECK below and its tests read the same table the installer
 * writes, instead of restating it (#951's lesson applied one step further out).
 *
 * @returns {Record<string, string>} package name -> semver range
 */
function moduleRuntimeDeps() {
  return { ...MODULE_RUNTIME_DEPS };
}

/**
 * Runtime dependencies that are NOT present in an installed CONFIG_DIR.
 *
 * #969: comparing `node_modules` against the install's own `package.json` is not enough.
 * An install made by an older version carries the OLD manifest, so both sides agree and
 * the check reports "fine" while the new code imports a package neither knows about --
 * which is exactly the reported case (a 0.41.117-era install at 0.41.139). The
 * comparison therefore runs against MODULE_RUNTIME_DEPS, the table the shipped modules
 * actually import, and a dependency missing from BOTH is reported like any other.
 *
 * @param {string} configDir installed CONFIG_DIR
 * @returns {string[]} missing package names, sorted
 */
function missingModuleRuntimeDeps(configDir) {
  const missing = [];
  for (const name of Object.keys(MODULE_RUNTIME_DEPS)) {
    // A directory is enough: `npm install` creates it, and a package that exists but is
    // broken fails loudly at import time rather than silently here.
    if (!fs.existsSync(path.join(configDir, 'node_modules', name))) missing.push(name);
  }
  return missing.sort();
}

/**
 * The doctor-shaped report for the install surface.
 *
 * `message` carries the REMEDY, not only the complaint: these findings arrive when
 * somebody's pushes are already blocked, and a finding that has to be researched first
 * is a finding that turns into a support ticket.
 *
 * @param {string} configDir installed CONFIG_DIR
 * @returns {{ok: boolean, missing: string[], message: string}}
 */
function moduleDepsReport(configDir) {
  const missing = missingModuleRuntimeDeps(configDir);
  if (missing.length === 0) {
    return { ok: true, missing, message: `module runtime deps present in ${configDir}` };
  }
  return {
    ok: false,
    missing,
    message: `module runtime deps missing from ${configDir}/node_modules: ${missing.join(', ')}`
      + ' — run `xp-gate doctor --fix` or re-run `xp-gate init` to reinstall them',
  };
}

function installModuleRuntimeDeps(configDir) {
  const { execSync } = require('child_process');
  const pkgPath = path.join(configDir, 'package.json');
  try {
    const existing = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    const mergedDeps = { ...(existing.dependencies || {}), ...MODULE_RUNTIME_DEPS };
    fs.writeFileSync(pkgPath, JSON.stringify({ ...existing, dependencies: mergedDeps }, null, 2) + '\n');
    execSync('npm install --omit=dev --no-audit --no-fund', { cwd: configDir, stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(`  module runtime deps -> ${path.join(configDir, 'node_modules')}`);
  } catch (e) {
    console.warn(`  Warning: could not install module runtime deps into ${configDir} (${e.message})`);
    console.warn('  G-MOCK (mock-policy) may SKIP until deps are available.');
  }
}

function logDeps(depCheck) {
  if (!depCheck.ok) {
    console.warn('Warning: Missing dependencies');
    if (depCheck.missing) console.warn(`  - ${depCheck.missing} (required)`);
    if (depCheck.versionMismatch) {
      console.warn(`  - ${depCheck.versionMismatch.name}: need ${depCheck.versionMismatch.required}, found ${depCheck.versionMismatch.found}`);
    }
    console.warn('Skills may not work without these dependencies');
    console.warn('Install from: https://github.com/boyingliu01/superpowers\n');
  } else {
    console.log('Dependencies: OK\n');
  }
}

/**
 * Detect which AI agent platform is in use and check/auto-install deps.
 * @param {string} platform - 'opencode' | 'claude-code' | 'qoder'
 */
async function checkAndInstallDeps(platform) {
  const depCheck = await checkDeps(platform);
  if (depCheck.ok) {
    logDeps(depCheck);
    return depCheck;
  }

  // Auto-install missing deps
  console.log(`Checking dependencies (platform: ${platform})...`);
  const installResult = await autoInstallDeps(platform);
  if (installResult.ok) {
    console.log('Dependencies: OK (auto-installed)\n');
    return { ok: true };
  }

  // Auto-install failed — report and continue with warning
  logDeps(depCheck);
  if (installResult.errors) {
    for (const err of installResult.errors) {
      console.warn(`  Auto-install failed for ${err.name}: ${err.message}`);
    }
  }
  return depCheck;
}

function printUsage() {
  console.log('Choose installation mode:');
  console.log('  1) Global  — all git projects use the same hooks (recommended)');
  console.log('  2) Local   — install hooks into current project only\n');
  console.log('Usage:');
  console.log('  xp-gate init --global     # all projects');
  console.log('  xp-gate init --baseline   # current project + create lint baseline');
  console.log('  xp-gate setup-global      # all projects (alias)\n');
}

function getGitDir() {
  try {
    const { execSync } = require('child_process');
    return execSync('git rev-parse --git-dir', { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** Create the config directory, naming it when that fails. */
function ensureConfigDir() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create the config directory ${CONFIG_DIR}: ${err.message}`);
  }
}

function updateConfig(updates) {
  let config = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch {}
  }
  config = { ...config, ...updates };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}


function printCliToolStatus() {
  const available = [];
  const missing = [];

  for (const entry of GATE_CLI_TOOLS) {
    const result = checkCliTool(entry.tool);
    if (result.available) {
      available.push(entry.tool);
    } else {
      missing.push(entry.tool);
    }
  }

  console.log(`CLI tools: ${available.length}/${GATE_CLI_TOOLS.length} available`);
  if (missing.length > 0) {
    console.log(`  Missing: ${missing.join(', ')}`);
    console.log('  Quality gates using these tools will silently SKIP until they are installed.\n');
  } else {
    console.log('');
  }
}

/**
 * Probe for gitleaks and warn when it is missing (#511).
 *
 * Gate 8 became fail-closed in #499: a missing gitleaks BLOCKs the commit
 * outright (it does NOT skip, unlike the tools reported by
 * printCliToolStatus). The user-facing installers never provisioned it, so an
 * existing user upgrading into #499 hits a hard BLOCK on their next commit with
 * no prior signal — this is the missing migration notice.
 *
 * Probe-and-prompt only: nothing is installed here (installing is the user's
 * explicit choice, via the printed command). The fail-closed semantics of
 * #499 are untouched.
 *
 * @param {(name: string) => {available: boolean, version?: string}} checkTool
 * @param {(line: string) => void} [log]
 * @returns {{available: boolean}} the probe result, for callers that branch on it
 */
function probeGitleaksNotice(checkTool, log = console.log) {
  const result = checkTool('gitleaks');
  if (result.available) {
    log(`✓ gitleaks present${result.version ? `: ${result.version}` : ''}`);
    return { available: true };
  }

  log('');
  log('⚠  gitleaks is NOT installed.');
  log('   G-SECRET (secret scanning) is FAIL-CLOSED since #499: your next commit');
  log('   will be BLOCKED until gitleaks is available.');
  log('');
  log('   Install it now:');
  log('     bash scripts/install-gitleaks.sh');
  log('');
  log('   Per-OS alternatives:');
  log('     macOS:    brew install gitleaks');
  log('     Linux:    https://github.com/gitleaks/gitleaks/releases');
  log('     Windows:  winget install gitleaks  (or: scoop install gitleaks)');
  log('');
  return { available: false };
}


/**
 * Prompt the user to auto-install missing CLI quality-gate tools.
 * Called after installation completes. Interactive only when TTY is available.
 * Skips silently when no tools are missing.
 *
 * @param {boolean} autoYes - If true, skip prompt and auto-install
 * @returns {Promise<number>} 0 on success or skipped, 1 on failure
 */
async function promptBootstrap(autoYes) {
  const { bootstrap } = require('./bootstrap.js');

  // Check what's missing without printing a full header
  const missing = [];
  for (const entry of GATE_CLI_TOOLS) {
    const result = checkCliTool(entry.tool);
    if (!result.available) {
      missing.push(entry.tool);
    }
  }

  if (missing.length === 0) return 0;

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Quality Gate CLI Tools');
  console.log('');
  console.log(`  ${missing.length} tool(s) required by quality gates are not installed:`);
  for (const tool of missing) {
    console.log(`    ✗ ${tool}`);
  }
  console.log('');
  console.log('  Without these tools, the corresponding quality gates will');
  console.log('  silently SKIP during git commits — you may miss issues.');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  if (autoYes || (process.stdin.isTTY && await askYesNo('\nInstall missing tools now?'))) {
    console.log('');
    return bootstrap([]);
  }

  console.log('\n  Skipped. Run "xp-gate bootstrap" later to install them.');
  return 0;
}

/**
 * Ignore rules for the files `init` generates or installs into a project.
 *
 * Every entry here is a MACHINE-SPECIFIC artefact: adapter copies keyed to this
 * machine's tool paths, module mirrors regenerated on demand, the generated
 * language config, and tool liveness markers. None is project source, so none
 * belongs in the user's history.
 *
 * Deliberately EXCLUDED (they really are source and must stay commit-able):
 *   githooks/pre-commit, githooks/pre-push, githooks/gate-*.sh,
 *   githooks/adapter-common.sh, githooks/gate-registry.sh, githooks/lib/
 * -- the hook entrypoints a user may customise, and the registry that binds gate
 * names to the files that run them.
 * @returns {string[]} ignore patterns to add when absent
 */
function gitignoreEntriesForInit() {
  return [
    '# xp-gate: generated by `xp-gate init` — machine-specific, not project source',
    '.xp-gate-config.json',
    '.xp-gate/modules/',
    '.xp-gate/node_modules/',
    '.xp-gate/package.json',
    '.xp-gate/package-lock.json',
    '.xp-gate/debt-breakdown.json',
    '.xp-gate/full-audit/',
    BASELINE_FILES.lint,
    '.xp-gate/audit.jsonl',
    '.xp-gate/audit.pending.jsonl',
    '.xp-gate/bypass-audit.jsonl',
    '.xp-gate/quality-status/',
    '.xp-gate/reports/',
    '.xp-gate/tmp/',
    '.qoder/agents/',
    'opencode.json',
    '# xp-gate: per-language adapter copies installed into this project',
    'githooks/cpp.sh',
    'githooks/csharp.sh',
    'githooks/dart.sh',
    'githooks/flutter.sh',
    'githooks/go.sh',
    'githooks/iac.sh',
    'githooks/java.sh',
    'githooks/kotlin.sh',
    'githooks/objectivec.sh',
    'githooks/powershell.sh',
    'githooks/python.sh',
    'githooks/shell.sh',
    'githooks/swift.sh',
    'githooks/typescript.sh',
  ];
}

/**
 * Add the init ignore rules to <root>/.gitignore, skipping any already present.
 *
 * Appends rather than rewrites: a user's own rules (and their ordering) are
 * theirs. Comparison is on the bare pattern so a rule already written with
 * slightly different surrounding whitespace is still recognised, and re-running
 * `init` is a no-op instead of appending a second block.
 * @param {string} root - project root
 * @returns {string[]} patterns actually added (empty when nothing was missing)
 */
function ensureGitignoreEntries(root) {
  const gitignorePath = path.join(root, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  // Compare on the trimmed line for BOTH rules and comments. Excluding comments
  // from `present` (an earlier version did) made every comment look missing, so
  // each run appended a fresh copy of the section headers while `added` stayed
  // empty — the file grew on every `init` and the idempotency test passed anyway.
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const missing = gitignoreEntriesForInit().filter((line) => !present.has(line));
  if (missing.length === 0) return [];
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const block = `${prefix}${existing.length > 0 ? '\n' : ''}${missing.join('\n')}\n`;
  // Write via a temp file + rename. A plain writeFileSync truncates first, so an
  // ENOSPC or a killed process mid-write would leave the user's .gitignore
  // truncated — destroying rules we promised to preserve, in a file we do not own.
  // rename() is atomic within a directory: the file is either the old content or
  // the complete new content.
  const tmpPath = `${gitignorePath}.xp-gate-tmp`;
  try {
    fs.writeFileSync(tmpPath, existing + block);
    fs.renameSync(tmpPath, gitignorePath);
  } catch (e) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    throw e;
  }
  // Report only rules, not the explanatory comments.
  return missing.filter((line) => !line.startsWith('#'));
}

/**
 * Initialize XP-Gate in the current project.
 * @param {string[]} args - CLI arguments
 */
/**
 * The functions the install modes call back into.
 *
 * Passed as a value rather than imported by `init-install.js`: that module needs these
 * and this one needs the install modes, and a require cycle between them would resolve
 * differently depending on which module loaded first.
 */
function installHelpers() {
  return {
    copyRecursive,
    installModuleRuntimeDeps,
    moduleDepsReport,
    ensureConfigDir,
    updateConfig,
    ensureArchConfig,
    deployQoderDelphiAgents,
    configureOpenCodePlugin,
    getGitDir,
    promptBootstrap,
  };
}

/**
 * Print what the machine has, before anything is installed.
 *
 * Extracted from `init` (90 lines). None of this decides what the install does; it
 * reports what was found and provisions the platform dependencies those gates need.
 */
async function reportEnvironment() {
  // Check bash availability (required for shell hooks)
  console.log('Checking bash availability...');
  const bashCheck = checkBash();
  if (bashCheck.ok) {
    console.log(`Bash: ✓ ${bashCheck.path} (v${bashCheck.version})\n`);
  } else {
    console.warn(`Bash: ✗ NOT FOUND`);
    console.warn(`  ${bashCheck.message}\n`);
  }

  // Check CLI tools availability (quality gates will SKIP silently if tools are missing)
  console.log('Checking CLI tools...');
  printCliToolStatus();

  // #511: gitleaks is the one tool whose absence BLOCKS rather than SKIPs
  // (Gate 8 fail-closed, #499) — surface it separately so an upgrading user
  // has a migration path before the first blocked commit.
  probeGitleaksNotice(checkCliTool);

  console.log('Checking platform dependencies...');
  // Detect platform and check/auto-install dependencies
  const platform = detectPlatform();
  console.log(`Platform: ${platform}\n`);
  await checkAndInstallDeps(platform);
}

/**
 * Create the lint baseline a local install needs for the Boy Scout rule.
 *
 * A failure is reported and swallowed: the baseline is an optimisation, and an install
 * that otherwise succeeded should not fail because one file could not be written.
 */
async function createLintBaseline() {
  try {
    const { createBaseline } = require('./baseline.js');
    console.log('\nCreating lint baseline (Boy Scout Rule)...');
    const baseline = await createBaseline();
    console.log(`\u2705 Lint baseline created \u2014 ${Object.keys(baseline).length} files tracked.`);
  } catch (e) {
    console.log(`\u2139\ufe0f  Lint baseline creation skipped: ${e.message}`);
  }
}

async function init(args) {
  console.log('XP-Gate Initialization');
  console.log('====================\n');

  await reportEnvironment();

  const installMode = args.includes('--global') ? 'global' :
                      args.includes('--core-only') ? 'local' :
                      args.includes('--full') ? 'local' : null;

  if (!installMode) { printUsage(); return 0; }
  const helpers = installHelpers();
  if (installMode === 'global') return setupGlobal(args, helpers);
  const code = await installLocal(args, helpers);
  // #767: installLocal writes adapters, .xp-gate/ and the generated config into the
  // project. Without ignore rules every one of those shows up as an untracked entry,
  // and the file-hygiene/debt gates then treat generated output as uncommitted
  // source — a zero-tolerance Gate 6 BLOCK the user cannot repair except by hand.
  // Done AFTER the install so it only claims files that actually exist.
  if (code === 0) {
    const FS_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'ENOSPC', 'EISDIR', 'ENOTDIR']);
    const gitDir = getGitDir();
    if (!gitDir) {
      console.warn('\u26a0\ufe0f  Could not update .gitignore: not inside a git repository');
    } else {
      try {
        const added = ensureGitignoreEntries(path.dirname(gitDir));
        if (added.length > 0) {
          console.log(`\u2705 .gitignore updated \u2014 ${added.length} xp-gate entr${added.length === 1 ? 'y' : 'ies'} added (generated files are not project source).`);
        }
      } catch (e) {
        if (!FS_ERROR_CODES.has(e.code)) throw e;
        console.warn(`\u26a0\ufe0f  Could not update .gitignore: ${e.message}`);
        console.warn('   Generated files will show as untracked and can trip the file-hygiene gate.');
        console.warn('   Make .gitignore writable and re-run `xp-gate init --full`, or add the rules by hand.');
      }
    }
  }
  // Always create lint baseline for local installs (Boy Scout Rule needs it)
  // --baseline flag is now a no-op (baseline is always created)
  if (code === 0) await createLintBaseline();
  return code;

  return code;
}


/**
 * Write the default architecture config so Gate 6's precondition holds
 * (REQ-DEPLOY-003).
 *
 * Gate 6 blocks any commit in a project without an architecture config file
 * (githooks/pre-commit:4838), and it decides this purely by file existence —
 * it never parses the contents. Without this step `xp-gate init` installs every
 * gate successfully and then blocks the user's first commit for a reason that
 * has nothing to do with their code.
 *
 * PROJECT-LEVEL ONLY. Global installs must not write this: the file describes a
 * project's own architecture, so putting it in the user's HOME would turn
 * something project-scoped into a machine-wide side effect (user decision,
 * sprint-20261110-33). setupGlobal therefore never calls this.
 *
 * NEVER OVERWRITES. An existing architecture.yaml, .architecturerc or
 * .archlint.yaml means the project already made this decision.
 *
 * @param {string} projectRoot
 */
function ensureArchConfig(projectRoot) {
  const existing = ['architecture.yaml', '.architecturerc', ARCH_CONFIG_FILENAME]
    .find((name) => fs.existsSync(path.join(projectRoot, name)));

  if (existing) {
    console.log(`  architecture config: kept existing ${existing}`);
    return;
  }

  const target = path.join(projectRoot, ARCH_CONFIG_FILENAME);
  try {
    fs.writeFileSync(target, ARCH_CONFIG_TEMPLATE, 'utf8');
    // Say what it does and does not do. A file that appears without explanation
    // reads as "architecture is configured" — the exact false confidence this
    // template is written to avoid.
    console.log(`  architecture config: created ${ARCH_CONFIG_FILENAME} (no rule overrides — archlint defaults apply)`);
  } catch (err) {
    // Non-fatal: the install itself succeeded. The user can create the file, and
    // Gate 6's own message already tells them how.
    console.warn(`  architecture config: could NOT create ${ARCH_CONFIG_FILENAME} (${err.message})`);
    console.warn(`    G-ARCH will block commits until an architecture config exists.`);
  }
}


/**
 * Qoder Custom Agents must bind their model as "[DisplayName](modelId)"; a bare
 * model name makes Qoder silently fall back to the session model, which would
 * collapse the three Delphi experts onto one model. Paired quotes only, and
 * matched only inside the frontmatter block so example lines in the body cannot
 * satisfy it. Unquoted is rejected: the docs require the paired-quote form, an
 * unquoted link is not a legal YAML scalar, and accepting it would let a
 * hand-edited file pass the audit while Qoder reads something else.
 */
const QODER_MODEL_BINDING = /^model:[ \t]*(?:"\[[^"\]]+\]\(([A-Za-z0-9_.-]+)\)"|'\[[^'\]]+\]\(([A-Za-z0-9_.-]+)\)')[ \t]*$/m;

/**
 * @param {string} file - agent markdown file
 * @returns {string|null} the bound modelId, or null when the binding is missing/invalid
 */
function readQoderModelId(file) {
  let frontmatter;
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    if (lines[0].trim() !== '---') return null;
    const end = lines.indexOf('---', 1);
    if (end === -1) return null;
    frontmatter = lines.slice(1, end).join('\n');
  } catch {
    return null;
  }
  const match = QODER_MODEL_BINDING.exec(frontmatter);
  return match ? (match[1] || match[2]) : null;
}

function warnUnusableQoderAgent(file, boundId, bundledId) {
  if (boundId === null) {
    console.warn(`  ⚠ ${file} does not bind a model as "[Name](modelId)".`);
    console.warn('    Qoder will silently run this expert on the session model, which breaks');
    console.warn("    Delphi's three-distinct-models contract.");
  } else {
    console.warn(`  ⚠ ${file} binds "${boundId}" but this xp-gate version pins "${bundledId}".`);
    console.warn('    A stale or hand-edited binding leaves the expert on a model this review');
    console.warn('    contract was never validated against.');
  }
  console.warn('    Delete the file, re-run `xp-gate init` (or `--global`), then restart the');
  console.warn('    Qoder session so the agent registry reloads.');
}

/**
 * Report already-deployed agents whose binding is missing, stale or hand-diverged.
 * Runs even when the bundled templates are unreadable — a broken install is exactly
 * the case where the user needs the repair hint.
 *
 * @param {string} agentsDestDir - deployed agents directory
 * @param {Object<string, string|null>|null} bundled - modelId per bundled template, null if unbundled
 */
function auditDeployedQoderAgents(agentsDestDir, bundled) {
  let entries;
  try {
    entries = fs.readdirSync(agentsDestDir).filter(f => f.endsWith('.md'));
  } catch {
    // No directory means nothing was deployed; there is nothing to audit.
    return;
  }
  for (const file of entries) {
    // Unrelated user agents are none of our business; only Delphi experts are.
    if (!file.startsWith('delphi-') && !(bundled && file in bundled)) continue;
    const destFile = path.join(agentsDestDir, file);
    const boundId = readQoderModelId(destFile);
    const bundledId = bundled ? bundled[file] : undefined;
    if (boundId === null || (bundledId !== undefined && bundledId !== boundId)) {
      warnUnusableQoderAgent(destFile, boundId, bundledId);
    }
  }
}

/**
 * Read the bundled agent templates and extract the modelId each one binds.
 *
 * @param {string} agentSrcDir - bundled plugins/qoder/agents directory
 * @returns {Object<string, string|null>|null} file → modelId, null when not bundled
 */
function readBundledQoderTemplates(agentSrcDir) {
  let entries;
  try {
    entries = fs.readdirSync(agentSrcDir).filter(f => f.endsWith('.md'));
  } catch {
    // No bundled agents at all: null tells the caller "not bundled", which keeps it
    // from auditing templates that do not exist.
    return null;
  }
  const bundled = {};
  for (const file of entries) {
    bundled[file] = readQoderModelId(path.join(agentSrcDir, file));
  }
  return bundled;
}

/**
 * Copy missing templates into the agents dir, refusing any that lack a valid binding.
 *
 * @param {string} agentSrcDir - bundled plugins/qoder/agents directory
 * @param {string} agentsDestDir - deployed agents directory
 * @param {Object<string, string|null>|null} bundled - file → modelId, null when not bundled
 * @returns {{deployed: number, skipped: number, rejected: number}}
 */
function deployQoderTemplates(agentSrcDir, agentsDestDir, bundled) {
  const summary = { deployed: 0, skipped: 0, rejected: 0 };
  if (!bundled) return summary;
  try {
    fs.mkdirSync(agentsDestDir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create the Qoder agents directory ${agentsDestDir}: ${err.message}`);
  }
  for (const file of Object.keys(bundled)) {
    const srcFile = path.join(agentSrcDir, file);
    if (fs.existsSync(path.join(agentsDestDir, file))) {
      summary.skipped++; // Don't overwrite user customizations
      continue;
    }
    if (bundled[file] === null) {
      console.warn(`  ⚠ Bundled agent template ${srcFile} has no valid model binding; skipped.`);
      summary.rejected++;
      continue;
    }
    fs.copyFileSync(srcFile, path.join(agentsDestDir, file));
    summary.deployed++;
  }
  return summary;
}

/**
 * @param {{deployed: number, skipped: number, rejected: number}} summary
 * @param {string} agentsDestDir - deployed agents directory
 * @param {number} templateCount - templates found in the bundle
 */
function reportQoderAgentDeployment(summary, agentsDestDir, templateCount) {
  if (summary.deployed > 0) {
    console.log(`  Qoder Delphi agents: deployed ${summary.deployed} agent(s) to ${agentsDestDir}`);
  }
  if (summary.skipped > 0) {
    console.log(`  Qoder Delphi agents: ${summary.skipped} existing agent(s) preserved`);
  }
  if (summary.rejected > 0) {
    console.warn(`  Qoder Delphi agents: ${summary.rejected} bundled template(s) rejected (invalid model binding)`);
  }
  if (templateCount === 0 && summary.deployed === 0 && summary.skipped === 0 && summary.rejected === 0) {
    console.log('  Qoder Delphi agents: no agent templates found');
  }
}

/**
 * A legal binding is not an executed binding: measured on 2026-09-23, Qoder's
 * subagent dispatch adopts the agent persona but pins the model to the session's.
 * Without this line a user leaves `init` believing the three-model contract holds.
 */
function warnQoderBindingBoundary() {
  console.warn('  ⚠ Platform boundary: Qoder Custom Agent dispatch does not adopt the model');
  console.warn('    bindings declared in these agent files. Every expert still runs on the');
  console.warn('    current session model, so the native path is a same-model three-persona');
  console.warn("    self-check. Delphi's three-distinct-models contract");
  console.warn('    requires an external provider configured in .delphi-config.json.');
}

/**
 * Deploy Qoder-native Delphi review agents when platform is Qoder.
 * Copies agent templates from the bundled qoder plugin into <targetRoot>/.qoder/agents/
 * — the project dir for local init, the home dir for global init (Qoder reads
 * user-level agents from ~/.qoder/agents/). Idempotent — never overwrites existing files.
 *
 * @param {string} srcDir - npm package source directory
 * @param {string} targetRoot - project root (local) or home directory (global)
 */
function configureQoderDelphiAgents(srcDir, targetRoot) {
  const platform = detectPlatform();
  if (platform !== 'qoder') {
    console.log(`  Qoder Delphi agents: SKIP (platform detected: ${platform})`);
    return; // Not Qoder — OpenCode uses .delphi-config.json instead
  }

  // #646: honour the machine-level channel preference BEFORE looking at anything
  // else. The native path is measurably disproved (Qoder's subagent dispatch adopts
  // the persona but drops the model binding — recorded in skills/delphi-review), so
  // a user who configured "external only" must not have it silently reinstalled on
  // every upgrade. Say which file the decision came from: an unexplained SKIP is
  // indistinguishable from a broken install.
  const channel = require('./delphi-channel.js');
  const resolved = channel.resolveChannels();
  if (resolved.warning) console.warn(`  ⚠ Delphi channel: ${resolved.warning}`);
  if (!resolved.nativeEnabled) {
    console.log(`  Qoder Delphi agents: SKIP (channels=${resolved.channels.join(',')} via ${resolved.source})`);
    console.log('    Delphi review runs through the external provider (see .delphi-config.json).');
    return;
  }

  const agentSrcDir = path.join(srcDir, 'plugins', 'qoder', 'agents');
  const agentsDestDir = path.join(targetRoot, '.qoder', 'agents');

  const bundled = readBundledQoderTemplates(agentSrcDir);
  if (!bundled) {
    console.warn('  Qoder Delphi agents: SKIP (templates not bundled — reinstall xp-gate)');
  }

  const summary = deployQoderTemplates(agentSrcDir, agentsDestDir, bundled);
  auditDeployedQoderAgents(agentsDestDir, bundled);
  // 'templates not bundled' already explains a null bundle; a second,
  // contradictory 'no agent templates found' would muddy the same fact.
  if (bundled) {
    reportQoderAgentDeployment(summary, agentsDestDir, Object.keys(bundled).length);
  }
  if (summary.deployed + summary.skipped > 0) {
    warnQoderBindingBoundary();
  }
}

/**
 * Best-effort wrapper: a failed or partially readable agents dir must never
 * abort the surrounding setup after hooks/adapters/modules are already copied.
 *
 * @param {string} srcDir - npm package source directory
 * @param {string} targetRoot - project root (local) or home directory (global)
 */
function deployQoderDelphiAgents(srcDir, targetRoot) {
  try {
    configureQoderDelphiAgents(srcDir, targetRoot);
  } catch (err) {
    console.warn(`  Qoder Delphi agents: SKIP (deployment failed: ${err && err.message ? err.message : String(err)})`);
  }
}

function configureOpenCodePlugin(srcDir, projectRoot) {
  const opencodeJsonPath = path.join(projectRoot, 'opencode.json');
  const pluginSrcPath = path.join(srcDir, 'plugins', 'opencode');

  if (!fs.existsSync(pluginSrcPath)) {
    console.log('  OpenCode plugin: SKIP (not bundled)');
    return;
  }

  let config = {};
  if (fs.existsSync(opencodeJsonPath)) {
    try {
      const raw = fs.readFileSync(opencodeJsonPath, 'utf8');
      config = JSON.parse(raw);
    } catch (e) {
      console.warn(`  Warning: could not parse opencode.json: ${e.message}`);
      return;
    }
  }

  if (!Array.isArray(config.plugin)) {
    config.plugin = [];
  }

  const normalizedSrc = path.resolve(pluginSrcPath);
  const alreadyConfigured = config.plugin.some(p => path.resolve(projectRoot, p) === normalizedSrc);

  if (alreadyConfigured) {
    console.log('  OpenCode plugin: already configured in opencode.json');
    return;
  }

  const relativePluginPath = path.relative(projectRoot, normalizedSrc).replace(/\\/g, '/');
  config.plugin.push(relativePluginPath);

  try {
    fs.writeFileSync(opencodeJsonPath, JSON.stringify(config, null, 2) + '\n');
    console.log(`  OpenCode plugin: added to opencode.json (${relativePluginPath})`);
  } catch (e) {
    console.warn(`  Warning: could not write opencode.json: ${e.message}`);
  }
}


// setupGlobal is exported so the global-install wiring (agents deployed to the
// real HOME) can be audited under a sandboxed HOME, not just asserted to exist
// — the historical miss was "local deployed, global did not" (#417, #429).
/**
 * `setupGlobal` with the helpers injected.
 *
 * `init-install.js` takes them as a parameter to avoid a require cycle; this wrapper
 * keeps that an implementation detail, so a caller (or a test) does not have to build
 * the object to run a global install.
 *
 * @param {string[]} args CLI argv
 */
function runSetupGlobal(args) {
  return setupGlobal(args, installHelpers());
}

/**
 * `installLocal` with the helpers injected. See runSetupGlobal.
 *
 * @param {string[]} args CLI argv
 */
function runInstallLocal(args) {
  return installLocal(args, installHelpers());
}

module.exports = {
  runSetupGlobal,
  runInstallLocal,
  init,
  promptBootstrap,
  installModuleRuntimeDeps,
  moduleRuntimeDeps,
  missingModuleRuntimeDeps,
  moduleDepsReport,
  deployQoderDelphiAgents,
  configureQoderDelphiAgents,
  readQoderModelId,
  setupGlobal,
  probeGitleaksNotice,
  ensureGitignoreEntries,
  gitignoreEntriesForInit,
  // Exported so the install paths can be exercised directly. `init()` spends most
  // of its time probing and auto-installing CLI tools, which makes an end-to-end
  // test of WHAT GETS WRITTEN both slow and dependent on the machine's tool set
  // (demonstrated: `init --core-only --yes` did not finish in 120s on a machine
  // whose dependency probe was slow). The file-writing contract needs to be
  // testable without that.
  installLocal,
  ensureArchConfig,
};
