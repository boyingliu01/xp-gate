/**
 * @module doctor-delphi — the Delphi review chain checks (#414 / #574 / #646 / #711 / #712)
 *
 * Split out of `doctor.js`, which had reached 5201 lines against a 1050-line gate
 * threshold. This block is the cleanest seam in that file: 25 functions that
 * answer one question ("can the Delphi chain still run?") and share no state with
 * the gate/hook diagnosis around them.
 *
 * Everything it needs from the host module is INJECTED rather than required back:
 * `doctor.js` re-exports the entry points, so requiring it from here would create
 * the cycle Node resolves by handing out a partially-built exports object -- the
 * failure mode that silently turns a constant into `undefined` at load time.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const {
  HOME_DIR, MIN_DISTINCT_MODELS, DELPHI_ROLES, PKG_DIR,
} = require('./doctor-constants.js');
const { detectInstalledPlatforms, getSkillsDirs } = require('./detect-deps.js');
const { detectPlatform } = require('./shared-paths.js');

/**
 * The one helper this module borrows from `doctor.js`.
 *
 * Injected through `configure()` instead of required back, because `doctor.js`
 * re-exports doctorDelphi: a require in that direction is a cycle, and Node's
 * answer to a cycle -- handing out a partially-built exports object -- turns the
 * helper into `undefined` at load time rather than failing loudly.
 */
let execWithTimeout = null;

// Host-owned constants. They live in doctor.js next to the code that also uses
// them; copying their values here would be a second source of truth that drifts
// silently the day one side changes.
const FALLBACK_MIN_NODE_MAJOR = 18;
const FALLBACK_NPM_PROBE_TIMEOUT_MS = 8000;
let MIN_NODE_MAJOR_VALUE = FALLBACK_MIN_NODE_MAJOR;
let NPM_PROBE_TIMEOUT_MS_VALUE = FALLBACK_NPM_PROBE_TIMEOUT_MS;

/**
 * Wire the host module's shared pieces. Called once by doctor.js at load time.
 *
 * @param {{execWithTimeout: Function, MIN_NODE_MAJOR?: number, NPM_PROBE_TIMEOUT_MS?: number}} deps
 */
function configure(deps) {
  execWithTimeout = deps.execWithTimeout;
  if (Number.isFinite(deps.MIN_NODE_MAJOR)) MIN_NODE_MAJOR_VALUE = deps.MIN_NODE_MAJOR;
  if (Number.isFinite(deps.NPM_PROBE_TIMEOUT_MS)) NPM_PROBE_TIMEOUT_MS_VALUE = deps.NPM_PROBE_TIMEOUT_MS;
}

function disabledBindingVerdict(agentsDir, channelResolution) {
  const leftover = countNativeAgentFiles(agentsDir);
  const head = `native channel disabled (channels=${channelResolution.channels.join(',')} `
    + `via ${channelResolution.source}) — `;
  if (leftover > 0) {
    return ['WARN', head + `${leftover} native agent file(s) still present in ${agentsDir}; they are `
      + 'not used but Qoder still loads them — run `xp-gate delphi-setup --uninstall`'];
  }
  return ['SKIP', head + 'Delphi review runs through the external provider'];
}

/**
 * How many native Delphi agent files exist in `agentsDir` (#711).
 *
 * Used only to tell "disabled cleanly" from "disabled with leftovers" -- a distinction
 * the SKIP line could not express, and one that matters because Qoder still loads the
 * files as custom agents.
 *
 * @param {string} agentsDir directory that may hold `delphi-*.md`
 * @returns {number} matching file count, 0 when unreadable
 */
function countNativeAgentFiles(agentsDir) {
  try {
    return fs.readdirSync(agentsDir).filter((f) => /^delphi-.*\.md$/.test(f)).length;
  } catch {
    return 0;
  }
}

function resolveAgentTarget(options) {
  const delphiChannel = require('./delphi-channel.js');
  const channelHome = process.env.XDG_CONFIG_HOME
    ? path.dirname(process.env.XDG_CONFIG_HOME)
    : undefined;
  // #711: pass the project directory so a project-level `channels` field is
  // REPORTED even though it never applies. Before this, a repo whose
  // .delphi-config.json declared channels looked configured and did nothing.
  const channelResolution = delphiChannel.resolveChannels({
    home: channelHome,
    projectDir: options.projectDir || process.cwd(),
  });

  const homeAgentsDir = path.join(HOME_DIR(), '.qoder', 'agents');
  // Injectable for tests; defaults to the cwd the doctor runs from.
  const projectAgentsDir = path.join(options.projectDir || process.cwd(), '.qoder', 'agents');
  const homeComplete = DELPHI_ROLES.every((r) => fs.existsSync(path.join(homeAgentsDir, `delphi-${r}.md`)));
  const projectComplete = DELPHI_ROLES.every((r) => fs.existsSync(path.join(projectAgentsDir, `delphi-${r}.md`)));
  const agentsDir = projectComplete ? projectAgentsDir : homeAgentsDir;
  const agentsSource = projectComplete
    ? `project-level ${agentsDir}`
    : `user-level ${agentsDir}`;

  return {
    nativeDisabled: !channelResolution.nativeEnabled,
    channelResolution,
    agentsDir,
    agentsSource,
    agentDetails: [agentsSource],
  };
}

