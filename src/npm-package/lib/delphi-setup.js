'use strict';

// xp-gate delphi-setup (#414 REQ-4) — the repair path for Qoder Delphi agent
// bindings. `xp-gate init` deploys the bundled templates but deliberately
// never overwrites an existing file, which is the right safety default for
// installs and exactly the wrong behavior once a binding has drifted or the
// platform retired a model id. This command exists to rebind on purpose.

const fs = require('fs');
const { nativeAgentDeploymentIsWanted, CHANNEL_ENV } = require('./delphi-channel.js');
const path = require('path');
const { HOME_DIR, CONFIG_DIR } = require('./shared-paths.js');
const { contextualError } = require('./io-error');

const DELPHI_ROLES = ['architecture', 'technical', 'feasibility'];
// Mirrors QODER_MODEL_BINDING in init.js: the model id must survive
// `"[DisplayName](modelId)"`, so the platform-visible charset is enforced here
// rather than discovered as a silently-ignored binding later.
const MODEL_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Apply one delphi-setup arg to state; return args consumed, or -1 on error. */
function applySetupArg(args, i, state) {
  const arg = args[i];
  if (arg === '--uninstall') { state.uninstall = true; return 1; }
  if (arg === '--local') { state.scope = 'local'; return 1; }
  if (arg === '--global') { state.scope = 'global'; return 1; }
  if (arg === '--model') {
    const spec = args[i + 1];
    const eq = typeof spec === 'string' ? spec.indexOf('=') : -1;
    if (eq === -1) { console.error(`[delphi-setup] ERROR: --model expects <role>=<modelId>, got "${spec}".`); return -1; }
    const role = spec.slice(0, eq).trim();
    const modelId = spec.slice(eq + 1).trim();
    if (!DELPHI_ROLES.includes(role)) {
      console.error(`[delphi-setup] ERROR: unknown expert role "${role}". Must be one of: ${DELPHI_ROLES.join(', ')}.`);
      return -1;
    }
    if (modelId === '' || !MODEL_ID_PATTERN.test(modelId)) {
      console.error(`[delphi-setup] ERROR: model id for ${role} must match [A-Za-z0-9_.-]+ (it becomes "[id](id)" in the agent frontmatter).`);
      return -1;
    }
    state.models[role] = modelId;
    return 2;
  }
  if (arg === '--project') {
    const dir = args[i + 1];
    if (typeof dir !== 'string' || dir.trim() === '') { console.error('[delphi-setup] ERROR: --project expects a directory path.'); return -1; }
    state.projectDir = dir;
    return 2;
  }
  console.error(`[delphi-setup] ERROR: unknown argument "${arg}".`);
  return -1;
}

function parseSetupArgs(args) {
  const state = { models: {}, scope: 'global', projectDir: undefined, uninstall: false };
  for (let i = 0; i < args.length;) {
    const consumed = applySetupArg(args, i, state);
    if (consumed < 0) return { error: true };
    i += consumed;
  }
  const { models, scope, projectDir, uninstall } = state;

  // #646: --uninstall is a different verb, not a modifier -- it removes the native
  // agents instead of rebinding them, so it must not demand --model.
  if (uninstall) {
    if (Object.keys(models).length > 0) {
      console.error('[delphi-setup] ERROR: --uninstall cannot be combined with --model (remove or rebind, not both).');
      return { error: true };
    }
    if (scope === 'local' && projectDir === undefined) {
      console.error('[delphi-setup] ERROR: --uninstall --local requires --project <dir>.');
      return { error: true };
    }
    return { models, scope, projectDir, uninstall };
  }

  const missing = DELPHI_ROLES.filter((role) => !models[role]);
  if (missing.length > 0) {
    console.error(`[delphi-setup] ERROR: missing --model for: ${missing.join(', ')}.`);
    console.error('Usage: xp-gate delphi-setup --model architecture=<id> --model technical=<id> --model feasibility=<id> [--global|--local [--project <dir>]]');
    return { error: true };
  }
  if (scope === 'local' && projectDir === undefined) {
    console.error('[delphi-setup] ERROR: --local requires --project <dir> (the CLI process may not run inside the project).');
    return { error: true };
  }
  const duplicates = (() => {
    // Set-based check (#414 R1 FC-16): readable at any future role count.
    const ids = Object.values(models);
    return ids.length !== new Set(ids).size;
  })();
  if (duplicates) {
    console.error('[delphi-setup] ERROR: the three experts must bind three DISTINCT model ids — a duplicate defeats the multi-model invariant before any review starts.');
    return { error: true };
  }
  return { models, scope, projectDir };
}

