/**
 * The install manifests: what xp-gate recorded as belonging to it.
 *
 * Split out of `init.js`, which was 1196 lines against a 1050-line limit and could
 * not get below it by extracting functions in place -- each extraction ADDS a
 * signature, a doc comment and a closing brace, so six of them took the file from
 * 1196 to 1294 and the large-file finding got worse, not better. A file can only be
 * made smaller by moving code OUT of it.
 *
 * What moved is one coherent job: walking a directory tree and recording each file
 * with its hash. Nothing here decides what to install or where -- it describes the
 * result, and the two builders differ only in which roots they describe.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { TEMPLATE_DIR, GLOBAL_HOOKS_DIR, GLOBAL_ADAPTERS_DIR } = require('./shared-paths.js');

function sha256File(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Record one deployed file in a manifest, or skip it when it is not there.
 *
 * The four-line `stat` + `sha256` + `size` block appeared eight times across the two
 * builders; the shape is what made both exceed the 50-line bound, and it says nothing
 * about WHICH file is being recorded.
 *
 * @param {object} manifest the manifest being built
 * @param {string} key the path recorded under `files`
 * @param {string} full absolute path on disk
 */
function recordFile(manifest, key, full) {
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    // A file that is not there is simply not recorded: this walks what an install
    // DEPLOYED, and an absent entry means it was not deployed.
    return;
  }
  manifest.files[key] = {
    sha256: sha256File(full),
    size: stat.size
  };
}

function generateManifest(srcDir, projectRoot) {
  const manifest = {
    version: 1,
    files: {},
    injectedSections: {}
  };

  const gitDir = path.join(projectRoot, '.git');
  const hooksDir = path.join(gitDir, 'hooks');
  const githooksDir = path.join(projectRoot, 'githooks');

  // Hooks. The list is the deploy manifest's (REQ-DEPLOY-001): recording a
  // different set than the installer writes would make the recorded manifest
  // describe a repository that does not exist.
  require('./deploy-manifest.js').HOOK_FILES.forEach(hook => {
    recordFile(manifest, `.git/hooks/${hook}`, path.join(hooksDir, hook));
  });

  // adapter-common.sh and the per-language adapters
  recordFile(manifest, 'githooks/adapter-common.sh', path.join(githooksDir, 'adapter-common.sh'));
  const adaptersDir = path.join(githooksDir, 'adapters');
  if (fs.existsSync(adaptersDir)) {
    fs.readdirSync(adaptersDir).forEach(f => {
      const fPath = path.join(adaptersDir, f);
      if (fs.statSync(fPath).isFile()) {
        recordFile(manifest, `githooks/adapters/${f}`, fPath);
      }
    });
  }

  // Template dir note
  manifest.templateDir = TEMPLATE_DIR;

  // Injected sections
  const agentsPath = path.join(projectRoot, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    try {
      const content = fs.readFileSync(agentsPath, 'utf8');
      if (content.includes('## AI CODING DISCIPLINE (Karpathy Principles)')) {
        manifest.injectedSections['AGENTS.md'] = '## AI CODING DISCIPLINE (Karpathy Principles)';
      }
    } catch {}
  }

  return manifest;
}

function generateGlobalManifest(srcDir) {
  const manifest = {
    version: 1,
    files: {},
    gitConfig: {}
  };

  // `srcDir` was a PARAMETER THAT WAS NEVER READ: every probe below used
  // GLOBAL_HOOKS_DIR, so the function described an install it had not been handed
  // and a caller passing a different directory silently got the machine's global
  // one. Harmless while the real caller always wanted the global install, and a
  // trap for anything else -- including tests, which built a tree and then
  // measured a different one. #907's new lib surfaced it: the file was in
  // MODULE_FILES, present in the tree under test, and still reported unowned,
  // because the probe looked somewhere else.
  const hooksRoot = srcDir ? path.join(srcDir, 'hooks') : GLOBAL_HOOKS_DIR;
  const adaptersRoot = srcDir ? path.join(srcDir, 'adapters') : GLOBAL_ADAPTERS_DIR;

  // Global hooks (same manifest list as above, REQ-DEPLOY-001)
  require('./deploy-manifest.js').HOOK_FILES.forEach(hook => {
    recordFile(manifest, `hooks/${hook}`, path.join(hooksRoot, hook));
  });

  // #837: the gate bodies and lib modules. Deployed but never recorded, so the
  // uninstaller -- which decides ownership from THIS manifest -- reported them as
  // "not xp-gate's files" and left them behind. Measured on a clean global install:
  // 42 files under hooks/ unrecorded, including all 17 gate bodies.
  //
  // MODULE_FILES names every one of them, and lists `lib/` file by file precisely
  // so a new module cannot slip out unnoticed. It was never iterated here.
  require('./deploy-manifest.js').MODULE_FILES.forEach(rel => {
    recordFile(manifest, `hooks/${rel}`, path.join(hooksRoot, rel));
  });

  // adapter-common.sh and the per-language adapters
  recordFile(manifest, 'adapters/adapter-common.sh', path.join(adaptersRoot, 'adapter-common.sh'));
  for (const f of listAdapters(adaptersRoot)) {
    if (f !== 'adapter-common.sh') {
      recordFile(manifest, `adapters/${f}`, path.join(adaptersRoot, f));
    }
  }

  // git config
  manifest.gitConfig = {
    'core.hooksPath': GLOBAL_HOOKS_DIR
  };

  manifest.templateDir = TEMPLATE_DIR;

  return manifest;
}

/**
 * The regular files directly under `dir`, or [] when it cannot be read.
 *
 * Extracted so `generateGlobalManifest` does not hold the readdir/stat pair itself:
 * the enumeration and the recording are different concerns, and only the first can
 * fail for a reason worth swallowing.
 *
 * @param {string} dir directory to list
 * @returns {string[]} file names
 */
function listAdapters(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isFile()).map((e) => e.name);
}

module.exports = { sha256File, generateManifest, generateGlobalManifest };