/**
 * Inspect ONE role's installed agent file against the bundled template.
 *
 * The three failure classes are reported separately because each has its own remedy
 * (#414 R1 MI-02): a missing file needs an install, an unparseable binding needs
 * `delphi-setup`, and a bundle without a parseable template is install CORRUPTION --
 * skipping that comparison would hide it behind a healthy-looking id (#414 R1 FC-08).
 *
 * @param {string} role
 * @param {string} agentsDir
 * @param {(p: string) => string|null} readId
 * @returns {{ok: boolean, detail: string, id?: string}}
 */
function inspectAgentBinding(role, agentsDir, readId) {
  const agentPath = path.join(agentsDir, `delphi-${role}.md`);
  if (!fs.existsSync(agentPath)) {
    return {
      ok: false,
      detail: `delphi-${role}.md missing (run: xp-gate init --global, or delphi-setup --local --project for project scope)`,
    };
  }
  const id = readId(agentPath);
  if (id === null) {
    return { ok: false, detail: `delphi-${role}.md has no quoted model binding (repair: xp-gate delphi-setup)` };
  }
  const bundledId = readId(path.join(PKG_DIR, 'plugins', 'qoder', 'agents', `delphi-${role}.md`));
  if (bundledId === null) {
    return { ok: false, detail: `delphi-${role}: bundled template missing/unreadable — reinstall xp-gate` };
  }
  if (bundledId !== id) {
    return { ok: true, id, detail: `delphi-${role}: ${id} (this version ships ${bundledId} — repair: xp-gate delphi-setup)` };
  }
  return { ok: true, id, detail: `delphi-${role}: ${id}` };
}

function checkDelphiAgentBindings(add, options) {
  // 2. Qoder agent bindings: present, parseable, three distinct ids, matching
  // what this version ships. A stale binding is a repair, not an error to
  // retype: the detail names delphi-setup. Project-level agents (from
  // `delphi-setup --local --project`) take precedence when a complete set
  // exists there, so the doctor agrees with the repair command (#414 R1 FC-09).
  const target = resolveAgentTarget(options);
  const { nativeDisabled, channelResolution, agentsDir } = target;

  // #646: when the machine is configured for the external channel only, the
  // native path is DISABLED BY CHOICE, not broken. Reporting FAIL here told
  // external users their working setup was broken and pointed them at a repair
  // command that reinstalls the thing they just removed.
  if (nativeDisabled) {
    add('Qoder Delphi agent bindings', ...disabledBindingVerdict(agentsDir, channelResolution));
  } else {
    add('Qoder Delphi agent bindings', ...nativeBindingVerdict(target));
  }

  // #711: the channel preference resolves from the machine config and the env
  // var only. A project that puts `channels` in ITS OWN .delphi-config.json gets
  // no effect from it, and before this line got no warning either -- the file
  // looked authoritative and did nothing.
  if (channelResolution.warning) add('Delphi channel preference', 'WARN', channelResolution.warning);
}

/**
 * The verdict for the native binding set, when that channel is enabled.
 *
 * Extracted from checkDelphiAgentBindings, which measured 53 lines against a
 * 50-line rule once the surrounding 5201-line file stopped hiding it. The two
 * halves answer different questions -- "are the files healthy" and "does the
 * channel preference have anything to say" -- and only this one walks the roles.
 *
 * @param {{agentsDir: string, agentDetails: string[]}} target
 * @returns {[string, string]} status and detail, spread into add()
 */
function nativeBindingVerdict(target) {
  const { agentsDir, agentDetails } = target;
  const { readQoderModelId } = require('./init.js');
  const agentIds = [];
  let status = 'PASS';
  for (const role of DELPHI_ROLES) {
    const outcome = inspectAgentBinding(role, agentsDir, readQoderModelId);
    if (!outcome.ok) status = 'FAIL';
    agentDetails.push(outcome.detail);
    if (outcome.id) agentIds.push(outcome.id);
  }
  // Report every problem class independently: missing files, unparseable
  // bindings and duplicates can coexist, and each has a different remedy
  // (#414 R1 MI-02).
  if (agentIds.length !== DELPHI_ROLES.length) status = 'FAIL';
  if (new Set(agentIds).size !== agentIds.length) {
    status = 'FAIL';
    agentDetails.push('duplicate model binding across experts — three DISTINCT ids are required');
  }
  return [status, agentDetails.join('; ') || 'all three bound'];
}

function listBundledSkillFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) listBundledSkillFiles(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

/**
 * Compare every deployed copy against the bundle and report the verdict.
 *
 * #725: EVERY platform with the skill deployed is checked, not only the one
 * `detectPlatform()` selects. On a machine with both Qoder and OpenCode the OpenCode
 * copy was frozen at an old version while this check reported PASS, because it never
 * looked there -- the drifted copy was invisible to both `update-skill` and `doctor`.
 */
function reportSkillParity(add, deployedDirs, bundledFiles, bundledSkillDir, sha256) {
      // #725: check every platform that has the skill deployed, not only the one
      // `detectPlatform()` selects. On a machine with both Qoder and OpenCode the
      // OpenCode copy was frozen at an old version and this check reported PASS,
      // because it never looked there -- the drifted copy was invisible to both
      // `update-skill` and `doctor`.
      const drifted = [];
      for (const dir of deployedDirs) {
        const dirDrift = collectSkillDrift(dir, bundledFiles, bundledSkillDir, sha256);
        if (dirDrift.length > 0) {
          drifted.push(`${platformTag(dir)}: ${dirDrift.join(', ')}`);
        }
      }
      if (drifted.length > 0) {
        add('Delphi skill install parity', 'FAIL',
          `installed copy differs from the ${getCliVersionSafe()} bundle — `
          + `${drifted.slice(0, 3).join('; ')}${drifted.length > 3 ? '; ...' : ''} `
          + '(reinstall: xp-gate install-skill delphi-review --force)');
      } else {
        add('Delphi skill install parity', 'PASS',
          `${bundledFiles.length} file(s) match the bundle across ${deployedDirs.length} platform(s)`);
      }
}

function checkSkillInstallParity(add, options) {
  // 3. Skill install parity: a drifted installed copy is how "reinstall from
  // an old local repo" became a downgrade (#414 B4). Every bundled file is
  // compared, not just SKILL.md — the install script copies *.json and
  // references/ too, and B4-style drift hits those equally (#414 R1 MI-03).
  //
  // #635 follow-up: this was a THIRD hand-written platform→directory table
  // (after PLATFORM_PROFILES and install-skill's own), and it had no `dsh` arm,
  // so on a DSH machine it resolved to `~/.config/opencode/skills/delphi-review`
  // — a directory that does not exist. `otherDeployedSkillDirs()` below rescued
  // the parity check, but the runner-locate check further down read this path
  // directly and never consulted the full platform set. Derive it instead, so
  // the mapping has one source of truth and a new platform needs no edit here.
  const platform = detectPlatform();
  const installedSkillDir = path.join(getSkillsDirs(platform)[0], 'delphi-review');
  // Injectable for tests (#414 R3 FC-01/FC-02): the empty-bundle branch is a
  // real failure mode and must be drivable without mutating the package.
  const bundledSkillDir = options.bundledSkillDir || path.join(PKG_DIR, 'skills', 'delphi-review');
  const sha256 = (p) => fileSha256(p);
  // A bundle we cannot read is reported as an empty bundle, which the parity check
  // already treats as "every installed file is extra" -- a truthful, loud outcome.
  // #725 follow-up: decide "installed anywhere?" from the full platform set, not
  // just the directory `detectPlatform()` selects — a dsh-only machine has no
  // marker detectPlatform() keys on, so the opencode fallback directory never
  // exists and the old check falsely reported "not installed" even though the
  // copy IS deployed under ~/.dsh/skills.
  const deployedDirs = otherDeployedSkillDirs(installedSkillDir);
  if (deployedDirs.length === 0) {
    add('Delphi skill install parity', 'FAIL',
      `not installed at ${installedSkillDir} (install: xp-gate install-skill delphi-review)`);
  } else {
    const bundledFiles = listBundledSkillFiles(bundledSkillDir);
    if (bundledFiles.length === 0) {
      // An installed copy next to an empty bundle is install corruption —
      // "0 files match" must never read as healthy (#414 R2 MN-R2-01). The
      // bundled dir ships inside the installed package itself, so an
      // unreachable one is a broken install, not a transient condition
      // (#414 R3 FC-05): FAILing is the doctor's job here.
      add('Delphi skill install parity', 'FAIL',
        `bundled skill directory missing or empty: ${bundledSkillDir} — reinstall xp-gate`);
    } else {
      reportSkillParity(add, deployedDirs, bundledFiles, bundledSkillDir, sha256);
    }
  }
  return installedSkillDir;
}

/**
 * Check 5: the Delphi config parses and names three distinct callable models.
 *
 * Pulled out of `doctorDelphi` because it is the largest single check and the
 * least related to the others: everything above asks "is this installed", this
 * one asks "will a review actually run".
 *
 * @param {(name: string, status: string, detail?: string) => void} add
 */
/**
 * Problems with a Delphi profile's expert model bindings.
 *
 * Pure: profile in, problem list out. It was inline inside a try/catch inside an
 * if/else inside the config check, four levels down, where the three distinct
 * failure modes (missing role, duplicate model, unusable provider) were one
 * compound condition.
 *
 * @param {object} profile
 * @returns {string[]} human-readable problems; empty when the profile is usable
 */
function delphiModelProblems(profile) {
  const experts = profile.experts || {};
  const providers = profile.providers || {};
  const models = DELPHI_ROLES.map((r) => experts[r] && experts[r].model);

  const missingRoles = DELPHI_ROLES.filter((r, i) => !models[i]);
  const duplicates = models.filter((m, i) => m && models.indexOf(m) !== i);
  const badProviders = DELPHI_ROLES.filter((r) => !isSeatUsable(experts[r], providers));

  // Collected as data and filtered once: three `if`s over three lists is three
  // branches to say "report whichever are non-empty".
  return [
    [missingRoles, `missing experts: ${missingRoles.join(', ')}`],
    [duplicates, `duplicate models: ${[...new Set(duplicates)].join(', ')}`],
    [badProviders, `unusable provider binding: ${badProviders.join(', ')}`],
  ].filter(([items]) => items.length > 0).map(([, message]) => message);
}

/**
 * Whether one expert seat points at a provider that can actually be called.
 *
 * Three ways to fail, and they are reported as one because the remedy is the same
 * (fix the binding): no expert entry, a provider name the config does not define, or
 * a base_url that is missing or not an http(s) URL. The last check is `indexOf('http')
 * === 0` rather than a URL parse on purpose -- a config with `ftp://` or a bare host
 * both fail, and rejecting it early beats a network error later.
 *
 * @param {{provider?: string}|undefined} expert
 * @param {Object<string, {base_url?: string}>} providers
 * @returns {boolean}
 */
function isSeatUsable(expert, providers) {
  if (!expert) return false;
  const provider = providers[expert.provider];
  if (!provider || !provider.base_url) return false;
  return String(provider.base_url).indexOf('http') === 0;
}

/**
 * Report whether the installed xp-gate matches npm's latest.
 *
 * The npm probe is opt-in (`probeNpmLatest`) or pre-supplied (`npmLatest`): the
 * doctor never blocks on the network, which an offline CI or a restricted shell
 * would otherwise hit (#414 R1 FC-03).
 *
 * @param {(name: string, status: string, detail?: string) => void} add
 * @param {object} options
 * @param {string|null|undefined} npmLatest
 */
async function checkDelphiVersionConsistency(add, options, npmLatest) {
  const localVersion = getCliVersionSafe();
  let versionStatus = 'PASS';
  let versionDetail = `xp-gate ${localVersion}`;

  if (npmLatest === undefined && options.probeNpmLatest === true) {
    try {
      // `execWithTimeout` is async; reading `.trim()` off the Promise threw, and the
      // catch below swallowed it -- so a WORKING npm probe reported 'offline?' every
      // time. Measured: `Promise.prototype.trim` is undefined.
      const probed = await execWithTimeout('npm view @boyingliu01/xp-gate version', NPM_PROBE_TIMEOUT_MS_VALUE);
      versionDetail += `; npm latest probe: ${String(probed).trim()}`;
    } catch {
      versionStatus = 'SKIP';
      versionDetail += '; npm latest probe unavailable (offline?) — skipped';
    }
  } else if (typeof npmLatest === 'string' && npmLatest !== localVersion) {
    versionStatus = 'FAIL';
    versionDetail += `; npm latest ${npmLatest} differs from local ${localVersion} — update (npm install -g @boyingliu01/xp-gate@latest) or verify which side is stale`;
  } else if (npmLatest === null || options.probeNpmLatest !== true) {
    versionDetail += '; npm latest probe skipped (pass --npm-check or options.probeNpmLatest to run it)';
  }
  add('Delphi version consistency', versionStatus, versionDetail);
}


/**
 * Check 7: DSH native-channel readiness (#443 REQ-6).
 *
 * Only meaningful when a DSH home exists. The two-layer switch (preset
 * capability plus host setting) defaults to DISABLED, and a review that
 * assumes native will silently run three same-model seats -- the failure this
 * check exists to make visible before a review spends money on it.
 *
 * @param {(name: string, status: string, detail?: string) => void} add
 */
/**
 * The per-profile configuration layers under a DSH home, if any.
 *
 * DSH stores configuration as a loader patch layer per profile:
 * `profiles/<profile>/cordis.patch.yml`. An empty `[]` is a layer that adds nothing,
 * which is a valid configuration, so existence alone is what this reports -- parsing
 * the YAML to look for a seat override would tie this check to a schema it does not own.
 *
 * @param {string} dshHome the resolved `~/.dsh`
 * @returns {string[]} absolute paths to the layers found
 */
function listDshProfileConfigs(dshHome) {
  const profilesDir = path.join(dshHome, 'profiles');
  let entries;
  try {
    entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.endsWith('.bak') || entry.name.includes('.bak-')) continue;
    const layer = path.join(profilesDir, entry.name, 'cordis.patch.yml');
    if (fs.existsSync(layer)) found.push(layer);
  }
  return found;
}

