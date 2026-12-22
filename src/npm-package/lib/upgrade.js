/** Timeouts (ms) for the npm upgrade and version probes. */
const UPGRADE_TIMEOUT_MS = 120000;
const VERSION_FETCH_TIMEOUT_MS = 10000;

const fs = require('fs');
const { execSync, spawn } = require('child_process');
const { GLOBAL_CONFIG_DIR } = require('./doctor-constants.js');
const { checkUpgrade, formatUpgradeMsg, clearCache, getLocalVersion, getPackageName } = require('./check-version.js');

const OPENCODE_PLUGIN = '@boyingliu01/opencode-plugin';

/**
 * Handle checkUpgrade() failure.
 * @param {Error} err
 * @param {boolean} isPreview
 * @returns {number} exit code (always 1)
 */
function handleCheckError(err, isPreview) {
  if (isPreview) {
    console.log(JSON.stringify({ error: 'check failed', detail: err.message }));
  } else {
    console.error('Unable to check for updates (check error).');
  }
  return 1;
}

/**
 * Handle null remote (network issue) after checkUpgrade().
 * @param {{ local: string|null }} result
 * @param {boolean} isPreview
 * @returns {number} exit code (always 0)
 */
function handleNullRemote(result, isPreview) {
  if (isPreview) {
    console.log(JSON.stringify({
      local: result.local || 'unknown',
      remote: null,
      outdated: false,
      lagDays: 0,
      error: 'Unable to check for updates (network issue)',
    }));
  } else {
    console.error('Unable to check for updates (network issue).');
  }
  return 0;
}

/**
 * Handle --preview mode: emit single-line JSON.
 * @param {{ local: string, remote: string, outdated: boolean, lagDays: number, publishedAt?: string }} result
 * @returns {number} exit code (always 0)
 */
function handlePreviewMode(result) {
  const releaseUrl = result.outdated
    ? `https://github.com/boyingliu01/xp-gate/releases/tag/v${result.remote}`
    : null;
  console.log(JSON.stringify({
    local: result.local,
    remote: result.remote,
    outdated: result.outdated,
    lagDays: result.lagDays,
    releaseUrl,
    publishedAt: result.publishedAt || null,
  }));
  return 0;
}

/**
 * Handle --apply mode: auto-upgrade via npm install -g.
 * Also checks for and updates the local OpenCode plugin.
 * @param {{ local: string, remote: string, outdated: boolean }} result
 * @param {string} pkgName
 * @returns {Promise<number>} exit code
 */
async function handleApplyMode(result, pkgName) {
  if (!result.outdated) {
    if (result.local) {
      console.log(`\u2713 xp-gate v${result.local} is up to date`);
    } else {
      console.log('xp-gate is up to date.');
    }
    return 0;
  }

  console.log(`Upgrading xp-gate from v${result.local} to v${result.remote}...`);
  try {
    const child = spawn('npm', ['install', '-g', `${pkgName}@${result.remote}`], {
      stdio: 'inherit',
      shell: true,
      timeout: UPGRADE_TIMEOUT_MS,
    });
    await new Promise((resolve, reject) => {
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`npm install exited with code ${code}`));
      });
      child.on('error', reject);
    });
    clearCache();
    console.log(`\u2713 Upgraded to v${result.remote}`);
    await postUpgradeRefresh();
    return 0;
  } catch (err) {
    reportUpgradeError(err, pkgName);
    return 1;
  }
}

/** Refresh module deps + plugins + skills after a successful upgrade (all non-blocking). */
async function postUpgradeRefresh() {
  // #969: the new version may ship a larger dependency manifest; installModuleRuntimeDeps
  // only ran during init. Never fail the upgrade over this — doctor reports drift later.
  try {
    const { installModuleRuntimeDeps, moduleDepsReport } = require('./init.js');
    const configDir = GLOBAL_CONFIG_DIR();
    if (fs.existsSync(configDir)) {
      installModuleRuntimeDeps(configDir);
      const report = moduleDepsReport(configDir);
      if (!report.ok) console.warn(`  \u26a0\ufe0f  ${report.message}`);
    }
  } catch (err) {
    console.warn(`  \u26a0\ufe0f  could not refresh module runtime deps (${err.message})`);
  }
  await upgradeOpenCodePlugin();
  // #332: update all installed skills; failure is non-blocking.
  try {
    const { updateSkill } = require('./update-skill.js');
    await updateSkill(null, { all: true, verbose: false });
  } catch { /* non-blocking */ }
}