// Rebind only the model line; the rest of the bundled template (persona,
// tools, skills) stays authoritative from this version of xp-gate.
function rebindTemplate(templateBody, modelId) {
  // Strip a UTF-8 BOM if present: lines[0] would otherwise be "\uFEFF---" and
  // the frontmatter would read as missing, producing a misleading error.
  if (templateBody.charCodeAt(0) === 0xfeff) templateBody = templateBody.slice(1);
  const bindingLine = `model: "[${modelId}](${modelId})"`;
  const lines = templateBody.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === '---');
  if (start !== 0) return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const bindingIndex = lines.findIndex((l, idx) => idx > start && idx < end && /^model:[ \t]/.test(l));
  if (bindingIndex === -1) return null;
  lines[bindingIndex] = bindingLine;
  return lines.join('\n');
}

/**
 * Remove the native Delphi agent files for one scope (#646).
 *
 * Idempotent by design: the point is to let a user stop the native path and KEEP it
 * stopped across upgrades. A command that errors "nothing to remove" the second time
 * is a command you cannot put in a bootstrap script.
 *
 * Reports what it actually removed rather than a bare "done" -- after this, `doctor`
 * flips the binding check to SKIP, and the user needs to see that the state changed
 * because of them, not because something broke.
 *
 * @param {'global'|'local'} scope
 * @param {string|undefined} projectDir
 * @returns {number} exit code
 */
function uninstallDelphiAgents(scope, projectDir) {
  const targetDir = scope === 'local'
    ? path.join(projectDir, '.qoder', 'agents')
    : path.join(HOME_DIR, '.qoder', 'agents');

  const removed = [];
  const absent = [];
  for (const role of DELPHI_ROLES) {
    const targetPath = path.join(targetDir, `delphi-${role}.md`);
    if (fs.existsSync(targetPath)) {
      try { fs.unlinkSync(targetPath); }
      catch (err) { throw contextualError(`cannot remove ${targetPath}`, err); }
      removed.push(`delphi-${role}.md`);
    } else {
      absent.push(`delphi-${role}.md`);
    }
  }

  console.log(`  scope: ${scope === 'local' ? `project-level ${targetDir}` : `user-level ${targetDir}`}`);
  if (removed.length > 0) console.log(`  removed: ${removed.join(', ')}`);
  if (absent.length > 0) console.log(`  already absent: ${absent.join(', ')}`);
  console.log('');
  console.log('✓ Native Delphi agents are gone. The native channel is a same-model');
  console.log('  three-persona self-check and never satisfied the three-distinct-model');
  console.log('  contract, so this loses no review evidence.');
  console.log('');
  console.log('  To stop `xp-gate init` from reinstalling them, set the machine-level channel');
  console.log('  preference once:');
  console.log(`    ${path.join(CONFIG_DIR, '.delphi-config.json')}`);
  console.log('    { "channels": ["external"] }');
  return 0;
}