function checkDshChannelReadiness(add) {
  // 7. DSH native-channel readiness (#443 REQ-6): only meaningful when a DSH home
  // exists. The two-layer switch (preset capability + host setting) defaults to
  // disabled, and a review that assumes native will silently run three same-model
  // seats.
  const label = 'DSH subagent model selection';
  const dshHome = path.join(HOME_DIR(), '.dsh');
  if (!fs.existsSync(dshHome)) {
    add(label, 'SKIP', `no ${dshHome} — not a DSH environment`);
    return;
  }

  const settingsCandidates = [
    path.join(dshHome, 'settings.json'),
    path.join(dshHome, 'settings', 'settings.json'),
    path.join(dshHome, 'config.json'),
  ];
  const settingsFile = settingsCandidates.find((p) => fs.existsSync(p));
  if (!settingsFile) {
    // #812: the three names above are not where DSH keeps its configuration. Measured
    // on this machine: `~/.dsh/profiles/<profile>/cordis.patch.yml` -- `headless` holds
    // an empty `[]`, `web` holds 628 lines. The directory existed, the configuration
    // existed, and this check called it absent while asserting a CONSEQUENCE
    // ("defaults to disabled") about a setting it had never looked at.
    const profileFiles = listDshProfileConfigs(dshHome);
    if (profileFiles.length > 0) {
      // A profile layer that does not mention subagents is the PLATFORM DEFAULT, not a
      // misconfiguration. Saying FAIL here told a working setup it was broken, which is
      // the same bug family as #646 one level down: "not mentioned" is not "disabled".
      add(label, 'SKIP',
        `${profileFiles.length} DSH profile layer(s) present and no seat override in them `
          + `(e.g. ${path.relative(dshHome, profileFiles[0])}) — subagent model selection `
          + 'is at its platform default, which is not a defect (#812)');
      return;
    }
    add(label, 'FAIL',
      `${dshHome} exists but no settings file found — subagent model selection defaults to disabled (#443)`);
    return;
  }

  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch (err) {
    add(label, 'SKIP', `${settingsFile} unparseable: ${err.message}`);
    return;
  }
  reportDshSelection(add, label, settingsFile, settings.subagentModelSelection);
}

