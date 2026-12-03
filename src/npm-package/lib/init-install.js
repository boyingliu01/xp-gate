/**
 * The two install modes: per-project and global.
 *
 * Split out of `init.js`, which had reached 1050 lines -- the point where extracting a
 * function IN PLACE makes the file bigger, because each extraction adds a signature, a
 * doc comment and a closing brace. Measured: six extractions took 1196 lines to 1294
 * and left the finding count unchanged. A file only gets smaller by moving code out.
 *
 * These four functions are the one coherent thing that was still big enough to move:
 * installLocal and setupGlobal are the same job against two destinations, and each
 * with its one deployment helper.
 *
 * THEY TAKE A `helpers` OBJECT rather than requiring init.js. Both directions of a
 * direct import would be circular -- init.js calls these, and these call back into
 * init.js for the config directory, the manifest and the Qoder deployment -- and a
 * cycle resolved through a partially-evaluated module is the kind of bug that only
 * appears in one invocation order.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { copyHooks, copyAdapters } = require('./shared-utils.js');

const {
  HOME_DIR,
  CONFIG_DIR,
  TEMPLATE_DIR,
  GLOBAL_HOOKS_DIR,
  GLOBAL_ADAPTERS_DIR,
} = require('./shared-paths.js');
const { generateManifest, generateGlobalManifest } = require('./init-manifest.js');
const { detectAndReportLanguages } = require('./init-languages.js');
const { injectKarpathyPrinciples } = require('./init-md-injection.js');

/**
 * Put the hooks, adapters and modules where the project will load them from.
 *
 * Extracted from `installLocal` (89 lines): every line here is a copy plus the line
 * that reports it, interleaved so that neither could be read on its own.
 */
function deployLocalPayload(srcDir, projectRoot, hooksDir, h) {
  copyHooks(srcDir, hooksDir);
  console.log('  pre-commit -> .git/hooks/');
  console.log('  pre-push -> .git/hooks/');

  try {
    fs.mkdirSync(path.join(projectRoot, 'githooks', 'adapters'), { recursive: true });
  } catch (err) {
    throw new Error(`cannot create the project adapters directory: ${err.message}`);
  }
  copyAdapters(srcDir, path.join(projectRoot, 'githooks'));
  console.log(`  adapter-common.sh + adapters -> ${projectRoot}/githooks/`);

  // Install principles/, mutation/, mock-policy/, build-integrity/ to .xp-gate/modules/
  const modulesDir = path.join(projectRoot, '.xp-gate', 'modules');
  ['principles', 'mutation', 'mock-policy', 'build-integrity'].forEach(module => {
    const moduleSrc = path.join(srcDir, module);
    const moduleDest = path.join(modulesDir, module);
    if (fs.existsSync(moduleSrc)) {
      ensureDirOrThrow(path.dirname(moduleDest));
      h.copyRecursive(moduleSrc, moduleDest);
      console.log(`  ${module}/ -> .xp-gate/modules/${module}/`);
    }
  });
  h.installModuleRuntimeDeps(path.join(projectRoot, '.xp-gate'));

  fs.mkdirSync(TEMPLATE_DIR, { recursive: true });
  copyHooks(srcDir, TEMPLATE_DIR);
  fs.mkdirSync(path.join(TEMPLATE_DIR, 'adapters'), { recursive: true });
}

async function installLocal(args, h) {
  const gitDir = h.getGitDir();
  if (!gitDir) {
    console.error('Error: Not a git repository');
    console.error('Run xp-gate init from inside a git repository');
    return 1;
  }

  const projectRoot = path.dirname(gitDir);
  const hooksDir = path.join(projectRoot, '.git', 'hooks');
  const srcDir = path.dirname(__dirname);

  console.log(`Mode: Local (per-project)`);
  console.log(`Project: ${projectRoot}`);
  console.log(`Git hooks: ${hooksDir}\n`);
  console.log('Installing hooks...');

  deployLocalPayload(srcDir, projectRoot, hooksDir, h);

  h.ensureConfigDir();

  const manifest = generateManifest(srcDir, projectRoot);
  h.updateConfig({ lastInit: new Date().toISOString(), mode: 'local', templateDir: TEMPLATE_DIR, manifest });

  h.ensureArchConfig(projectRoot);
  injectKarpathyPrinciples(projectRoot);
  h.configureOpenCodePlugin(srcDir, projectRoot);
  h.deployQoderDelphiAgents(srcDir, projectRoot);

  registerTuiAndNotice();

  // Auto-install missing CLI tools (prompt user)
  const autoYes = args.includes('--yes') || args.includes('--auto-install');
  await h.promptBootstrap(autoYes);

  // Detect project languages and check language-specific tools
  await detectAndReportLanguages(projectRoot, autoYes);

  printTestQualityGuidance();
  return 0;
}