/** Rebind every template; return null when any template is invalid. */
function rebindTemplates(templatesDir, models) {
  const rebound = {};
  for (const role of DELPHI_ROLES) {
    const templatePath = path.join(templatesDir, `delphi-${role}.md`);
    if (!fs.existsSync(templatePath)) {
      console.error(`[delphi-setup] ERROR: bundled template missing: ${templatePath} — reinstall xp-gate.`);
      return null;
    }
    let templateBody;
    try { templateBody = fs.readFileSync(templatePath, 'utf8'); }
    catch (err) { throw contextualError(`cannot read template ${templatePath}`, err); }
    const body = rebindTemplate(templateBody, models[role]);
    if (body === null) {
      console.error(`[delphi-setup] ERROR: bundled template for ${role} has no model binding line to replace.`);
      return null;
    }
    rebound[role] = body;
  }
  return rebound;
}

/** Back up existing agent files before the first write (#414 R1 FC-04). */
function backupExistingAgents(targetDir) {
  const backupDir = path.join(CONFIG_DIR, 'backup', `delphi-setup-${Date.now()}`);
  const backedUp = [];
  for (const role of DELPHI_ROLES) {
    const targetPath = path.join(targetDir, `delphi-${role}.md`);
    if (fs.existsSync(targetPath)) {
      try {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.copyFileSync(targetPath, path.join(backupDir, `delphi-${role}.md`));
      } catch (err) { throw contextualError(`cannot back up ${targetPath}`, err); }
      backedUp.push(role);
    }
  }
  if (backedUp.length > 0) console.log(`  backed up existing agents -> ${backupDir} (${backedUp.join(', ')})`);
}

async function delphiSetup(args) {
  const parsed = parseSetupArgs(args || []);
  if (parsed.error) return 1;
  if (parsed.uninstall) return uninstallDelphiAgents(parsed.scope, parsed.projectDir);
  const { models, scope, projectDir } = parsed;

  // #711: honour the machine-level channel preference BEFORE writing anything. A user
  // on `{"channels": ["external"]}` has no use for native agent files -- they are not
  // loaded, and writing them silently reverses an explicit decision. `init` and `doctor`
  // already ask this question; this command is the one people run to REPAIR a binding,
  // so it was the worst place to skip it: the repair reinstalled what they turned off.
  if (!nativeAgentDeploymentIsWanted()) {
    console.log('[delphi-setup] Native Delphi agents are disabled by the channels preference — nothing written.');
    console.log('  To enable them again, set {"channels": ["native"]} (or ["native","external"])');
    console.log(`  in ${path.join(CONFIG_DIR, '.delphi-config.json')}, or unset ${CHANNEL_ENV}.`);
    return 0;
  }

  const templatesDir = path.join(__dirname, '..', 'plugins', 'qoder', 'agents');
  const targetDir = scope === 'local'
    ? path.join(projectDir, '.qoder', 'agents')
    : path.join(HOME_DIR, '.qoder', 'agents');

  // Validate every template BEFORE writing anything: a half-rebound set would
  // leave the registry with a mix of old and new bindings on next session load.
  const rebound = rebindTemplates(templatesDir, models);
  if (rebound === null) return 1;

  // Back up existing agents before the first write (#414 R1 FC-04): this is
  // the repair path, and a repair without a rollback is just a second way to
  // lose a working binding.
  backupExistingAgents(targetDir);

  try { fs.mkdirSync(targetDir, { recursive: true }); }
  catch (err) { throw contextualError(`cannot create ${targetDir}`, err); }
  for (const role of DELPHI_ROLES) {
    const targetPath = path.join(targetDir, `delphi-${role}.md`);
    try { fs.writeFileSync(targetPath, rebound[role]); }
    catch (err) { throw contextualError(`cannot write ${targetPath}`, err); }
    console.log(`  delphi-${role} -> ${targetPath} (model: ${models[role]})`);
  }

  console.log('');
  console.log('✓ Delphi agents rebound. NOW RELOAD: Qoder loads agent definitions only at');
  console.log('  session start — 重开 Qoder 会话（或重启 IDE）后新绑定才生效，否则看起来像没修好。');
  return 0;
}

module.exports = { delphiSetup, parseSetupArgs, rebindTemplate };