/**
 * Report whether the DSH switch is on AND properly provisioned.
 *
 * The switch shipping OFF is the platform default, not a defect: only an operator who
 * explicitly enables it and under-provisions `allowedModels` has a real
 * misconfiguration (#414 R1 FC-07). Collapsing those two into one FAIL is what told
 * working setups they were broken.
 */
function reportDshSelection(add, label, settingsFile, selection) {
  const allowed = selection && Array.isArray(selection.allowedModels) ? selection.allowedModels : [];
  const ids = allowed.map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);
  const distinct = new Set(ids).size;

  if (!selection || selection.enabled !== true) {
    add(label, 'SKIP',
      `${settingsFile}: native model selection disabled (platform default) — the external channel is the contract path (#443)`);
    return;
  }
  if (distinct >= MIN_DISTINCT_MODELS) {
    add(label, 'PASS', `${settingsFile}: enabled, ${distinct} distinct allowed models`);
    return;
  }
  add(label, 'FAIL',
    `${settingsFile}: enabled but only ${distinct} distinct allowedModels (need >=${MIN_DISTINCT_MODELS}) — native channel unusable`);
}

/**
 * Report seats that are not `local-*`, as a WARN.
 *
 * #574: the local-only rule is an operator preference (the 2026-10-03 quota burn),
 * so doctor surfaces the cost exposure without failing a deliberately hosted seat.
 * The HARD enforcement lives in Gate MW, which binds evidence to whatever the config
 * declares rather than to a `local-` prefix. `scripts/check_delphi_local_models.py`
 * holds the same rule with the same allowlist and exit code; reporting it here is
 * what finally gives that guard a caller instead of leaving it in its docstring.
 *
 * @param {Function} add
 * @param {Array<string|undefined>} models one per DELPHI_ROLES entry
 */
function reportHostedSeats(add, models) {
  const label = 'Delphi local-model guard (#574)';
  const hosted = DELPHI_ROLES
    .map((role, i) => ({ role, model: models[i] }))
    .filter(({ model }) => model && !String(model).toLowerCase().startsWith('local-'));

  if (hosted.length === 0) {
    add(label, 'PASS', `all ${DELPHI_ROLES.length} seats are local-*`);
    return;
  }
  add(label, 'WARN',
    `hosted (non local-*) seats: ${hosted.map(({ role, model }) => `${role}=${model}`).join(', ')} — `
    + 'local-only review is the standing rule; check the seats with: xp-gate doctor delphi');
}