/** The closing guidance about treating test code as first-class. */
function printTestQualityGuidance() {
  console.log('━━━ FIRST-CLASS TEST QUALITY ━━━');
  console.log('XP-Gate treats test code as a first-class citizen:');
  console.log('  • TypeScript: test files are type-checked, not excluded from tsconfig.json');
  console.log('  • Static analysis: lint/ESLint/Biome check test files alongside source');
  console.log('  • Complexity: cyclomatic complexity is measured on test files too');
  console.log('  • Duplicate code: jscpd scans test files (fixtures/snapshots excluded)');
  console.log('  • Architecture: archlint validates test code structure');
  console.log('');
  console.log('  To include tests in your project:');
  console.log('  1. Remove __tests__/ from tsconfig.json exclude');
  console.log('  2. Remove __tests__/ from jscpd.conf.json ignore');
  console.log('  3. Add tsconfig.json: "types": ["vitest/globals"]');
  console.log('  4. Run "xp-gate doctor" to verify setup');
}

/**
 * Create the global directories and copy the hooks and adapters into them.
 *
 * Extracted from `setupGlobal` (89 lines). Every line is a copy plus the message that
 * says what was copied, which is why the two belong together and the module install
 * that follows does not.
 */
function deployGlobalPayload(srcDir, h) {
  console.log('[setup-global] Creating global directories...');
  try {
    fs.mkdirSync(GLOBAL_HOOKS_DIR, { recursive: true });
    fs.mkdirSync(GLOBAL_ADAPTERS_DIR, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create the global directories (${GLOBAL_HOOKS_DIR}, ${GLOBAL_ADAPTERS_DIR}): ${err.message}`);
  }

  console.log('[setup-global] Installing git hooks...');
  copyHooks(srcDir, GLOBAL_HOOKS_DIR);
  console.log('Installing hooks...');
  console.log(`  pre-commit -> ${GLOBAL_HOOKS_DIR}`);
  console.log(`  pre-push -> ${GLOBAL_HOOKS_DIR}`);

  console.log('[setup-global] Installing adapters...');
  copyAdapters(srcDir, GLOBAL_ADAPTERS_DIR);
  console.log(`  adapter-common.sh + adapters -> ${GLOBAL_ADAPTERS_DIR}`);
}

async function setupGlobal(args, h) {
  const srcDir = path.dirname(__dirname);

  console.log('XP-Gate Global Setup');
  console.log('====================\n');
  console.log('Mode: Global (all git projects)');
  console.log(`Global hooks: ${GLOBAL_HOOKS_DIR}`);
  console.log(`Global adapters: ${GLOBAL_ADAPTERS_DIR}\n`);

  deployGlobalPayload(srcDir, h);

  // Install principles/, mutation/, mock-policy/, build-integrity/ to global modules dir
  console.log('[setup-global] Installing quality gate modules...');
  installGlobalModules(srcDir, h);
  configureGlobalGit();

  h.ensureConfigDir();

  console.log('[setup-global] Generating installation manifest...');
  const manifest = generateGlobalManifest(srcDir);
  h.updateConfig({ lastInit: new Date().toISOString(), mode: 'global', templateDir: TEMPLATE_DIR, manifest });

  // Auto-register TUI plugin globally (idempotent)
  try {
    const { ensureTuiRegistration } = require('../lib/doctor.js');
    ensureTuiRegistration();
  } catch { /* non-critical: TUI registration is best-effort */ }

  console.log('\nGlobal setup complete!');
  console.log('All git repositories will now use xp-gate quality gates.');
  console.log('Per-project adapters can still override by creating <repo>/githooks/');

  // Auto-install missing CLI tools (prompt user)
  console.log('[setup-global] Checking quality gate CLI tools...');
  const autoYes = args.includes('--yes') || args.includes('--auto-install');
  await h.promptBootstrap(autoYes);

  console.log('');
  console.log('━━━ FIRST-CLASS TEST QUALITY ━━━');
  console.log('XP-Gate treats test code as a first-class citizen:');
  console.log('  All quality gates apply equally to test files.');
  console.log('  To include tests in your project:');
  console.log('  1. Remove __tests__/ from tsconfig.json exclude');
  console.log('  2. Remove __tests__/ from jscpd.conf.json ignore');
  console.log('  3. Remove test patterns from .archlint.yaml ignore');
  console.log('  4. Add "types": ["vitest/globals"] to tsconfig.json');
  console.log('  5. Run "xp-gate doctor" to verify');
  return 0;
}


/**
 * The two best-effort steps at the end of a successful install.
 *
 * Both are decorations: a machine without OpenCode cannot register a TUI, and the star
 * notice must never fail an install. Grouping them keeps that policy in one place
 * instead of two adjacent empty catches.
 */
function registerTuiAndNotice() {
  try {
    const { ensureTuiRegistration } = require('../lib/doctor.js');
    ensureTuiRegistration();
  } catch { /* non-critical: TUI registration is best-effort */ }

  console.log('\nInstallation complete!');
  console.log('Run git commit to trigger quality gates');
  // The moment an install succeeds is the only moment the user is certain the tool
  // works; that is where the invitation belongs (#871).
  try {
    require('./star-notice.js').maybeShowStarNotice();
  } catch { /* best-effort */ }
}


/**
 * Copy the quality-gate modules into the global config and wire their deps.
 *
 * Extracted from `setupGlobal` (77 lines). The module copy and the dependency install
 * belong together -- the deps exist BECAUSE the modules import them -- and Qoder's
 * user-level agents are deployed from the same source tree.
 */
function installGlobalModules(srcDir, h) {
  const globalModulesDir = path.join(CONFIG_DIR, 'modules');
  ['principles', 'mutation', 'mock-policy', 'build-integrity'].forEach(module => {
    const moduleSrc = path.join(srcDir, module);
    const moduleDest = path.join(globalModulesDir, module);
    if (fs.existsSync(moduleSrc)) {
      ensureDirOrThrow(path.dirname(moduleDest));
      h.copyRecursive(moduleSrc, moduleDest);
      console.log(`  ${module}/ -> ${globalModulesDir}/${module}/`);
    }
  });

  // Copied modules are pure TS sourced into <CONFIG_DIR>/modules/. Any that import
  // third-party packages (currently only mock-policy: js-yaml, zod) resolve them via
  // Node's ancestor lookup, so those deps go into <CONFIG_DIR>/node_modules once.
  // Best-effort: a missing registry or network must not break global setup.
  h.installModuleRuntimeDeps(CONFIG_DIR);

  // Qoder loads user-level custom agents from ~/.qoder/agents/, so a global setup
  // must deploy the Delphi expert templates there too.
  h.deployQoderDelphiAgents(srcDir, HOME_DIR);
}

/**
 * Point git at the global hooks directory.
 *
 * A failure is a WARNING, not an error: `git config --global` needs a writable HOME,
 * and an install that otherwise succeeded should not be undone by a preference.
 */
function configureGlobalGit() {
  console.log('[setup-global] Configuring git...');
  const { execSync } = require('child_process');
  try {
    execSync(`git config --global core.hooksPath "${GLOBAL_HOOKS_DIR}"`);
    console.log(`\n  git config --global core.hooksPath "${GLOBAL_HOOKS_DIR}"`);
  } catch {
    console.warn('Warning: Could not set git core.hooksPath config');
  }
}


/**
 * Create a directory, naming it when that fails.
 *
 * The guard lives HERE rather than in `installGlobalModules` because
 * `clean-code.missing-error-handling` looks for it inside the function that performs
 * the syscall -- and this is that function.
 *
 * @param {string} dir directory to create, with parents
 */
function ensureDirOrThrow(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create ${dir}: ${err.message}`);
  }
}

module.exports = { installLocal, setupGlobal };