/** Print an actionable upgrade error message. */
function reportUpgradeError(err, pkgName) {
  const msg = err.message || '';
  if (msg.includes('EACCES') || msg.includes('permission') || msg.includes('EPERM')) {
    console.error(`Permission denied. Try: sudo npm install -g ${pkgName}`);
  } else if (msg.includes('ETIMEDOUT')) {
    console.error('npm install timed out. Check your network and try again.');
    console.error(`  Retry: npm install -g ${pkgName}@latest`);
  } else {
    console.error('Upgrade failed:');
    console.error(`  ${msg}`);
    console.error(`  Retry manually: npm install -g ${pkgName}@latest`);
  }
}

async function upgradeOpenCodePlugin() {
  try {
    const hasPlugin = await hasOpenCodePlugin();
    if (!hasPlugin) return;

    const { stdout: versionOut } = await execAsync('npm list -g ' + OPENCODE_PLUGIN + ' --depth=0 --json');
    let currentVersion = '';
    try {
      const parsed = JSON.parse(versionOut);
      const deps = parsed.dependencies || {};
      currentVersion = deps[OPENCODE_PLUGIN]?.version || '';
    } catch { /* skip parse error */ }
    if (currentVersion) {
      console.log(`  Found OpenCode plugin v${currentVersion} — upgrading to latest...`);
    }

    const child = spawn('npm', ['install', '-g', OPENCODE_PLUGIN + '@latest'], {
      stdio: 'pipe',
      shell: true,
      timeout: UPGRADE_TIMEOUT_MS,
    });
    const exitCode = await new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
      child.on('error', () => resolve(1));
    });
    if (exitCode === 0) {
      console.log('  Also updated local OpenCode plugin');
    }
  } catch {
    // Non-blocking: plugin upgrade failure should never break the main flow.
  }
}

function hasOpenCodePlugin() {
  return new Promise((resolve) => {
    const child = spawn('npm', ['list', '-g', OPENCODE_PLUGIN, '--depth=0'], {
      stdio: 'pipe',
      shell: true,
      timeout: VERSION_FETCH_TIMEOUT_MS,
    });
    child.on('close', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

function execAsync(cmd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, stdio: 'pipe', timeout: VERSION_FETCH_TIMEOUT_MS });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || `exit code ${code}`));
    });
    child.on('error', reject);
  });
}

/**
 * Handle default mode: human-readable output.
 * @param {{ local: string, remote: string, outdated: boolean, lagDays: number, publishedAt?: string }} result
 * @returns {number} exit code (always 0)
 */
function handleDefaultMode(result) {
  if (!result.outdated) {
    if (result.local) {
      console.log(`\u2713 xp-gate v${result.local} is up to date`);
    } else {
      console.log('xp-gate is up to date.');
    }
  } else {
    const msg = formatUpgradeMsg(result, 'cli');
    console.log(msg);
  }
  return 0;
}

/**
 * xp-gate upgrade command handler.
 *
 * Modes:
 *   xp-gate upgrade           — human-readable output
 *   xp-gate upgrade --preview — single-line JSON for plugin consumption
 *   xp-gate upgrade --apply   — auto-upgrade via npm install -g
 *
 * @param {string[]} args
 * @returns {Promise<number>} exit code
 */
async function upgrade(args) {
  const isPreview = args.includes('--preview');
  const isApply = args.includes('--apply');
  const pkgName = getPackageName();

  let result;
  try {
    result = await checkUpgrade(pkgName);
  } catch (err) {
    return handleCheckError(err, isPreview);
  }

  if (!result.remote) {
    return handleNullRemote(result, isPreview);
  }

  if (isPreview) return handlePreviewMode(result);
  if (isApply) return handleApplyMode(result, pkgName);
  return handleDefaultMode(result);
}

module.exports = { upgrade };