/**
 * Compare the configured seats against the models a project PINNED (#712).
 *
 * WHY A PROJECT-LEVEL DECLARATION
 *   The local-only rule above is a fixed WARN, which is right for a preference.
 *   A consumer project often has a HARD requirement instead — "these three seats
 *   must be exactly these three models" — and had no way to say so: each repo
 *   re-implemented the check in its own script, so the constraint lived nowhere
 *   upstream and drifted per project.
 *
 *   `pinned_models` is that declaration. When it is ABSENT nothing changes (the
 *   WARN above stands), so existing configs keep their exact behaviour.
 *
 * A mismatch is FAIL, not WARN: if the project said "exactly these", anything
 * else is a defect the project already decided is unacceptable. Both sides of
 * every difference are printed — "seat differs" without the two values leaves
 * the operator to diff the config by hand.
 *
 * @param {Function} add
 * @param {object} pinned reported `pinned_models`
 * @param {Array<string|undefined>} models one per DELPHI_ROLES entry
 */
function reportPinnedSeats(add, pinned, models) {
  const label = 'Delphi pinned seats (#712)';
  if (!pinned || typeof pinned !== 'object' || Array.isArray(pinned)) {
    add(label, 'FAIL', 'pinned_models must be an object of role -> model id');
    return;
  }
  const unknown = Object.keys(pinned).filter((r) => !DELPHI_ROLES.includes(r));
  if (unknown.length > 0) {
    // A typo'd role pins nothing and reads as satisfied. Name it.
    add(label, 'FAIL', `pinned_models names unknown role(s): ${unknown.join(', ')} (known: ${DELPHI_ROLES.join(', ')})`);
    return;
  }
  const diffs = DELPHI_ROLES
    .map((role, i) => ({ role, want: pinned[role], got: models[i] }))
    .filter(({ want, got }) => want !== undefined && want !== got);
  if (diffs.length === 0) {
    add(label, 'PASS', `all ${Object.keys(pinned).length} pinned seat(s) match the configured profile`);
    return;
  }
  add(label, 'FAIL', diffs
    .map(({ role, want, got }) => `${role}: pinned ${want}, configured ${got ?? '(none)'}`)
    .join('; '));
}

/**
 * Warn when a project config shadows a global one whose seats differ.
 *
 * #541: loaders fall back to the global config only on ENOENT, so this project file
 * always wins here. If the machine-wide config exists AND its seats differ, the
 * effective model mix depends on cwd -- the cross-project drift class behind the
 * 2026-10-03 quota burn. WARN, never FAIL: intentional overrides are legal, and only
 * the cwd-dependence is the hazard.
 *
 * Seat shape is object-keyed OR array in the wild (`delphi-config.ts` accepts both),
 * so both sides are normalized before comparing.
 *
 * @param {{add: Function, cfgPath: string, globalConfigPath: string, models: Array}} p
 */
function reportConfigShadow(p) {
  const { add, cfgPath, globalConfigPath, models } = p;
  try {
    if (!fs.existsSync(globalConfigPath) || path.resolve(globalConfigPath) === path.resolve(cfgPath)) return;

    const gRaw = JSON.parse(fs.readFileSync(globalConfigPath, 'utf8'));
    const gProfile = gRaw.profiles && gRaw.profiles[gRaw.active_profile || 'default'];
    const gExperts = (gProfile && gProfile.experts) || {};
    const pickExpert = (experts, role, idx) => {
      if (!experts) return null;
      if (Array.isArray(experts)) {
        const seat = experts.find((x) => x && x.role === role) || experts[idx];
        return (seat && seat.model) || null;
      }
      return (experts[role] && experts[role].model) || null;
    };
    const gModels = DELPHI_ROLES.map((role, i) => pickExpert(gExperts, role, i));
    // Compare only roles BOTH sides define: a role missing on one side is an
    // incomplete config (already FAILed above), not drift.
    const differing = DELPHI_ROLES.filter((role, i) => gModels[i] && models[i] && gModels[i] !== models[i]);
    if (differing.length === 0) return;

    add('Delphi config shadow (#541)', 'WARN',
      `project config shadows ${globalConfigPath}; seats differ (${differing.join(', ')}) — `
      + 'reviews run from other directories will use different models');
  } catch {
    // A broken global config is not this check's failure mode; claiming nothing is
    // better than claiming agreement.
  }
}

/**
 * Read the Delphi config and report whether a review can run from it.
 *
 * The file that was actually read is always named. With both scopes present a user
 * cannot otherwise tell which one the review will take, and that ambiguity is what
 * made #684 hard to see.
 *
 * @param {{add: Function, cfgPath: string, cfgLabel: string,
 *   usingGlobalConfig: boolean, globalConfigPath: string}} p
 */
function reportConfigFile(p) {
  const { add, cfgPath, cfgLabel, usingGlobalConfig, globalConfigPath } = p;
  if (!fs.existsSync(cfgPath)) {
    add(cfgLabel, 'FAIL',
      `${cfgPath} not found (copy .delphi-config.json.example from the skill directory)`);
    return;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    add(cfgLabel, 'FAIL', `unparseable: ${err.message}`);
    return;
  }
  // Early returns rather than nested else-branches: the four outcomes (missing,
  // unparseable, no profile, usable profile) are independent, and expressing them
  // as one chain read as five levels of nesting once the file was split out from
  // the 5201-line doctor.js that had been hiding it.
  const profileName = raw.active_profile || 'default';
  const profile = raw.profiles && raw.profiles[profileName];
  if (!profile) {
    add(cfgLabel, 'FAIL', `profile "${profileName}" not found`);
    return;
  }
  const models = DELPHI_ROLES.map((r) => (profile.experts || {})[r] && profile.experts[r].model);
  const problems = delphiModelProblems(profile);
  const scopeNote = usingGlobalConfig ? ` [global: ${cfgPath}]` : ` [project: ${cfgPath}]`;
  if (problems.length > 0) {
    // The file WAS read, so the scope still has to be named: without it a user
    // with both scopes present cannot tell which one the review will use (#684).
    add(cfgLabel, 'FAIL', `${problems.join('; ')}${scopeNote}`);
  } else {
    add(cfgLabel, 'PASS', `profile "${profileName}": ${models.join(' / ')}${scopeNote}`);
    // #574: hosted (non local-*) seats are REPORTED, not blocked. The local-only
    // rule is an operator preference; the hard enforcement lives in Gate MW.
    reportHostedSeats(add, models);
    // #712: a project may PIN the three seats. Absent means "no opinion".
    if (Object.prototype.hasOwnProperty.call(raw, 'pinned_models')) {
      reportPinnedSeats(add, raw.pinned_models, models);
    }
  }
  reportConfigShadow({ add, cfgPath, globalConfigPath, models });
}

async function checkDelphiConfigPing(add, options, globalConfigPath) {
  const { configPath, npmLatest } = options;
  // 5. Config ping: parseable, three distinct callable models. A duplicate
  // model here is a review that will BLOCK later — say so now.
  //
  // #684: resolve the SAME way the runner does. A project-local config wins; a
  // machine-level one under XDG_CONFIG_HOME (or ~/.config) is the documented
  // fallback, and a review keeps working on it. Checking only `cwd` reported
  // FAIL on the layout SKILL.md recommends and told the user to copy the example
  // into the project — manufacturing the drifted duplicate #541 warns about.
  //
  // An explicit `configPath` is an ANSWER, not a hint: a caller that names a
  // file means that file, so it disables the fallback. Otherwise a test (or a
  // caller) pinning an absent path silently reads the developer's real global
  // config and reports PASS — the same vacuous-pass shape this batch is fixing.
  const projectCfgPath = configPath
    || path.join(options.projectDir || process.cwd(), '.delphi-config.json');
  const usingGlobalConfig = !configPath
    && !fs.existsSync(projectCfgPath)
    && fs.existsSync(globalConfigPath);
  const cfgPath = usingGlobalConfig ? globalConfigPath : projectCfgPath;
  const cfgLabel = 'Delphi config (.delphi-config.json)';
  reportConfigFile({ add, cfgPath, cfgLabel, usingGlobalConfig, globalConfigPath });

  // 6. Version consistency.
  await checkDelphiVersionConsistency(add, options, npmLatest);


  // 7. DSH native-channel readiness.
  checkDshChannelReadiness(add);

}

async function doctorDelphi(options = {}) {
  const { configPath, npmLatest } = options;
  // #541: the shadow check needs the loader's global fallback path. It is
  // injectable for tests; the default mirrors delphi-config.ts /
  // delphi-external-review.cjs resolution (XDG_CONFIG_HOME honored).
  const globalConfigPath = options.globalConfigPath
    || path.join(process.env.XDG_CONFIG_HOME || path.join(require('os').homedir(), '.config'), 'xp-gate', '.delphi-config.json');
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // 1. Node >= 18: the runner gates on it and exits 1 mid-review otherwise.
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  add(`Node.js >= ${MIN_NODE_MAJOR_VALUE}`, nodeMajor >= MIN_NODE_MAJOR_VALUE ? 'PASS' : 'FAIL',
    `current: ${process.versions.node}`);

  // 2. Qoder agent bindings.
  checkDelphiAgentBindings(add, options);

  // 3. Skill install parity. It also resolves the installed skill dir, which
  // the runner-locate check below needs.
  const installedSkillDir = checkSkillInstallParity(add, options);

  // 4. Runner script locate: the runner must be findable from the places a
  // review actually starts.
  const runnerCandidates = [
    ['package bundle', path.join(PKG_DIR, 'scripts', 'delphi-external-review.cjs')],
    ['project', path.join(process.cwd(), 'scripts', 'delphi-external-review.cjs')],
    ['installed skill', path.join(installedSkillDir, 'scripts', 'delphi-external-review.cjs')],
  ];
  const foundRunner = runnerCandidates.filter(([, p]) => fs.existsSync(p));
  add('delphi-external-review runner', foundRunner.length > 0 ? 'PASS' : 'FAIL',
    foundRunner.length > 0
      ? foundRunner.map(([label, p]) => `${label}: ${p}`).join('; ')
      : 'not found in package bundle, project, or installed skill');

  // 5. Config ping.
  await checkDelphiConfigPing(add, options, globalConfigPath);

  for (const check of checks) {
    const mark = check.status === 'PASS' ? '✓' : check.status === 'SKIP' ? '○' : check.status === 'WARN' ? '⚠' : '✗';
    console.log(`  ${mark} ${check.name}: ${check.detail || check.status}`);
  }
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  console.log('');
  console.log(failed === 0
    ? '  Delphi review chain: healthy.'
    : `  Delphi review chain: ${failed} check(s) FAILED.`);
  return failed === 0 ? 0 : 1;
}

function getCliVersionSafe() {
  try {
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Skills directories that hold the delphi-review skill, including the detected one.
 *
 * #725: `detectPlatform()` returns a single platform, so on a machine carrying
 * both Qoder and OpenCode the OpenCode copy of the skill was never examined —
 * `update-skill` did not refresh it and `doctor` reported PASS anyway. Both were
 * looking at the same one directory. A migration period (user moved between AI
 * tools, both trees still live) is the normal case that produces this, and the
 * frozen copy is exactly what a parity check exists to catch.
 *
 * The original fix still hardcoded the three pre-dsh platforms, so the DSH copy
 * (`~/.dsh/skills/delphi-review`) — which `detectPlatform()` never returns and
 * `PLATFORM_PROFILES` does carry — stayed invisible. Derive the candidates from
 * the profiles so every installed platform is examined.
 *
 * @param {string} detectedDir the platform `detectPlatform()` selected
 * @returns {string[]} directories that actually contain the skill
 */
function otherDeployedSkillDirs(detectedDir) {
  const candidates = [detectedDir];
  for (const platform of detectInstalledPlatforms()) {
    candidates.push(path.join(getSkillsDirs(platform)[0], 'delphi-review'));
  }
  const seen = new Set();
  const found = [];
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) found.push(dir);
  }
  return found;
}

/**
 * A short label for a skills directory: the platform segment, not the full path.
 * Keeps the doctor line readable when two platforms disagree.
 */
function platformTag(skillDir) {
  const parent = path.basename(path.dirname(path.dirname(skillDir)));
  return parent === 'opencode' ? 'opencode' : parent;
}

/**
 * Files in `skillDir` that are missing or differ from the bundle.
 * @returns {string[]} `rel: reason` entries; empty when the copy is clean
 */
/**
 * Files where an installed skill copy differs from the bundle.
 *
 * An unreadable file is reported as `unreadable` rather than skipped: a copy we
 * cannot check is not a copy we can call matching, and silence here would let a
 * permissions problem pass as parity.
 */
/**
 * SHA-256 of a file, or a thrown error naming the path.
 *
 * A digest is used to compare two copies; a read failure must not yield a digest
 * that happens to differ, because "cannot read" and "differs" need different
 * repairs.
 *
 * @param {string} filePath
 * @returns {string}
 */
function fileSha256(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch (err) {
    throw new Error(`cannot hash ${filePath}: ${err.message}`);
  }
  return require('crypto').createHash('sha256').update(content).digest('hex');
}

function collectSkillDrift(skillDir, bundledFiles, bundledSkillDir, sha256) {
  const drifted = [];
  for (const rel of bundledFiles) {
    const installedPath = path.join(skillDir, rel);
    const bundledPath = path.join(bundledSkillDir, rel);
    if (!fs.existsSync(installedPath)) {
      drifted.push(`${rel}: missing`);
      continue;
    }
    try {
      if (sha256(installedPath) !== sha256(bundledPath)) drifted.push(`${rel}: differs`);
    } catch {
      drifted.push(`${rel}: unreadable`);
    }
  }
  return drifted;
}

module.exports = {
  configure,
  doctorDelphi,
  checkDelphiAgentBindings,
  checkSkillInstallParity,
  checkDshChannelReadiness,
  reportDshSelection,
  reportHostedSeats,
  reportPinnedSeats,
  disabledBindingVerdict,
  countNativeAgentFiles,
  resolveAgentTarget,
  inspectAgentBinding,
  delphiModelProblems,
  isSeatUsable,
  checkDelphiVersionConsistency,
  listDshProfileConfigs,
  listBundledSkillFiles,
  reportSkillParity,
  reportConfigFile,
  reportConfigShadow,
  checkDelphiConfigPing,
  getCliVersionSafe,
  otherDeployedSkillDirs,
  platformTag,
  fileSha256,
  collectSkillDrift,
};
