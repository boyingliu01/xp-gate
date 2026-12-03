const fs = require('fs');
const path = require('path');
const { execSync, execFileSync, spawnSync } = require('child_process');
const { exec } = require('child_process');
const util = require('util');
const execAsync = util.promisify(exec);
const sharedPaths = require('./shared-paths.js');
const { detectPlatform, getTemplateDir } = sharedPaths;

// #599: the filesystem roots below are DERIVED FROM process.env.HOME, so they
// must not be captured at require() time. doctor.js is routinely loaded by a
// test run BEFORE that run sets HOME -- doctor.test.js loads detect-deps.js
// (which loads shared-paths.js) in beforeAll, before any test assigns HOME --
// and a require-time capture froze CONFIG_FILE to the REAL home directory. That
// made `doctor` report `Config file: Not found` for fixtures that had in fact
// written the config, and `--fix` returned 1 on a healthy installation.
//
// These are therefore read through the module at each use, not destructured.
const {
  HOME_DIR,
  CONFIG_FILE,
  GLOBAL_HOOKS_DIR,
  GLOBAL_ADAPTERS_DIR,
  PKG_DIR,
  DELPHI_ROLES,
  MIN_DISTINCT_MODELS,
} = require('./doctor-constants.js');
const { checkUpgrade, formatUpgradeMsg, getRemoteVersion, compareVersions } = require('./check-version.js');
const { GATE_CLI_TOOLS, checkCliTool, getToolInstallCmd, checkBash, detectInstalledPlatforms, getSkillsDirs } = require('./detect-deps.js');
// Doctor's tool section is built from the shared audit, so the validity /
// uniqueness / currency rules live in exactly one place (2026-11-23).
const { mapAuditRowsToDoctorChecks, auditGateCliTools } = require('./doctor-tool-checks.js');
// #505: the single source of truth for module resolution order. The hook reads a
// generated shell projection of this same module.
const {
  RESOLUTION_ORDER,
  GATE_RESOLUTION_ORDER,
  ADAPTER_DIR_ORDER,
  GATE_PROBE,
} = require('./hook-module-resolution.js');
const { inspectHookFile } = require('./hook-health.js');
const { parseQuarantine, findPolicyViolations } = require('./flaky.js');

/**
 * Files above this size get a `bash -n` probe in addition to the CRLF scan.
 * Real xp-gate hooks are 40 KB (pre-push) to 190 KB (pre-commit); test fixtures
 * and stubs are a few hundred bytes. 4 KB separates them comfortably.
 */
const PARSE_CHECK_MIN_BYTES = 4096;

/**
 * Upper bound on doctor's version probes (the CLI's own upgrade lookup and the
 * OpenCode plugin's freshness comparison).
 *
 * Both reach the network, and a doctor that waits for a slow registry is worse
 * than one that reports the comparison as incomplete: an `npm view` was measured
 * at ~66 s on a loaded machine, while the answer doctor needs is advisory only.
 * 3 s is the budget the upgrade probe has always used.
 */
const UPGRADE_PROBE_TIMEOUT_MS = 3000;
const {
  diagnoseTuiRegistration, diagnoseInstalledSkills,
  fixTuiRegistration, ensureTuiRegistration, readTuiJson,
} = require('./doctor-tui.js');

// npm package source dir (template hooks/adapters)

/**
 * Read the package version from the installed package.json.
 * @returns {string|null}
 */
function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
    return pkg.version || null;
  } catch {
    return null;
  }
}

/**
 * Signature strings used to verify file ownership.
 *
 * Each must be a STABLE identity anchor -- text that says "this file is xp-gate's
 * <hook>" and does not describe how many gates it runs or what they are called.
 * Descriptive banners rot: `pre-push` was keyed on `'Pre-push Hook — 8 gates:'`,
 * while the hook's actual banner reads `'Pre-push Hook: Gate 10 (Build
 * Integrity) + M/...'`. The two never matched, so `doctor` reported
 * "Missing or not xp-gate" for every healthy installation -- a false alarm that
 * `--fix` could not clear because there was nothing to fix (#854).
 *
 * The same trap sits in the sibling signatures: `pre-commit`'s banner continues
 * " - 12 numbered gates (Gate 0–11)", so a signature that included that span
 * would break the day a gate is added. Anchor before the count, not through it.
 */
const SIGNATURES = {
  'pre-commit': 'OpenCode Quality Gates - Pre-Commit Hook',
  'pre-push': 'Pre-push Hook:',
  'post-merge': 'XP-Gate VERSION sync hook',
  'adapter-common.sh': 'detect_project_lang()'
};

/**
 * Contents that identify an xp-gate hook even when its banner wording changed.
 *
 * The banner is documentation and is expected to be edited; ownership should
 * survive that. These are markers of the hook's actual machinery, which any
 * xp-gate hook carries and no unrelated script would.
 */
const OWNERSHIP_MARKERS = [
  'XP-Gate',
  'xp-gate',
  '_LE_CR', // the #546 line-ending self-check every shipped hook begins with
];

/** Banner prefixes per hook: how a hook announces its own identity. */
const BANNER_SELF_ID = {
  'pre-commit': 'Pre-Commit Hook',
  'pre-push': 'Pre-push Hook',
  'post-merge': 'post-merge',
};

/**
 * Hard timeout for all execSync calls in doctor diagnostics.
 * Prevents hanging subprocesses (e.g., missing CLI tools on Windows)
 * from blocking the entire doctor run.
 * Reduced from 3000ms to 1500ms — Windows cmd.exe spawn is slow;
 * if a tool can't respond in 1.5s it's effectively unavailable.
 */
const EXEC_TIMEOUT_MS = 1500;

/**
 * Global timeout for the entire diagnosis flow.
 * Prevents doctor from running longer than this even if individual
 * checks haven't completed (e.g., network timeouts stacking up).
 */
const GLOBAL_DIAGNOSIS_TIMEOUT_MS = 10000;

/**
 * The surfaces a full diagnosis reports, as patterns over REAL check names.
 *
 * #777: the timeout notice used to name a hardcoded list
 * (`['Hooks', 'Adapters', 'Skills', 'Gate env', 'OpenCode TUI']`) and NONE of those is
 * a check name. `Hooks` is a LABEL handed to `checkSingleHook`, the adapters check is
 * recorded as `Adapters directory`, and `Gate env` / `OpenCode TUI` appear nowhere. A
 * name that is never in `reported` is always "pending", so the notice named all five
 * every time -- including in the same output where `✓ Adapters directory: 24 file(s)`
 * and twelve `✓ Skill: ...` lines had just succeeded.
 *
 * Patterns rather than a literal list because half these checks are named at runtime:
 * the hook checks are `pre-commit` / `pre-push` / ..., and skills are
 * `Skill: <name>` per installed skill. A literal list cannot cover them and would
 * drift again the next time one is added.
 *
 * When a new check starts reporting a surface nobody listed here, the omission shows
 * up as that surface never being named as pending -- which is the quiet direction. The
 * loud direction (naming a surface that DID report) is what was broken, and patterns
 * make that impossible.
 */
const REPORTED_SURFACE_PATTERNS = [
  /^pre-commit$/, /^pre-push$/, /^post-merge$/, /^post-commit$/,
  /^Adapters directory$/,
  /^Skill: /,
  /^Gate scripts$/,
  /^TUI registration$/,
];

/**
 * Merge a timed-out partial diagnosis into one honest verdict (#629).
 *
 * `doctor`'s global timeout (#348) exists so the command never hangs, but the
 * original handler threw away the entire `diagnoseAsync()` result and substituted
 * a single placeholder check. Against an identical healthy install that made the
 * SAME command print "All checks passed" or "Timed out after 10s" depending on
 * machine load, and a timed-out run reported 0 installed skills — doctor giving
 * LESS information the LONGER it runs is the opposite of a diagnostic.
 *
 * Keeps every completed check, adds ONE Diagnosis notice naming what did not
 * report, and never lets a partial run read as clean (#495).
 *
 * @param {{checks?: Array, issues?: number}} partial checks finished before the deadline
 * @param {string[]} pending names of surfaces that did not report in time
 */
function mergeTimedOutDiagnosis(partial, pending) {
  const completed = (partial && Array.isArray(partial.checks)) ? partial.checks : [];
  const inherited = (partial && Number.isFinite(partial.issues)) ? partial.issues : 0;
  // #777: drop anything the run DID report, whatever the caller passed. The caller is
  // the only place that knows what it expected, but only this function knows what
  // actually arrived -- and naming a completed check as pending is the defect, so the
  // filter belongs on the side that has the evidence.
  const reportedNames = completed.map((c) => c && c.name).filter(Boolean);
  const pendingNames = (Array.isArray(pending) ? pending.filter(Boolean) : [])
    .filter((name) => !reportedNames.includes(name))
    // A surface is satisfied when ANY reported name carries it as a word-boundary
    // prefix, in either direction. `Adapters` is satisfied by `Adapters directory`
    // (the reported name is longer), and `Skill: delphi-review` satisfies `Skills`
    // through its `Skill` stem. Matching whole strings was the original bug in a
    // different shape: the label and the check name differ, and an exact test can
    // never reconcile them.
    .filter((name) => {
      // Strip a trailing plural `s` as well: `Skills` (the label) against `Skill: x`
      // (the check) differ by one letter, and that one letter is why the pair never
      // matched.
      const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/s$/, '');
      return !reportedNames.some((reported) => {
        const other = reported.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/s$/, '');
        return other.startsWith(stem) || stem.startsWith(other);
      });
    });
  const detail = pendingNames.length > 0
    ? `Timed out after ${GLOBAL_DIAGNOSIS_TIMEOUT_MS / 1000}s — did not report in time: ${pendingNames.join(', ')}`
    : `Timed out after ${GLOBAL_DIAGNOSIS_TIMEOUT_MS / 1000}s — some checks incomplete`;
  return {
    checks: [...completed, { name: 'Diagnosis', status: 'WARN', detail }],
    // A partial run is never clean, and a real issue count is never reset.
    issues: Math.max(inherited, 1),
    timedOut: true,
    completedCheckCount: completed.length,
  };
}

/**
 * Fixed attribution text for the WorkBuddy-desktop sandbox restriction (#525).
 *
 * In a WorkBuddy desktop session, a node process's *synchronous* child-process
 * calls (spawnSync/execSync) always fail with EBUSY, while async spawn works;
 * external terminals, CI and git hook chains are unaffected. The interception
 * layer belongs to the host application, not to xp-gate or any antivirus, so
 * the only correct response is to name it and point at the working channels.
 */
const EBUSY_ATTRIBUTION = 'sync spawn blocked by host sandbox (EBUSY) -- likely WorkBuddy desktop session; '
  + 'use async child_process.spawn in-session, verify via CI / external terminal / git hook chain. '
  + 'NOT a code or antivirus problem.';

/**
 * Execute a command with a hard timeout using async exec.
 * Returns { stdout, stderr } on success, null on failure/timeout.
 */
/**
 * Dedup scope: one attribution line per *diagnosis* is a diagnosis; one per
 * check is noise. `diagnoseAsync` resets this, so a long-lived host process
 * (or a --fix pre/post double run) still attributes each report round (#525 R1).
 */
let ebusyAttributionShown = false;

/**
 * Shared EBUSY attribution printer for BOTH spawn families (#525 R1).
 *
 * Note the asymmetry the platform sandbox exhibits: synchronous child-process
 * calls (execSync/spawnSync) always fail with EBUSY in a WorkBuddy session,
 * while async spawn/exec currently pass. The sync call sites below are where
 * the false reds actually come from; the async branch in execWithTimeout is
 * kept as a defense-in-depth no-op today -- if the sandbox ever widens its
 * interception, the attribution is already wired.
 */
function noteSandboxAttribution(err) {
  if (err && err.code === 'EBUSY' && !ebusyAttributionShown) {
    ebusyAttributionShown = true;
    console.error(`  ⚠ ${EBUSY_ATTRIBUTION}`);
  }
}

async function execWithTimeout(cmd, opts = {}) {
  // Win32 false-negative guard. Under cmd.exe (exec's shell), a spawned probe
  // can exit 0 while its stdout never reaches us — measured on this machine:
  // `node --version` returns exit 0 with an EMPTY stream when many spawns are
  // in flight at once (doctor's parallel fan-out), while the same command
  // standalone prints fine in ~300ms. The old code read that empty stream as
  // "Not found" and red-flagged Node/Git/hooksPath. A version/config probe is
  // idempotent, so quiet retries distinguish the lost stream from a tool that
  // genuinely fails. Contract: every caller here runs an IDEMPOTENT probe
  // (`--version`, `config --get`, `rev-parse`) — a future side-effecting call
  // site must pass { attempts: 1 } to opt out of the retry below. The option
  // is consumed here and never forwarded to exec.
  // Scope note: only the exit-0-with-empty-stream shape is retried. A probe
  // that exits non-zero is a REAL failure verdict (cmd.exe reports a missing
  // tool as exit 1 + "'x' is not recognized"), and re-running it would only
  // burn time, so that path still returns null immediately.
  const { attempts, ...execOpts } = opts;
  const maxAttempts = process.platform === 'win32' ? (attempts || WINDOWS_EXEC_ATTEMPTS) : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        ...execOpts,
        timeout: execOpts.timeout || EXEC_TIMEOUT_MS,
      });
      if (!stdout.trim() && !stderr.trim()) {
        // Exit-0-but-empty: nothing usable came back. Retry while attempts
        // remain; report null once they are exhausted, so every caller's
        // existing null check ("probe produced nothing") applies — an empty
        // non-null result would read as a present tool with no version.
        if (attempt + 1 < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, EXEC_RETRY_DELAY_MS));
          continue;
        }
        return null;
      }
      return { stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (err) {
      // #525: a bare null here reads as "tool missing" and has already cost a
      // misdiagnosis round. Name the sandbox once when it is the sandbox.
      noteSandboxAttribution(err);
      return null;
    }
  }
  // Exhausted all attempts with exit-0-but-empty streams: report null so every
  // caller's existing null check ("probe produced nothing usable") applies —
  // an empty non-null result would read as a present tool with no version.
  return null;
}

/**
 * Probe whether synchronous child-process creation works in this process (#525).
 *
 * @param {Array<{name: string, status: string, detail: string}>} checks — mutated
 * @returns {number} always 0, for assertion convenience in tests only — callers
 *   MUST ignore it: a sandbox WARN is environmental, never an issue count.
 *   (`formatDoctorJson` likewise excludes this check from missing_tools.)
 */
function checkSpawnCapability(checks) {
  let result;
  try {
    result = spawnSync(process.execPath, ['--version'], {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    checks.push({ name: 'Spawn capability', status: 'SKIP', detail: `probe could not run: ${err.message}` });
    return 0;
  }
  if (!result.error) {
    checks.push({
      name: 'Spawn capability',
      status: 'PASS',
      detail: `sync spawn OK (node ${(result.stdout || '').trim() || 'unknown'})`,
    });
    return 0;
  }
  if (result.error.code === 'EBUSY') {
    checks.push({ name: 'Spawn capability', status: 'WARN', detail: EBUSY_ATTRIBUTION });
    // Context for the rest of the report (#525 R1): the sandbox hits every
    // sync spawn, so sibling FAIL entries ("Not found" et al) may share this
    // cause instead of being real machine problems.
    console.error('  ⚠ Other FAIL/WARN entries in this report may share this cause (they run sync spawns too).');
    return 0;
  }
  checks.push({ name: 'Spawn capability', status: 'SKIP', detail: `probe error: ${result.error.code || result.error.message}` });
  return 0;
}

/**
 * Read a hook file's text, or null when it is absent or unreadable.
 *
 * Returning null rather than throwing keeps the caller's decision in one place:
 * absence is a FAIL, not an exception.
 *
 * @param {string} hookPath
 * @returns {string|null}
 */
function readHookContent(hookPath) {
  try {
    return fs.readFileSync(hookPath, 'utf8');
  } catch {
    return null;
  }
}

function isXpGateFile(filePath, signature) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.includes(signature);
  } catch {
    return false;
  }
}

/**
 * The table of hook-ownership signatures, exposed so tests can assert the
 * invariant that keeps #854 from recurring: no signature may embed a count.
 *
 * @returns {Record<string, string>}
 */
function getHookSignatures() {
  return { ...SIGNATURES };
}

/**
 * Decide whether `content` is xp-gate's hook for `hookName`.
 *
 * Two things are checked, in order:
 *
 * 1. The hook's own signature, so a pre-commit file cannot satisfy pre-push.
 * 2. A banner-independent ownership marker, but only when the file ALSO announces
 *    itself as this hook (`BANNER_SELF_ID`) and carries xp-gate machinery.
 *
 * The second exists because keying on a descriptive banner is what rotted: the
 * banner is documentation and gets edited, while the check quietly turned every
 * healthy install into "Missing or not xp-gate". Requiring a self-announcement is
 * what keeps the looser test honest -- merely MENTIONING a hook name is not
 * enough, and it has to be: `githooks/pre-commit` refers to `pre-push` twice in
 * its comments, so a bare `content.includes(hookName)` accepted the wrong file.
 *
 * @param {string} hookName
 * @param {string} content
 * @returns {boolean}
 */
function isXpGateHookContent(hookName, content) {
  if (typeof content !== 'string' || content.length === 0) return false;
  const signature = SIGNATURES[hookName];
  if (!signature) return false;
  if (content.includes(signature)) return true;
  const announcesItself = BANNER_SELF_ID[hookName];
  if (!announcesItself || !content.includes(announcesItself)) return false;
  return OWNERSHIP_MARKERS.some((marker) => content.includes(marker));
}

function getConfig() {
  if (!fs.existsSync(CONFIG_FILE())) return null;
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'));
  } catch {
    return 'corrupt';
  }
}

/**
 * Persist the config, or fail loudly with the path.
 *
 * Every fix path in this file ends here, so a silent failure would report a repair
 * that was never written.
 */
function saveConfig(config) {
  const target = CONFIG_FILE();
  try {
    fs.writeFileSync(target, JSON.stringify(config, null, 2));
  } catch (err) {
    throw new Error(`cannot save config to ${target}: ${err.message}`);
  }
}

async function getGitDir() {
  try {
    const result = await execWithTimeout('git rev-parse --git-dir');
    return result ? result.stdout : null;
  } catch {
    return null;
  }
}

/**
 * Synchronous version for --fix code path (runs before async diagnosis).
 * Always includes a 3-second timeout.
 */
function getGitDirSync() {
  try {
    return execSync('git rev-parse --git-dir', {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    noteSandboxAttribution(err); // a sync-spawn EBUSY here reads as "not a git repo" otherwise (#525)
    return null;
  }
}

async function getCurrentHooksPath() {
  const result = await execWithTimeout('git config --global core.hooksPath', {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  return result ? result.stdout : null;
}

/**
 * Synchronous version for --fix code path (runs before async diagnosis).
 * Always includes a 3-second timeout.
 */
function getCurrentHooksPathSync() {
  try {
    return execSync('git config --global core.hooksPath', {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    noteSandboxAttribution(err); // a sync-spawn EBUSY here reads as "hooksPath not set" otherwise (#525)
    return null;
  }
}

/**
 * Check environment dependencies — runs all checks IN PARALLEL.
 * @param {Array} checks — mutated with results
 * @returns {Promise<boolean>} all ok
 */
async function checkEnv(checks) {
  const envChecks = [
    { name: 'Node.js', cmd: 'node --version' },
    { name: 'Git', cmd: 'git --version' }
  ];

  const results = await Promise.allSettled(
    envChecks.map(async (env) => {
      const result = await execWithTimeout(env.cmd, { stdio: ['ignore', 'pipe', 'pipe'] });
      return { name: env.name, result };
    })
  );

  let allOk = true;
  for (const entry of envChecks) {
    const settled = results.find(r => r.value && r.value.name === entry.name);
    const version = settled && settled.value && settled.value.result
      ? settled.value.result.stdout.split('\n')[0]
      : null;
    if (version) {
      checks.push({ name: `Environment: ${entry.name}`, status: 'PASS', detail: version });
    } else {
      checks.push({ name: `Environment: ${entry.name}`, status: 'FAIL', detail: 'Not found' });
      allOk = false;
    }
  }

  // Bash check uses checkBash() for robust cross-platform detection
  // (handles Windows Git Bash at common install paths)
  const bashResult = checkBash();
  if (bashResult.ok) {
    const versionStr = bashResult.version
      ? `GNU bash, version ${bashResult.version} (${bashResult.path})`
      : `bash found at ${bashResult.path}`;
    checks.push({ name: 'Environment: Bash', status: 'PASS', detail: versionStr });
  } else {
    checks.push({ name: 'Environment: Bash', status: 'FAIL', detail: 'Not found' });
    allOk = false;
  }

  return allOk;
}

/**
 * Validate config file exists, is parseable, and has a known mode.
 * Returns { config: object|null, checks: Array, issues: number }
 * When config is unrecoverable, returns null to stop further checks.
 */
function checkConfig() {
  const config = getConfig();
  if (config === null) {
    return { config: null, checks: [{ name: 'Config file', status: 'FAIL', detail: 'Not found' }], issues: 1 };
  }
  if (config === 'corrupt') {
    return { config: null, checks: [{ name: 'Config file', status: 'FAIL', detail: 'Corrupt JSON' }], issues: 1 };
  }
  if (config.mode !== 'local' && config.mode !== 'global') {
    return { config: null, checks: [
      { name: 'Config file', status: 'PASS', detail: CONFIG_FILE() },
      { name: 'Install mode', status: 'FAIL', detail: `Unknown: ${config.mode}` }
    ], issues: 1 };
  }
  return { config, checks: [
    { name: 'Config file', status: 'PASS', detail: CONFIG_FILE() },
    { name: 'Install mode', status: 'PASS', detail: config.mode }
  ], issues: 0 };
}

async function checkLocalHooks(checks) {
  let issues = 0;
  const gitDir = await getGitDir();
  if (!gitDir) {
    checks.push({ name: 'Git repository', status: 'FAIL', detail: 'Not in a git repo' });
    return 1;
  }
  const hooksDir = path.join(gitDir, 'hooks');
  issues += checkSingleHook(hooksDir, 'pre-commit', SIGNATURES['pre-commit'], 'Hooks', checks);
  issues += checkSingleHook(hooksDir, 'pre-push', SIGNATURES['pre-push'], 'Hooks', checks);
  issues += checkSingleHook(hooksDir, 'post-merge', SIGNATURES['post-merge'], 'Hooks', checks);
  return issues;
}

async function checkGlobalHooks(checks) {
  let issues = 0;
  issues += checkSingleHook(GLOBAL_HOOKS_DIR(), 'pre-commit', SIGNATURES['pre-commit'], 'Global hooks', checks);
  issues += checkSingleHook(GLOBAL_HOOKS_DIR(), 'pre-push', SIGNATURES['pre-push'], 'Global hooks', checks);
  issues += checkSingleHook(GLOBAL_HOOKS_DIR(), 'post-merge', SIGNATURES['post-merge'], 'Global hooks', checks);

  const hooksPath = await getCurrentHooksPath();
  if (hooksPath === null || hooksPath === '') {
    checks.push({ name: 'Git core.hooksPath', status: 'FAIL', detail: 'Not set' });
    issues++;
  } else if (!pathsEquivalent(hooksPath, GLOBAL_HOOKS_DIR())) {
    checks.push({ name: 'Git core.hooksPath', status: 'FAIL', detail: `Expected ${GLOBAL_HOOKS_DIR()}, got ${hooksPath}` });
    issues++;
  } else {
    checks.push({ name: 'Git core.hooksPath', status: 'PASS', detail: GLOBAL_HOOKS_DIR() });
  }
  return issues;
}

/**
 * Compare two paths that must denote the same directory.
 *
 * `git config` echoes core.hooksPath with forward slashes on Windows while
 * path.join builds GLOBAL_HOOKS_DIR with backslashes, and drive letters come
 * back lower-cased depending on who wrote them. A byte comparison therefore
 * reported every correctly configured Windows machine as broken, and --fix
 * could never clear it because the value it wrote read back differently (#496).
 */
function pathsEquivalent(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const normalize = (p) => {
    let s = p.replace(/[\\/]+/g, '/');
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s.replace(/^([A-Za-z]):/, (m, drive) => `${drive.toUpperCase()}:`);
  };
  return normalize(a) === normalize(b);
}

/**
 * Hook files eligible for repo-vs-installed drift comparison. Only hooks that
 * exist on both sides are compared, so a repo without post-merge is not flagged.
 * The lib/ shared libraries (sourced by pre-commit at runtime) are covered
 * separately by diagnoseHookDrift/syncGlobalHooksFromRepo (#488).
 *
 * Selected by name from the deploy manifest rather than retyped (REQ-DEPLOY-001):
 * post-commit and hook-module-resolution.sh are deliberately excluded — the
 * former is written only at install time, the latter is generated on both sides
 * from the same source, so comparing them reports drift that does not exist.
 */
const DRIFT_EXCLUDED_HOOKS = new Set(['post-commit', 'hook-module-resolution.sh']);
const DRIFT_COMPARED_HOOKS = require('./deploy-manifest.js').HOOK_FILES.filter(
  h => !DRIFT_EXCLUDED_HOOKS.has(h),
);

/**
 * Classify the contents of an installed hooks directory (#664).
 *
 * `setup-global` sets `core.hooksPath` GLOBALLY, so this directory governs every
 * repository on the machine — and any tool that installs hooks by asking git where
 * hooks live writes into it. `git lfs install` is the one that actually does this;
 * the measured result was four entries xp-gate never installs appearing beside its
 * own hooks. Nothing reported them, so the user had no way to learn their global
 * install had acquired foreign hooks.
 *
 * Returns:
 *   owned   — hook names xp-gate installs (the drift-compared set)
 *   support — xp-gate's own non-hook support entries (lib/, generated scripts)
 *   foreign — [{ name, source }] for everything else; `source` is 'git-lfs' when
 *             the file's content proves it, otherwise null. Guessing a source we
 *             cannot prove would send the user to the wrong tool.
 */
function classifyHooksDir(hooksDir) {
  const result = { owned: [], support: [], foreign: [] };
  let entries;
  try {
    entries = fs.readdirSync(hooksDir, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    const name = entry.name;
    if (entry.isDirectory()) {
      // lib/ is xp-gate's shared-library directory; any other subdirectory belongs
      // to somebody else and is reported as foreign for the same reason a file is.
      if (name === 'lib') {
        result.support.push(name);
      } else {
        result.foreign.push({ name, source: null });
      }
      continue;
    }
    if (DRIFT_COMPARED_HOOKS.includes(name)) {
      result.owned.push(name);
      continue;
    }
    if (name.endsWith('.sh')) {
      // Generated support scripts shipped beside the hooks (#505).
      result.support.push(name);
      continue;
    }
    result.foreign.push({ name, source: gitLfsHookSource(path.join(hooksDir, name)) });
  }
  return result;
}

/**
 * 'git-lfs' when the file is a git-lfs hook, else null.
 *
 * Detected from content rather than filename: git-lfs installs several hook names
 * and which ones depends on its version, so a name list would silently miss newer
 * ones. The `git lfs <hook>` invocation is the signature.
 */
function gitLfsHookSource(filePath) {
  let body;
  try {
    body = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  return /\bgit\s+lfs\b/.test(body) ? 'git-lfs' : null;
}

/**
 * Non-hook files that must sit beside the installed hooks.
 *
 * These are not Git entry points, so they are not in DRIFT_COMPARED_HOOKS, but
 * the hooks source them and die without them:
 *   - hook-module-resolution.sh (#505): pre-commit aborts FATAL when the module
 *     resolution order is missing. It is generated from lib/hook-module-resolution.js.
 *   - gate-driver.sh and gate-entries/*.sh (#798): pre-commit now loads its gate
 *     chain from the driver, so an installed copy without them aborts with
 *     "FATAL: could not load gate-driver.sh" and NO commit can land at all.
 *
 * The #798 entries are DERIVED from the deploy manifest, not listed here. A
 * hand-maintained list is precisely how this drifted: the driver and its entries
 * were added to HOOK_FILES/MODULE_FILES and to the mirror check, but this module
 * kept its own one-element list, so `doctor --sync-hooks` reported success while
 * leaving the installed copy unable to run a single gate. Deriving removes the
 * second declaration of the same fact.
 */
const HOOK_SUPPORT_FILES = [
  'hook-module-resolution.sh',
  // #798: the driver and its gate entries are support files, so they are
  // refreshed unconditionally like the hooks themselves.
  // Derived from the deploy manifest so this list cannot fall behind it.
  //
  // `lib/` is deliberately EXCLUDED even though the driver sources it: the lib/
  // branch below carries the #488 refusal, which refuses to overwrite a shared
  // library that holds machine-only lines. Listing lib/* here made that guard
  // unreachable -- the unconditional copy in this loop ran first, `refused` stayed
  // empty, and a sync silently destroyed local hardening. Two writers for one
  // file, and the less careful one won.
  ...require('./deploy-manifest.js').MODULE_FILES.filter(
    (rel) => rel === 'gate-driver.sh' || rel.startsWith('gate-entries/'),
  ),
];

/**
 * Compare the hooks that actually execute (the installed copy under
 * core.hooksPath) against the repository's source-of-truth `githooks/` (#451).
 *
 * Editing `githooks/pre-commit` in a repo has no local effect when
 * `core.hooksPath` points at an installed copy, and nothing used to report how
 * far the two had diverged or in which direction. A stale installed copy makes
 * the local gate *looser* than the repo (silent under-enforcement); a newer one
 * makes it *stricter* (spurious local failures). Both need to be visible.
 *
 * Direction uses mtime, which is the only ordering signal available without a
 * shared version marker. It is reported as a hint, not as proof of content order.
 *
 * @param {{repoRoot?: string, repoHooks?: string, installedHooks?: string}} [ctx]
 * @returns {{checks: Array<{name: string, status: string, detail: string}>, issues: number}}
 */
/**
 * Compare each tracked hook against its installed copy.
 *
 * The DIRECTION of the drift is reported, not just the fact: "githooks/ is newer"
 * means sync, "installed is newer" means the installed copy has work the repo does
 * not. Telling an operator which way it went is the difference between a fix and a
 * guess.
 *
 * @param {string} repoHooks
 * @param {string} installedHooks
 * @param {Array} checks appended to
 * @returns {number} issues found
 */
function compareHookCopies(repoHooks, installedHooks, checks) {
  let issues = 0;
  for (const name of DRIFT_COMPARED_HOOKS) {
    const repoFile = path.join(repoHooks, name);
    const installedFile = path.join(installedHooks, name);
    if (!fs.existsSync(repoFile) || !fs.existsSync(installedFile)) continue;

    const label = `Hook drift: ${name}`;
    let repoStat;
    let installedStat;
    try {
      repoStat = fs.statSync(repoFile);
      installedStat = fs.statSync(installedFile);
    } catch {
      continue;
    }

    if (filesAreIdentical(repoFile, installedFile)) {
      checks.push({ name: label, status: 'PASS', detail: 'Installed copy matches githooks/' });
      continue;
    }

    const direction = installedStat.mtimeMs > repoStat.mtimeMs
      ? 'installed copy is newer than githooks/'
      : 'githooks/ is newer than the installed copy (installed copy is older)';
    checks.push({
      name: label,
      status: 'FAIL',
      detail: `${direction} — local commits run githooks/${name} only after syncing`,
    });
    issues++;
  }
  return issues;
}

/**
 * Compare the shared `lib/` copies that pre-commit sources at runtime.
 *
 * A missing or stale installed `lib/` breaks the hook ENTIRELY after a sync (#488),
 * which is why these are compared separately from the hook files themselves.
 *
 * @param {string} repoHooks
 * @param {string} installedHooks
 * @param {Array} checks appended to
 * @returns {number} issues found
 */
function compareLibCopies(repoHooks, installedHooks, checks) {
  const repoLib = path.join(repoHooks, 'lib');
  const installedLib = path.join(installedHooks, 'lib');
  if (!fs.existsSync(repoLib) || !fs.statSync(repoLib).isDirectory()) return 0;

  let issues = 0;
  let libEntries = [];
  try {
    libEntries = fs.readdirSync(repoLib, { withFileTypes: true });
  } catch {
    libEntries = [];
  }
  for (const entry of libEntries) {
    if (!entry.isFile()) continue;
    const rel = `lib/${entry.name}`;
    const repoFile = path.join(repoLib, entry.name);
    const installedFile = path.join(installedLib, entry.name);
    const label = `Hook drift: ${rel}`;
    if (!fs.existsSync(installedFile)) {
      checks.push({
        name: label,
        status: 'FAIL',
        detail: 'installed lib/ copy is missing (hooks source lib/ at runtime)',
      });
      issues++;
    } else if (!filesAreIdentical(repoFile, installedFile)) {
      checks.push({
        name: label,
        status: 'FAIL',
        detail: 'installed lib/ copy differs from githooks/lib/',
      });
      issues++;
    } else {
      checks.push({ name: label, status: 'PASS', detail: 'Installed copy matches githooks/' });
    }
  }
  return issues;
}

function diagnoseHookDrift(ctx = {}) {
  const checks = [];
  let issues = 0;

  // XP_GATE_REPO_ROOT lets a caller (or a test) name the canonical repo
  // explicitly instead of inferring it from the process cwd.
  const repoRoot = ctx.repoRoot || process.env.XP_GATE_REPO_ROOT || process.cwd();
  const repoHooks = ctx.repoHooks || path.join(repoRoot, 'githooks');
  const installedHooks = ctx.installedHooks || GLOBAL_HOOKS_DIR();

  // Nothing to compare when the project carries no canonical *hook* source, or
  // when no global copy exists at all. Both must stay completely silent.
  //
  // A `githooks/` directory holding only `adapters/` is NOT a hook source of
  // truth -- consumer projects get that layout from `xp-gate init`, and the
  // adapters there are unrelated to which hook file executes.
  if (!hasCanonicalHooks(repoHooks) || !fs.existsSync(installedHooks)) {
    return { checks, issues };
  }

  issues += compareHookCopies(repoHooks, installedHooks, checks);
  issues += compareLibCopies(repoHooks, installedHooks, checks);

  return { checks, issues };
}

/** Compare two files by content length first, then by bytes. */
function filesAreIdentical(fileA, fileB) {
  try {
    const a = fs.readFileSync(fileA);
    const b = fs.readFileSync(fileB);
    return a.length === b.length && a.equals(b);
  } catch {
    return false;
  }
}

/**
 * Does this directory actually hold canonical hook source?
 *
 * Requires at least one of the compared hook files to exist. A directory with
 * only `adapters/` (what `xp-gate init` writes into consumer projects) does not
 * qualify: there is no hook there to be the source of truth.
 *
 * @param {string} repoHooks
 * @returns {boolean}
 */
function hasCanonicalHooks(repoHooks) {
  if (!fs.existsSync(repoHooks)) return false;
  return DRIFT_COMPARED_HOOKS.some((name) => fs.existsSync(path.join(repoHooks, name)));
}

/**
 * Module names installed where the hook will look for them.
 *
 * pre-commit resolves an adapter flat first (`adapters/typescript.sh`) and only
 * then nested (`adapters/adapters/typescript.sh`), so the file that executes is
 * whichever of those two exists -- and only that one. Comparing the other copy
 * would report drift in a file git never runs.
 *
 * @param {string} installedAdapterDir
 * @returns {Array<{name: string, file: string}>}
 */
function listExecutedModules(installedAdapterDir) {
  const found = [];
  const seen = new Set();

  // #505: the tier order is DATA, not a second implementation. The hook reads a
  // generated shell projection of the same module; both reference
  // RESOLUTION_ORDER, so "which copy executes" has one answer. Previously this
  // function re-derived the order by hand and a parity test was the only thing
  // keeping it honest.
  //
  // Tiers are walked in order; a name is reported once, from the first tier that
  // resolves it — matching the hook, which stops at the first existing file.
  for (const tier of RESOLUTION_ORDER) {
    // Only the two ADAPTER_DIR-rooted tiers describe the installed adapter dir.
    if (tier.base !== 'ADAPTER_DIR') continue;
    // `{name}.sh` (flat) -> the dir itself; `adapters/{name}.sh` -> <dir>/adapters.
    const dir = tier.template.includes('/')
      ? path.join(installedAdapterDir, tier.template.split('/{name}.sh')[0])
      : installedAdapterDir;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.sh')) continue;
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      found.push({ name: entry.name, file: path.join(dir, entry.name) });
    }
  }

  return found;
}

/**
 * Where the repository keeps the source of truth for one executed module.
 *
 * Mirrors the installer's own split: `adapter-common.sh` and `gate-*.sh` are
 * copied from the githooks root, language adapters from `githooks/adapters/`.
 *
 * @param {string} repoHooks
 * @param {string} name
 * @returns {string|null}
 */
function repoModuleSource(repoHooks, name) {
  const rootLevel = name === 'adapter-common.sh' || /^gate-.+\.sh$/.test(name);
  const candidates = rootLevel
    ? [path.join(repoHooks, name)]
    : [path.join(repoHooks, 'adapters', name), path.join(repoHooks, name)];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Which lines each side carries that the other does not.
 *
 * Content equality alone cannot tell a plain stale copy from a bidirectional
 * divergence, and the difference decides whether overwriting is safe: a stale
 * copy is a subset of the repo, while a machine-hardened copy holds lines the
 * repo has never had. Blank/indentation noise is folded away so a reformatted
 * file does not read as divergence.
 *
 * @param {string} repoText
 * @param {string} installedText
 * @returns {{repoOnly: number, installedOnly: number}}
 */
function contentDelta(repoText, installedText) {
  const lineSet = (text) => new Set(
    text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  );
  const repo = lineSet(repoText);
  const installed = lineSet(installedText);
  let repoOnly = 0;
  let installedOnly = 0;
  for (const line of repo) if (!installed.has(line)) repoOnly++;
  for (const line of installed) if (!repo.has(line)) installedOnly++;
  return { repoOnly, installedOnly };
}

/**
 * Read two files as text, returning null when either side is unreadable.
 */
function readPair(repoFile, installedFile) {
  try {
    return { repoText: fs.readFileSync(repoFile, 'utf8'), installedText: fs.readFileSync(installedFile, 'utf8') };
  } catch {
    return null;
  }
}

/**
 * Compare the gate modules that actually execute against the repository's
 * `githooks/` source (#495).
 *
 * `checkAdapters` only proves a gate script is *present*, and the hook drift
 * check stops at the hook files plus `lib/`. The modules pre-commit sources for
 * Gates 3/4/7/8/9/10 live in the global adapters directory, so a repo fix to
 * `githooks/gate-8.sh` was invisible here and inert locally at the same time --
 * which is why #493 stayed unfixed for so long.
 *
 * @param {{repoRoot?: string, repoHooks?: string, installedAdapters?: string}} [ctx]
 * @returns {{checks: Array<{name: string, status: string, detail: string}>, issues: number}}
 */
/**
 * Audit ledger health (P0): surface gate-telemetry anomalies so `doctor` warns
 * before they silently poison per-commit analysis. Mirrors gate-audit.ts's
 * computeAnomalies (kept in sync deliberately — doctor is CommonJS and cannot
 * import the .ts module). Grandfathers everything before AUDIT_LEDGER_SINCE;
 * only NEW implausible durations or unattributed commits count as issues.
 */
/** The npm registry probe is a network call; it gets 8 s before being skipped. */
const NPM_PROBE_TIMEOUT_MS = 8000;

/** The runner gates on this; below it, a review exits 1 mid-run. */
const MIN_NODE_MAJOR = 18;

/** Windows reports a missing tool as exit 1, so a retry separates a real failure
 * from a transient one. */
const WINDOWS_EXEC_ATTEMPTS = 3;
/** Back-off between those attempts (the previous inline value). */
const EXEC_RETRY_DELAY_MS = 50;

/** A tool call longer than this is a measurement artefact, not a real duration. */
const AUDIT_MAX_PLAUSIBLE_HOURS = 6;

const AUDIT_LEDGER_SINCE = '2026-10-30T00:00:00.000Z';
const AUDIT_MAX_PLAUSIBLE_MS = AUDIT_MAX_PLAUSIBLE_HOURS * 60 * 60 * 1000;

function diagnoseAuditLedger(ctx = {}) {
  const repoRoot = ctx.repoRoot || process.cwd();
  const logPath = path.join(repoRoot, '.xp-gate', 'audit.jsonl');

  const loaded = loadAuditEntries(logPath);
  if (loaded.verdict) return { checks: [loaded.verdict], issues: 0 };

  const tally = tallyAuditAnomalies(loaded.entries);
  return { checks: [auditLedgerCheck(tally)], issues: 0 };
}

/**
 * Read the audit ledger, or the SKIP/WARN check that stands in for it.
 *
 * Returns `{ verdict }` when there is nothing to scan, `{ entries }` otherwise --
 * one exit shape per outcome so the caller does not branch on three sentinels.
 *
 * @param {string} logPath
 * @returns {{verdict?: object, entries?: object[]}}
 */
function loadAuditEntries(logPath) {
  const name = 'Audit ledger';
  if (!fs.existsSync(logPath)) {
    return { verdict: { name, status: 'SKIP', detail: 'no .xp-gate/audit.jsonl' } };
  }
  try {
    const entries = fs.readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    return { entries };
  } catch (err) {
    return { verdict: { name, status: 'WARN', detail: `unreadable: ${err.message}` } };
  }
}

/**
 * An implausible duration, or a commit the entry cannot be attributed to.
 *
 * An entry older than the ledger cutoff is skipped: the anomalies this check exists
 * for were introduced by a specific release, and counting everything before it would
 * report the same fixed history forever.
 *
 * @param {object[]} entries
 * @returns {{considered: number, implausible: number, missingCommit: number}}
 */
function tallyAuditAnomalies(entries) {
  const recent = entries.filter((e) => !(typeof e.timestamp === 'string' && e.timestamp < AUDIT_LEDGER_SINCE));
  return {
    considered: recent.length,
    implausible: recent.filter(hasImplausibleDuration).length,
    missingCommit: recent.filter(hasNoCommit).length,
  };
}

/** A duration that is present but negative, non-finite, or absurdly long. */
function hasImplausibleDuration(entry) {
  if (typeof entry.duration_ms !== 'number') return false;
  return !Number.isFinite(entry.duration_ms)
    || entry.duration_ms < 0
    || entry.duration_ms > AUDIT_MAX_PLAUSIBLE_MS;
}

/** An entry that cannot be attributed to a commit. */
function hasNoCommit(entry) {
  return !entry.commit_hash || entry.commit_hash === 'unknown';
}

/**
 * The ledger's verdict.
 *
 * WARN, not FAIL: telemetry integrity is not a blocking gate, but it must be
 * visible. The issue count stays 0 so it never inflates the FAIL tally.
 *
 * @param {{considered: number, implausible: number, missingCommit: number}} tally
 * @returns {object}
 */
function auditLedgerCheck(tally) {
  const name = 'Audit ledger';
  const anomalies = tally.implausible + tally.missingCommit;
  if (anomalies === 0) {
    const noun = tally.considered === 1 ? 'entry' : 'entries';
    return { name, status: 'PASS', detail: `${tally.considered} ${noun} clean since ${AUDIT_LEDGER_SINCE}` };
  }
  const plural = anomalies === 1 ? 'y' : 'ies';
  return {
    name,
    status: 'WARN',
    detail: `${anomalies} anomal${plural} since ${AUDIT_LEDGER_SINCE} `
      + `(${tally.implausible} implausible duration, ${tally.missingCommit} unattributed) — run: xp-gate audit --check`,
  };
}

/**
 * Check the flaky-test quarantine ledger for expired entries (#603).
 *
 * This lives in doctor rather than in the gate path on purpose: an expired
 * quarantine is not a code defect, it is a decision that was never revisited.
 * Nothing fails, everything keeps running, and a test meant to be fixed within
 * two weeks quietly stays disabled for a year. That is exactly the class of drift
 * doctor exists to surface, and exactly the class no gate can block.
 */
function diagnoseFlakyQuarantine(ctx = {}) {
  const checks = [];
  let issues = 0;
  const root = ctx.repoRoot || process.cwd();
  let entries = [];
  try {
    entries = parseQuarantine(path.join(root, '.flaky-quarantine.yaml'));
  } catch {
    return { checks, issues };
  }
  // No ledger is PASS, not SKIP: a project that quarantines nothing is genuinely
  // in good shape, and SKIP would imply the check had not been performed.
  if (entries.length === 0) {
    checks.push({ name: 'Flaky quarantine', status: 'PASS', detail: 'no quarantined tests' });
    return { checks, issues };
  }
  const violations = findPolicyViolations(entries, new Date());
  if (violations.length === 0) {
    checks.push({
      name: 'Flaky quarantine',
      status: 'PASS',
      detail: `${entries.length} quarantined test(s), all within expiry`,
    });
    return { checks, issues };
  }
  issues += violations.length;
  const detail = violations
    .map((v) => `${v.rule}: ${v.entry.test} (owner ${v.entry.owner || 'unassigned'}, expiry ${v.entry.expiry || 'none'})`)
    .join('; ');
  checks.push({ name: 'Flaky quarantine', status: 'WARN', detail });
  return { checks, issues };
}

/**
 * Compare each module the hook ACTUALLY executes against the repo's copy.
 *
 * A module that is not installed has nothing to judge. A module whose executed copy
 * IS the repo's own copy is not drift. Everything else is examined, with three
 * verdicts rather than two:
 *
 *   - identical bytes            -> PASS
 *   - same content, different
 *     line endings/indentation   -> PASS (FAILing on a re-wrap teaches the reader
 *                                  to distrust the check)
 *   - genuinely different        -> FAIL, with the tier hint
 *
 * `executedFor` is filled in because the caller reports shadow copies against it
 * (#500).
 *
 * @param {string} repoHooks
 * @param {string[]} dirs resolution tiers
 * @param {Array} checks appended to
 * @param {Map<string, string|undefined>} executedFor filled in
 * @returns {number} issues found
 */
function compareExecutedModules(repoHooks, dirs, checks, executedFor) {
  let issues = 0;
  for (const name of repoModuleNames(repoHooks)) {
    const source = repoModuleSource(repoHooks, name);
    if (!source) continue;
    const executed = executedModulePath(name, dirs);
    executedFor.set(name, executed);

    if (!executed) continue; // not installed at all: nothing executes, nothing to judge
    if (pathsEquivalent(executed, source)) continue; // the repo's own copy runs

    const label = `${tierFor(executed, dirs).prefix}: ${name}`;
    if (filesAreIdentical(source, executed)) {
      checks.push({ name: label, status: 'PASS', detail: 'Executed copy matches githooks/' });
      continue;
    }

    const texts = readPair(source, executed);
    if (!texts) {
      checks.push({ name: label, status: 'FAIL', detail: 'executed copy could not be read for comparison' });
      issues++;
      continue;
    }
    const { repoOnly, installedOnly } = contentDelta(texts.repoText, texts.installedText);
    // contentDelta folds whitespace and line endings away, so an all-zero delta
    // means the two copies say the same thing differently. Calling that drift
    // would report FAIL while claiming zero unique lines (#495 Round 2).
    if (repoOnly === 0 && installedOnly === 0) {
      checks.push({ name: label, status: 'PASS', detail: 'Same content as githooks/, differing only in line endings or indentation' });
      continue;
    }
    const hint = TIER_HINTS[tierFor(executed, dirs).tier] || '';
    const driftDetail = moduleDriftDetail(texts.repoText, texts.installedText);
    // A re-wrap is not drift: both copies say the same thing, so FAILing (and
    // refusing to sync) over it teaches the reader to distrust the check.
    if (/differ only in formatting/.test(driftDetail)) {
      checks.push({ name: label, status: 'PASS', detail: driftDetail });
      continue;
    }
    checks.push({ name: label, status: 'FAIL', detail: `${driftDetail}${hint}` });
    issues++;
  }
  return issues;
}

function diagnoseModuleDrift(ctx = {}) {
  const checks = [];
  let issues = 0;

  const repoRoot = ctx.repoRoot || process.env.XP_GATE_REPO_ROOT || process.cwd();
  const repoHooks = ctx.repoHooks || path.join(repoRoot, 'githooks');

  // Silent without a canonical repo source to compare against: consumer
  // projects have no `githooks/` root of truth, only what was installed.
  if (!hasCanonicalHooks(repoHooks)) {
    return { checks, issues };
  }

  const dirs = resolveExecutedModuleDirs({
    globalAdapterDir: ctx.globalAdapterDir || ctx.installedAdapters,
    projectGithooks: ctx.projectGithooks || repoHooks,
    scriptDir: ctx.scriptDir,
  });

  // Copies the hook never resolves to, occupying the lookup positions it does
  // resolve through. They are not drift -- nothing executes them -- but they are
  // how #500 reproduces: the next install order shift, or a move to project
  // mode, promotes one silently. Report with the absolute path so the developer
  // can judge; do not count, because no shipped command removes them (#495 R2).

  const executedFor = new Map();
  issues += compareExecutedModules(repoHooks, dirs, checks, executedFor);

  for (const [name, file] of nonExecutedCopies(dirs, executedFor)) {
    checks.push({
      name: `Non-executed copy: ${name}`,
      status: 'WARN',
      detail: `${file} is not executed (the hook resolves this module elsewhere), so it is installer residue and NOT counted as drift; `
        + 'it shadows the tracked file the moment ADAPTER_DIR resolves to its tier (#500). Remove it by hand -- no doctor command deletes installed copies.',
    });
  }

  return { checks, issues };
}

/**
 * Every `.sh` copy the repository knows about that the resolution did NOT pick.
 *
 * @param {ReturnType<typeof resolveExecutedModuleDirs>} dirs
 * @param {Map<string, string|null>} executedFor
 * @returns {Array<[string, string]>}
 */
function nonExecutedCopies(dirs, executedFor) {
  const found = [];
  const seenFiles = new Set();
  const tiers = [
    dirs.globalAdapterDir,
    path.join(dirs.globalAdapterDir, 'adapters'),
    dirs.adapterDir,
    path.join(dirs.adapterDir, 'adapters'),
    dirs.projectGithooks,
    path.join(dirs.projectGithooks, 'adapters'),
    dirs.scriptDir,
    path.join(dirs.scriptDir, 'adapters'),
  ];
  for (const dir of tiers) {
    for (const mod of listExecutedModules(dir)) {
      if (seenFiles.has(path.resolve(mod.file))) continue;
      if (!executedFor.has(mod.name)) continue; // not a module the repo ships
      const executed = executedFor.get(mod.name);
      if (executed && pathsEquivalent(executed, mod.file)) continue;
      if (pathsEquivalent(repoModuleSource(dirs.projectGithooks, mod.name) || '', mod.file)) continue;
      seenFiles.add(path.resolve(mod.file));
      found.push([mod.name, mod.file]);
    }
  }
  return found;
}

/**
 * Split source into comparable tokens, discarding formatting.
 *
 * Whitespace, line breaks and blank lines are dropped so a re-wrapped statement
 * and its one-line original compare equal. Crucially this keeps `x &&` + `y` on
 * two lines equal to `x && y` on one: a line-level set difference reports BOTH
 * of those lines as unique to their side, which is what made every re-wrap look
 * like two-sided drift (#667).
 *
 * @param {string} text
 * @returns {string[]}
 */
function tokenizeForDrift(text) {
  return String(text).split(/\s+/).filter((t) => t.length > 0);
}

/**
 * Token-level delta between two copies: how many tokens each side holds that
 * the other does not.
 *
 * @param {string} repoText
 * @param {string} installedText
 * @returns {{repoOnly: number, installedOnly: number}}
 */
function tokenDelta(repoText, installedText) {
  const repo = tokenizeForDrift(repoText);
  const installed = tokenizeForDrift(installedText);
  const repoSet = new Set(repo);
  const installedSet = new Set(installed);
  let repoOnly = 0;
  let installedOnly = 0;
  for (const t of repoSet) if (!installedSet.has(t)) repoOnly++;
  for (const t of installedSet) if (!repoSet.has(t)) installedOnly++;
  return { repoOnly, installedOnly };
}

/**
 * NO tolerance: any installed-only token blocks the silent sync.
 *
 * A threshold looked tempting (a re-wrap can leave a stray token), but it gets
 * the risk backwards. The case the refusal exists for is precisely a ONE-token
 * hardening -- `return 0` -> `return 1`, the difference between a gate that
 * fails open and one that fails closed. Measured on the real gate modules, a
 * pure re-wrap produces ZERO unique tokens on either side, so the tolerance
 * would have bought nothing and could have destroyed the exact fix it is meant
 * to protect.
 */
const FORMATTING_NOISE_TOKENS = 0;

/**
 * Describe one drifted module by the direction of its drift.
 *
 * Only a module the *repo* is ahead of is safe to overwrite; anything where the
 * installed copy holds its own work needs an explicit decision, because syncing
 * would delete work that exists nowhere else.
 *
 * The question is NOT "are both line counts non-zero" -- every re-wrapped
 * statement satisfies that. It is "does the installed copy hold anything the
 * repo genuinely lacks", which is a token question (#667).
 *
 * @param {string|null} repoText
 * @param {string|null} installedText
 * @returns {string}
 */
function moduleDriftDetail(repoText, installedText) {
  if (typeof repoText !== 'string' || typeof installedText !== 'string') {
    return 'executed copy could not be read for comparison';
  }
  const { repoOnly, installedOnly } = tokenDelta(repoText, installedText);
  if (repoOnly > 0 && installedOnly > FORMATTING_NOISE_TOKENS) {
    return `diverged both ways — githooks/ has ${repoOnly} token(s) the install lacks, `
      + `the install has ${installedOnly} token(s) githooks/ lacks; sync refuses without an explicit decision`;
  }
  if (repoOnly > 0) {
    return `installed copy is stale (${repoOnly} token(s) in githooks/ absent from the install); `
      + 'sync will fast-forward it from githooks/';
  }
  if (installedOnly > 0) {
    return `installed copy is newer than githooks/ (${installedOnly} token(s) absent from the repo)`;
  }
  return 'copies differ only in formatting; content is equivalent';
}

/**
 * Copy the repository's executed gate modules over the installed ones (#495).
 *
 * Deliberately refuses to overwrite a module whose installed copy carries lines
 * the repo does not. That is the machine-only-hardening case (Gate 8's
 * detect-secrets fallback here), and a silent `--fix` destroying it would be
 * worse than the drift it repairs.
 *
 * @param {{repoRoot?: string, repoHooks?: string, installedAdapters?: string, force?: boolean}} [ctx]
 * @returns {{synced: string[], skipped: string[], refused: Array<{name: string, repoOnly: number, installedOnly: number}>, errors: string[], installedAdapters: string}}
 */
/**
 * Sync one gate module to the path that actually executes it.
 *
 * The ORDER of the checks is the substance. A module that is not installed is not
 * this command's business (residue is reported by the diagnosis, never deleted by a
 * sync). A module differing only in formatting is skipped rather than rewritten --
 * copying it would churn the file and change nothing. Only after both does the copy
 * guard run, and a refusal there is a decision about destroying machine-only
 * hardening.
 *
 * @param {{name: string, repoHooks: string, dirs: object, force: boolean,
 *   synced: string[], skipped: string[], refused: Array, errors: string[]}} q
 *   arrays mutated in place
 */
function syncOneModule(q) {
  const { name, repoHooks, dirs, force, synced, skipped, refused, errors } = q;
  const source = repoModuleSource(repoHooks, name);
  if (!source) return;
  const target = executedModulePath(name, dirs);
  if (!target) return; // nothing executes this module

  if (pathsEquivalent(source, target) || filesAreIdentical(source, target)) {
    skipped.push(name);
    return;
  }

  const decision = copyGuardDecision(source, target, force);
  // Formatting-only: nothing to repair, and rewriting the file would churn it.
  if (!decision.refuse && !decision.forced && decision.repoOnly === 0 && decision.installedOnly === 0) {
    skipped.push(name);
    return;
  }
  if (decision.refuse) {
    refused.push({ name, repoOnly: decision.repoOnly, installedOnly: decision.installedOnly, unknown: decision.unknown, target });
    return;
  }

  try {
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
    synced.push(name);
  } catch (err) {
    errors.push(`${name}: ${err.message}`);
  }
}

function syncModulesFromRepo(ctx = {}) {
  const synced = [];
  const skipped = [];
  const refused = [];
  const errors = [];

  // The diagnosis and the repair must agree on which repository they are talking
  // about, or `XP_GATE_REPO_ROOT doctor --sync-hooks` reports drift it never
  // clears (#495 Round 2; the same silent-no-op class #488/#416 outlawed).
  const repoRoot = ctx.repoRoot || process.env.XP_GATE_REPO_ROOT || process.cwd();
  const repoHooks = ctx.repoHooks || path.join(repoRoot, 'githooks');

  if (!hasCanonicalHooks(repoHooks)) {
    errors.push(`no canonical githooks/ source at ${repoHooks} -- nothing was synced`);
    return { synced, skipped, refused, errors, installedAdapters: ctx.installedAdapters || ctx.globalAdapterDir || GLOBAL_ADAPTERS_DIR(), sourceMissing: true };
  }

  // Same resolution the diagnosis used, so a FAIL the diagnosis can produce is a
  // FAIL this repair can clear -- in whichever tier it lives (#495 Round 3; the
  // Round-2 pair diagnosed two tiers and synced one, leaving a permanent exit 1).
  const dirs = resolveExecutedModuleDirs({
    globalAdapterDir: ctx.globalAdapterDir || ctx.installedAdapters,
    projectGithooks: ctx.projectGithooks || repoHooks,
    scriptDir: ctx.scriptDir,
  });
  const installedAdapters = dirs.globalAdapterDir;

  for (const name of repoModuleNames(repoHooks)) {
    syncOneModule({ name, repoHooks, dirs, force: !!ctx.force, synced, skipped, refused, errors });
  }

  return { synced, skipped, refused, errors, installedAdapters, dirs, sourceMissing: false };
}

/**
 * Resolve the directories pre-commit will source its gate modules from, using
 * the same 3-tier order as the hook itself (#495). Without this, doctor's output
 * cannot answer "which copy is running".
 *
 * This is the single resolution model the printout, the drift diagnosis and the
 * repair all read from. Round 2 had a second tier list inside
 * `diagnoseModuleDrift()` that walked the project directory unconditionally and
 * labelled whatever it found "executed" -- but the hook only reaches
 * `$PROJECT_GITHOOKS/adapters/<lang>.sh` (githooks/pre-commit:67-69), never a
 * flat project copy, so that label asserted a direction that was false and
 * produced a FAIL no repair path could clear (#495 Round 3).
 *
 * @param {{globalAdapterDir?: string, installedAdapters?: string, projectGithooks?: string, scriptDir?: string}} [ctx]
 * @returns {{adapterDir: string, gateDir: string, globalAdapterDir: string, projectGithooks: string, scriptDir: string}}
 */
function resolveExecutedModuleDirs(ctx = {}) {
  const globalAdapterDir = ctx.globalAdapterDir || ctx.installedAdapters || GLOBAL_ADAPTERS_DIR();
  const projectGithooks = ctx.projectGithooks || defaultProjectGithooks();
  const scriptDir = ctx.scriptDir || GLOBAL_HOOKS_DIR();

  const has = (dir, file) => fs.existsSync(path.join(dir, file));
  const roots = { adapterDir: scriptDir, globalAdapterDir, projectGithooks, scriptDir };
  const dirFor = (tier) => dirForTierBase(tier.base, roots);

  // Read the cascade from ADAPTER_DIR_ORDER instead of restating it. The order
  // used to be typed here a second time, and when the spec moved to
  // project-first this copy kept answering global-first -- so doctor reported a
  // module surface the hook had already stopped executing. That is the same
  // duplication #505 exists to prevent, one level down.
  let adapterDir = scriptDir;
  for (const tier of ADAPTER_DIR_ORDER) {
    const dir = dirFor(tier);
    if (dir && has(dir, tier.probe)) {
      adapterDir = dir;
      break;
    }
  }

  // Gate scripts: same tier list, probed for the gate sentinel rather than for
  // adapter-common.sh (GATE_RESOLUTION_ORDER's bases mirror ADAPTER_DIR_ORDER's).
  let gateDir = adapterDir;
  if (!has(adapterDir, GATE_PROBE)) {
    for (const tier of ADAPTER_DIR_ORDER) {
      const dir = dirFor(tier);
      if (dir && has(dir, GATE_PROBE)) {
        gateDir = dir;
        break;
      }
    }
  }

  return { adapterDir, gateDir, globalAdapterDir, projectGithooks, scriptDir };
}

/**
 * The repository's `githooks/` as the hook itself derives it -- `git rev-parse
 * --show-toplevel` (githooks/pre-commit:31), not the current directory. Run
 * from a subdirectory, a cwd-based answer finds no `githooks/` and the whole
 * drift surface goes silent (#495 Round 3).
 */
function defaultProjectGithooks() {
  if (process.env.XP_GATE_REPO_ROOT) {
    return path.join(process.env.XP_GATE_REPO_ROOT, 'githooks');
  }
  try {
    const toplevel = execSync('git rev-parse --show-toplevel', {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (toplevel) return path.join(toplevel, 'githooks');
  } catch (err) {
    // Not a git repository -- fall back to the directory we were called in.
    // But an EBUSY is not "not a repository": name the sandbox instead (#525).
    noteSandboxAttribution(err);
  }
  return path.join(process.cwd(), 'githooks');
}

/**
 * Module names the repository carries as source of truth.
 *
 * Enumerated from the repo rather than from what happens to be installed: the
 * question the surface answers is "which copy of the file I changed is running",
 * and a name nobody installed has no executed copy to judge.
 *
 * @param {string} repoHooks
 * @returns {string[]}
 */
function repoModuleNames(repoHooks) {
  const names = new Set();
  const collect = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.sh')) names.add(entry.name);
    }
  };
  collect(repoHooks);
  collect(path.join(repoHooks, 'adapters'));
  return [...names].sort();
}

/**
 * Gate modules live flat next to `adapter-common.sh`; language adapters are
 * looked up flat first, then nested (githooks/pre-commit:54-77).
 */
function isGateModuleFile(name) {
  return name === 'adapter-common.sh'
    || name === 'sprint-gate.sh'
    || /^gate-.+\.sh$/.test(name);
}

/**
 * Which file pre-commit will actually read for one module name (#495 Round 3).
 *
 * @param {string} name
 * @param {ReturnType<typeof resolveExecutedModuleDirs>} dirs
 * @returns {string|null} null when nothing executes (the module is not installed)
 */
function executedModulePath(name, dirs) {
  // `adapter-common.sh` is sourced from ADAPTER_DIR (githooks/pre-commit:41)
  // before GATE_DIR is ever resolved, so it does not follow the gate-module chain.
  if (name === 'adapter-common.sh') {
    const sourced = path.join(dirs.adapterDir, name);
    return fs.existsSync(sourced) ? sourced : null;
  }
  // The candidate chain is projected from RESOLUTION_ORDER rather than typed out
  // here. This used to be a second copy of the order, and it went stale the
  // moment the tiers changed: it began the chain with `adapterDir/<name>.sh`
  // (the FLAT layout) even when ADAPTER_DIR was the project tier, so a stray file
  // at the repo root shadowed the repo's own nested adapter.
  if (isGateModuleFile(name)) {
    // Gate modules have exactly one executed location: whatever GATE_DIR resolved
    // to. GATE_DIR already ran the full tier fallback in
    // resolveExecutedModuleDirs(), so re-walking the tiers here would report a
    // copy that tier holds but the gate suite does not actually run from.
    const gatePath = path.join(dirs.gateDir, name);
    return fs.existsSync(gatePath) ? gatePath : null;
  }
  // Adapter templates carry their own extension ('{name}.sh'), so the
  // substitution needs the bare stem here -- unlike the gate call above, which
  // takes the filename as-is. Same split as the hook's
  // resolve_adapter_path ("bare language name") vs _hook_resolve.
  const stem = name.replace(/\.[^./\\]+$/, '');
  const candidates = RESOLUTION_ORDER
    .map((tier) => {
      const root = dirForTierBase(tier.base, dirs);
      return root ? path.join(root, tier.template.replace('{name}', stem)) : null;
    })
    .filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * The directory a resolution tier's `base` names, from
 * `resolveExecutedModuleDirs()` output.
 *
 * An unknown base returns null rather than ''. A '' base makes `path.join` emit a
 * relative path, and `existsSync` then probes the CWD -- silently testing a
 * different tree instead of failing.
 *
 * @param {string} base
 * @param {ReturnType<typeof resolveExecutedModuleDirs>} dirs
 * @returns {string|null}
 */
function dirForTierBase(base, dirs) {
  switch (base) {
    case 'ADAPTER_DIR':
      return dirs.adapterDir;
    case 'GLOBAL_ADAPTER_DIR':
      return dirs.globalAdapterDir;
    case 'PROJECT_GITHOOKS':
      return dirs.projectGithooks;
    case 'SCRIPT_DIR':
      return dirs.scriptDir;
    default:
      return null;
  }
}

/**
 * Which tier an executed copy came from, so a FAIL says where it ran from.
 */
function tierFor(executedPath, dirs) {
  const under = (dir) => {
    const base = path.resolve(dir);
    const file = path.resolve(executedPath, '..');
    return pathsEquivalent(base, file) || file.startsWith(`${base}${path.sep}`) || file.startsWith(`${base}/`);
  };
  if (under(dirs.projectGithooks)) return { prefix: 'Module drift (project)', tier: 'project' };
  if (under(dirs.scriptDir)) return { prefix: 'Module drift (script dir)', tier: 'script dir' };
  return { prefix: 'Module drift', tier: 'global' };
}

const TIER_HINTS = {
  project: ' -- executed from the project tier: the hook resolves ADAPTER_DIR to <repo>/githooks and reads a flat copy before the nested source (#500)',
  'script dir': ' -- executed from the installed hooks dir: GATE_DIR fell through to $SCRIPT_DIR (githooks/pre-commit:84-85)',
};

/**
 * Decide whether one copy may be overwritten (#495 Round 2/3).
 *
 * Refuses when the destination holds lines the source lacks (machine-only
 * hardening) and ALSO when its content cannot be read: an unreadable
 * destination is unknown content, and unknown content is exactly what the
 * refusal exists to protect.
 *
 * @param {string} source
 * @param {string} target
 * @param {boolean} force
 * @returns {{refuse: boolean, forced: boolean, unknown: boolean, repoOnly: number, installedOnly: number}}
 */
function copyGuardDecision(source, target, force) {
  if (!fs.existsSync(target)) return { refuse: false, forced: false, unknown: false, repoOnly: 0, installedOnly: 0 };
  if (force) return { refuse: false, forced: true, unknown: false, repoOnly: 0, installedOnly: 0 };
  const texts = readPair(source, target);
  if (!texts) return { refuse: true, forced: false, unknown: true, repoOnly: 0, installedOnly: 0 };
  const { repoOnly, installedOnly } = contentDelta(texts.repoText, texts.installedText);
  return { refuse: installedOnly > 0, forced: false, unknown: false, repoOnly, installedOnly };
}

/**
 * Split a list of already-installed files into the ones a refresh may overwrite
 * and the ones a human must judge first (#495 Round 3).
 *
 * `fixStaleHooks()` used to hand the whole list to a forced, backup-less
 * `updateHooks()` call, which destroyed machine-only content inside the same
 * command whose module path refuses to do it.
 *
 * @param {Array<{name: string, source: string, target: string}>} entries
 * @returns {{safe: Array, diverged: Array, unknown: Array, hasBlocking: boolean}}
 */
function planStaleHookSync(entries) {
  const safe = [];
  const diverged = [];
  const unknown = [];
  for (const entry of entries) {
    if (!fs.existsSync(entry.target)) {
      safe.push(entry);
      continue;
    }
    const texts = readPair(entry.source, entry.target);
    if (!texts) {
      unknown.push(entry);
      continue;
    }
    const { repoOnly, installedOnly } = contentDelta(texts.repoText, texts.installedText);
    if (repoOnly === 0 && installedOnly === 0) continue; // same content, different line endings
    if (installedOnly > 0) diverged.push({ ...entry, repoOnly, installedOnly });
    else safe.push({ ...entry, repoOnly, installedOnly: 0 });
  }
  return { safe, diverged, unknown, hasBlocking: diverged.length > 0 || unknown.length > 0 };
}

/**
 * Print the resolved module directories so drift output is actionable (#495).
 */
function printEffectiveModules() {
  const { adapterDir, gateDir } = resolveExecutedModuleDirs();
  console.log('');
  console.log('Effective gate modules (sourced by pre-commit):');
  console.log('---------------------------------------------');
  console.log(`  ADAPTER_DIR: ${adapterDir}`);
  console.log(`  GATE_DIR:    ${gateDir}`);
}

/**
 * Print which hook files git will actually execute, and where they come from
 * (#451 REQ-3). A developer who edits `githooks/pre-commit` and sees no change
 * has no way to discover that a different copy is in charge; this makes the
 * effective path and its origin explicit.
 */
function printEffectiveHooks() {
  const projectHooksPath = path.join(process.cwd(), '.git', 'hooks');

  let configured = null;
  try {
    configured = execSync('git config --get core.hooksPath', {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    // No explicit core.hooksPath -> git falls back to .git/hooks.
    // But an EBUSY is not "no hooksPath configured": attribute it (#525).
    noteSandboxAttribution(err);
    configured = '';
  }

  const effective = configured || projectHooksPath;
  const source = configured
    ? 'core.hooksPath (global install)'
    : '.git/hooks (project default)';

  console.log('');
  console.log('Effective hooks:');
  console.log('----------------');
  console.log(`  ${effective}`);
  console.log(`  source: ${source}`);
}

/**
 * Keep a copy of an installed file before `--sync-hooks` overwrites it (#566).
 *
 * #566 was a hook that existed on exactly one machine and in no commit: a local
 * edit to the installed `pre-push` that `--sync-hooks` replaced silently. The
 * repo side then looked correct and the work was gone -- unrecoverable, because
 * nothing had recorded that the installed copy held anything more.
 *
 * The refusal path already protects files whose content diverges. This covers the
 * remaining cases, where the overwrite is legitimate but still destroys the
 * previous version: `--force`, and files that differ only in whitespace.
 *
 * Copies land in a sibling `backups/` directory with a timestamp, so repeated
 * syncs never overwrite an older backup. The target's own directory is used
 * rather than the user's work tree, so this never litters a repository.
 *
 * @param {string} target existing file about to be overwritten
 * @param {string} backupsDir directory to place the copy in
 * @returns {string|null} path of the backup, or null when there was nothing to back up
 */
function backupBeforeOverwrite(target, backupsDir) {
  if (!fs.existsSync(target)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.mkdirSync(backupsDir, { recursive: true });
    // The stamp has millisecond resolution, so two syncs inside the same
    // millisecond produce the same name and the second copy destroys the first —
    // the backup is worth nothing exactly when it is needed most (a rapid
    // "edit, sync, edit, sync" repair loop). Disambiguate instead of overwriting:
    // the first backup of a burst must survive the rest.
    let backup = path.join(backupsDir, `${path.basename(target)}.${stamp}.bak`);
    for (let n = 1; fs.existsSync(backup); n += 1) {
      backup = path.join(backupsDir, `${path.basename(target)}.${stamp}-${n}.bak`);
    }
    fs.copyFileSync(target, backup);
    return backup;
  } catch {
    // A backup that cannot be written must not abort the sync; the caller
    // reports the file it overwrote either way.
    return null;
  }
}

/**
 * Read a VERSION file, returning '' when it is missing or empty.
 *
 * Kept local and silent: the deploy log's version field must never be the reason
 * a sync fails, and "unknown" is a truthful value.
 *
 * @param {string} versionPath
 * @returns {string}
 */
function readVersionFile(versionPath) {
  try {
    return fs.readFileSync(versionPath, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Append one line to the deploy log beside the installed hooks (#583).
 *
 * The backup (#566) makes a damaged file recoverable; it does not answer the
 * question a downstream actually has — "was my patch eaten, and by which
 * version?". A directory of timestamped `.bak` files is readable only by someone
 * who already suspects an overwrite. #583 records three silent overwrites in one
 * day, one of which reverted a fail-open fix that had already been filed, fixed
 * and tested.
 *
 * One line per overwritten file, appended — never rewritten, because "three times
 * today" is exactly what the log exists to show.
 *
 * @param {string} logPath deploy log path
 * @param {{file: string, version: string, backup: string|null}} entry
 */
function appendDeployLogEntry(logPath, entry) {
  const stamp = new Date().toISOString();
  const backup = entry.backup ? path.basename(entry.backup) : '(no previous content)';
  const line = `${stamp} overwrote ${entry.file} from xp-gate ${entry.version} (previous saved as ${backup})\n`;
  try {
    fs.appendFileSync(logPath, line);
  } catch {
    // Same rule as the backup itself: a log that cannot be written must not
    // abort the sync. The overwrite still happens and still reports its name.
  }
}

/**
 * Copy the repository's `githooks/` over the installed global hooks (#451 REQ-2).
 *
 * This is the one-command escape from "I edited githooks/ and nothing changed".
 * Only hooks that exist in the repo are copied; unrelated files in the installed
 * directory are left alone.
 *
 * @param {{repoRoot?: string, repoHooks?: string, installedHooks?: string}} [ctx]
 * Every overwrite is preceded by a backup (#566): the previous version is copied
 * to `backups/` beside the installed hooks before it is replaced.
 *
 * @returns {{synced: string[], skipped: string[], refused: Array<{name: string, repoOnly: number, installedOnly: number}>, errors: string[], installedHooks: string, backups: string[]}}
 */
/**
 * Copy a set of files from the repo into the install directory, recording what
 * happened to each.
 *
 * Three outcomes per file, and the distinction matters: an identical file is
 * `skipped` (nothing to do), a missing source is also `skipped` (this project does
 * not carry it), and only a copy that actually ran is `synced`.
 *
 * #566: the previous version is backed up BEFORE the overwrite, because this is
 * the moment machine-only work is lost. The exec bit is re-applied explicitly --
 * a copied hook that is not executable silently never runs.
 *
 * Support files differ from hook entry points in two ways, and both are options
 * rather than a second copy of this loop: they may live in a subdirectory (so the
 * parent must be created -- #798, where `copyFileSync` failed with ENOENT and left
 * a HALF-SYNCED hook that died on its first gate), and they are not executed by
 * git, so no exec bit is set.
 *
 * @param {{names: string[], repoDir: string, installDir: string, version: string,
 *   backupsDir: string, deployLog: string, synced: string[], skipped: string[],
 *   errors: string[], backups: string[], createParents?: boolean,
 *   keepExecBit?: boolean}} ctx arrays mutated in place
 */
function syncHookEntries(ctx) {
  const { names, repoDir, installDir, version, backupsDir, deployLog, synced, skipped, errors, backups } = ctx;
  const createParents = ctx.createParents === true;
  const keepExecBit = ctx.keepExecBit !== false;
  for (const name of names) {
    const source = path.join(repoDir, name);
    if (!fs.existsSync(source)) {
      skipped.push(name);
      continue;
    }
    const target = path.join(installDir, name);
    try {
      if (fs.existsSync(target) && filesAreIdentical(source, target)) {
        skipped.push(name);
        continue;
      }
      const backup = backupBeforeOverwrite(target, backupsDir);
      if (backup) backups.push(backup);
      if (createParents) fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      if (keepExecBit) fs.chmodSync(target, 0o755);
      // #583: record it, so a downstream can tell an overwrite from a fresh
      // install without diffing checksums first.
      appendDeployLogEntry(deployLog, { file: name, version, backup });
      synced.push(name);
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }
}

/**
 * Sync the shared `lib/` directory that pre-commit sources at runtime.
 *
 * A synced hook file without its libraries dies at the source line on the machine
 * (#488), so this is not optional housekeeping. Each library gets the same refusal
 * treatment as a gate module -- a shared library can carry machine-only hardening
 * just as a module does, and the module guard and the lib guard must not disagree
 * about how destructive a sync may be. Unreadable content refuses too: unknown is
 * not the same as safe.
 *
 * @param {{repoHooks: string, installedHooks: string, version: string,
 *   backupsDir: string, deployLog: string, synced: string[], skipped: string[],
 *   refused: Array, errors: string[], backups: string[], force: boolean}} ctx
 *   arrays mutated in place
 */
/**
 * Copy one shared library, honouring the copy guard.
 *
 * Three outcomes before anything is written: identical is skipped, a refused guard
 * is recorded as `refused` (the caller reports it), and a guard that reports no
 * divergence at all is skipped. Only after those does the backup-then-copy happen.
 *
 * @param {{source: string, target: string, rel: string, force: boolean,
 *   backupsDir: string, deployLog: string, version: string, synced: string[],
 *   skipped: string[], refused: Array, errors: string[], backups: string[]}} p
 *   arrays mutated in place
 */
function syncOneLibFile(p) {
  const { source, target, rel, force, backupsDir, deployLog, version, synced, skipped, refused, errors, backups } = p;
  try {
    if (fs.existsSync(target) && filesAreIdentical(source, target)) {
      skipped.push(rel);
      return;
    }
    if (fs.existsSync(target)) {
      const decision = copyGuardDecision(source, target, force);
      if (decision.refuse) {
        refused.push({ name: rel, repoOnly: decision.repoOnly, installedOnly: decision.installedOnly, unknown: decision.unknown });
        return;
      }
      if (decision.forced === false && decision.repoOnly === 0 && decision.installedOnly === 0) {
        skipped.push(rel);
        return;
      }
    }
    const backup = backupBeforeOverwrite(target, backupsDir);
    if (backup) backups.push(backup);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
    appendDeployLogEntry(deployLog, { file: rel, version, backup });
    synced.push(rel);
  } catch (err) {
    errors.push(`${rel}: ${err.message}`);
  }
}

function syncLibDirectory(ctx) {
  const { repoHooks, installedHooks, version, backupsDir, deployLog, synced, skipped, refused, errors, backups, force } = ctx;
  const repoLib = path.join(repoHooks, 'lib');
  const installedLib = path.join(installedHooks, 'lib');
  if (!fs.existsSync(repoLib) || !fs.statSync(repoLib).isDirectory()) return;

  try {
    fs.mkdirSync(installedLib, { recursive: true });
  } catch (err) {
    errors.push(`cannot create ${installedLib}: ${err.message}`);
    return;
  }
  let libEntries = [];
  try {
    libEntries = fs.readdirSync(repoLib, { withFileTypes: true });
  } catch (err) {
    errors.push(`cannot read ${repoLib}: ${err.message}`);
    return;
  }
  for (const entry of libEntries) {
    if (!entry.isFile()) continue;
    const rel = `lib/${entry.name}`;
    const source = path.join(repoLib, entry.name);
    const target = path.join(installedLib, entry.name);
    syncOneLibFile({ source, target, rel, force, backupsDir, deployLog, version,
      synced, skipped, refused, errors, backups });
  }
}

/**
 * Check there is something to sync, and make sure the install directory exists.
 *
 * Returns a reason when the sync cannot proceed. Three failures share one exit
 * here because they all mean the same thing to the caller: nothing was synced, and
 * the reason is in `errors`.
 *
 * @param {string} repoHooks
 * @param {string} installedHooks
 * @param {string[]} errors appended to
 * @returns {string|null} the reason, or null when the sync may proceed
 */
function prepareInstallDir(repoHooks, installedHooks, errors) {
  if (!fs.existsSync(repoHooks)) {
    errors.push(`no githooks/ directory at ${repoHooks}`);
    return 'missing';
  }
  if (!hasCanonicalHooks(repoHooks)) {
    errors.push(`no hook files in ${repoHooks} (only adapters?) -- nothing to sync from`);
    return 'empty';
  }
  try {
    fs.mkdirSync(installedHooks, { recursive: true });
  } catch (err) {
    errors.push(`cannot create ${installedHooks}: ${err.message}`);
    return 'unwritable';
  }
  return null;
}

function syncGlobalHooksFromRepo(ctx = {}) {
  const repoRoot = ctx.repoRoot || process.env.XP_GATE_REPO_ROOT || process.cwd();
  const repoHooks = ctx.repoHooks || path.join(repoRoot, 'githooks');
  const installedHooks = ctx.installedHooks || GLOBAL_HOOKS_DIR();
  // #583: the version that performs the overwrite is part of the record. Read the
  // repo's VERSION beside the hooks, so the log answers "which release did this"
  // without the caller having to remember to pass it.
  const version = ctx.version
    || readVersionFile(path.join(repoRoot, 'VERSION'))
    || 'unknown';

  const synced = [];
  const skipped = [];
  const refused = [];
  const errors = [];
  const backups = [];
  const backupsDir = path.join(installedHooks, 'backups');
  const deployLog = path.join(installedHooks, 'deploy.log');

  const blocked = prepareInstallDir(repoHooks, installedHooks, errors);
  if (blocked) return { synced, skipped, refused, errors, installedHooks, backups };

  syncHookEntries({
    names: DRIFT_COMPARED_HOOKS, repoDir: repoHooks, installDir: installedHooks,
    version, backupsDir, deployLog, synced, skipped, errors, backups,
  });

  // Hook support files (#505): sourced by the hooks but not Git entry points, so
  // they need the same copy treatment or an upgraded install dies at the source
  // line. Treated like the hooks themselves (always refreshed, no refusal) —
  // they hold no machine-local content.
  syncHookEntries({
    names: HOOK_SUPPORT_FILES, repoDir: repoHooks, installDir: installedHooks,
    version, backupsDir, deployLog, synced, skipped, errors, backups,
    createParents: true, keepExecBit: false,
  });

  syncLibDirectory({
    repoHooks, installedHooks, version, backupsDir, deployLog,
    synced, skipped, refused, errors, backups, force: !!ctx.force,
  });

  return { synced, skipped, refused, errors, installedHooks, backups };
}

/**
 * Check a single hook file exists and is an xp-gate file.
 */
function checkSingleHook(hooksDir, name, signature, label, checks) {
  const hookPath = path.join(hooksDir, name);
  // Read once and let the ownership check see the content: isXpGateHookContent
  // also accepts a banner-independent ownership marker, so a reworded banner no
  // longer turns every healthy install into "Missing or not xp-gate" (#854).
  const content = readHookContent(hookPath);
  const owned = content !== null
    ? isXpGateHookContent(name, content)
    : isXpGateFile(hookPath, signature);
  if (!fs.existsSync(hookPath) || !owned) {
    checks.push({ name: `${label}: ${name}`, status: 'FAIL', detail: 'Missing or not xp-gate' });
    return 1;
  }
  // Existence and signature are not enough (#546): a hook rewritten with CRLF
  // line endings, or truncated mid-write, satisfies both and still cannot run.
  // Reporting it as healthy is worse than reporting nothing, because the
  // operator stops looking.
  //
  // The CRLF scan is pure and cheap; the `bash -n` probe spawns a process, so it
  // is skipped for files under the size floor below — test fixtures and stub
  // hooks are not the things that break here, and spawning bash per stub made
  // doctor slower than its own test timeout.
  const health = inspectHookFile(hookPath, { parseCheck: shouldParseCheck(hookPath) });
  if (!health.ok) {
    checks.push({
      name: `${label}: ${name}`,
      status: 'FAIL',
      detail: health.problems.join('; '),
    });
    return 1;
  }
  checks.push({ name: `${label}: ${name}`, status: 'PASS', detail: hookPath });
  return 0;
}

/**
 * Should the `bash -n` probe run for this hook?
 *
 * Measured on a real install: a 190 KB pre-commit takes ~90 ms to parse, but a
 * dozen stubs in a test fixture still add up to seconds of process spawns. The
 * CRLF scan catches the #546 failure without spawning anything, so the probe is
 * reserved for files large enough to be a real hook.
 * @param {string} hookPath - Hook path
 * @returns {boolean} Whether to run the parse check
 */
function shouldParseCheck(hookPath) {
  try {
    return fs.statSync(hookPath).size > PARSE_CHECK_MIN_BYTES;
  } catch {
    return false;
  }
}

/**
 * Expected gate scripts that should be present in the adapters directory.
 * Derived from the deploy manifest (REQ-DEPLOY-001, AC-DEPLOY-07): doctor can
 * only report "missing gate scripts" for gates that something actually tries to
 * deploy, and that set lives in exactly one place.
 *
 * The gate registry is excluded on purpose — it is the routing table the hooks
 * source, and is validated by its own check rather than by presence here.
 */
const EXPECTED_GATE_SCRIPTS = require('./deploy-manifest.js').GATE_FILES.filter(
  g => g !== 'gate-registry.sh',
);

async function checkAdapters(checks, mode, gitDirPromise) {
  const gitDir = typeof gitDirPromise === 'string' ? gitDirPromise : await gitDirPromise;
  let issues = 0;
  const adaptersDir = mode === 'local'
    ? path.join(path.dirname(gitDir || ''), 'githooks', 'adapters')
    : GLOBAL_ADAPTERS_DIR();

  if (!adaptersDir || !fs.existsSync(adaptersDir)) {
    checks.push({ name: 'Adapters directory', status: 'FAIL', detail: 'Missing' });
    return 1;
  }
  let adapterFiles;
  try {
    adapterFiles = fs.readdirSync(adaptersDir).filter(f => f.endsWith('.sh'));
  } catch (err) {
    // An unreadable directory is not an EMPTY one; saying "Empty" would send the
    // reader to reinstall when the problem is permissions.
    checks.push({ name: 'Adapters directory', status: 'FAIL', detail: `Unreadable: ${err.message}` });
    return 1;
  }
  if (adapterFiles.length === 0) {
    checks.push({ name: 'Adapters directory', status: 'FAIL', detail: 'Empty directory' });
    return 1;
  }
  checks.push({ name: 'Adapters directory', status: 'PASS', detail: `${adapterFiles.length} file(s)` });

  // Check for missing gate scripts (Issue #263 follow-up)
  const missingGates = EXPECTED_GATE_SCRIPTS.filter(g => !adapterFiles.includes(g));
  if (missingGates.length > 0) {
    checks.push({
      name: 'Gate scripts',
      status: 'FAIL',
      detail: `Missing: ${missingGates.join(', ')} — run 'xp-gate doctor --fix' to restore`
    });
    issues++;
  } else {
    checks.push({ name: 'Gate scripts', status: 'PASS', detail: `${EXPECTED_GATE_SCRIPTS.length} gate script(s) present (presence only; content is covered by the Module drift checks)` });
  }

  return issues;
}

/**
 * Build check report for the doctor.
 * Returns { checks: Array<{name, status, detail}>, issues: number }
 *
 * Uses Promise.allSettled to run independent checks in parallel.
 * Check groups:
 *   A) Config-dependent (config, version, templateDir) — sequential (data deps)
 *   B) Hooks — depends on config.mode + gitDir
 *   C) Adapters — depends on config.mode
 *   D) Env + CLI tools — fully independent, run IN PARALLEL
 *   E) TUI + Skills — independent, run IN PARALLEL
 */
/**
 * Run the independent check groups concurrently and total their issue counts.
 *
 * The groups only share the `checks` sink and the git directory; nothing reads
 * another's result. Running them concurrently is what keeps `doctor` responsive on
 * a machine where every tool probe is a child process.
 *
 * The hook-drift group is deferred behind a resolved promise on purpose: it is
 * repo-scoped (it compares `githooks/` against the install), so it must not delay
 * the groups that apply to every project.
 *
 * @param {Array} checks shared sink, appended to by every group
 * @param {object} config
 * @param {{refreshEnv: boolean}} opts
 * @returns {Promise<number>} total issues found
 */
async function runDiagnosticGroups(checks, config, opts) {
  const gitDirPromise = getGitDir();

  const hooksPromise = (async () => {
    if (config.mode === 'local') return checkLocalHooks(checks);
    return checkGlobalHooks(checks);
  })();

  const adaptersPromise = checkAdapters(checks, config.mode, gitDirPromise);

  const envPromise = checkEnv(checks);
  // #469: the tool probes run in the hook environment; --refresh-env swaps in the
  // registry PATH so "installed but invisible" separates from "not installed". The
  // staleness check always runs: it is what makes a stale terminal honest.
  const cliToolsPromise = diagnoseCliToolsAsync(checks, { refreshEnv: opts.refreshEnv });
  const stalenessPromise = diagnosePathStaleness(checks);

  const tuiPromise = diagnoseTuiRegistration(checks);
  const skillsPromise = diagnoseInstalledSkills(config, checks);

  // Group E: repo-vs-installed hook drift (#451). Independent of config.mode: the
  // drift matters exactly because the installed copy, not githooks/, is what
  // executes. Gate modules drift independently of the hook files (#495), and the
  // audit ledger rides the same repo-scoped group.
  const driftPromise = Promise.resolve().then(() => {
    const drift = diagnoseHookDrift();
    checks.push(...drift.checks);
    const moduleDrift = diagnoseModuleDrift();
    checks.push(...moduleDrift.checks);
    const ledger = diagnoseAuditLedger();
    checks.push(...ledger.checks);
    return drift.issues + moduleDrift.issues + ledger.issues;
  });

  const results = await Promise.allSettled([
    hooksPromise, adaptersPromise, envPromise, cliToolsPromise,
    stalenessPromise, tuiPromise, skillsPromise, driftPromise,
  ]);

  let issues = 0;
  for (const result of results) {
    if (result.status === 'fulfilled' && typeof result.value === 'number') {
      issues += result.value;
    }
  }
  return issues;
}

async function diagnoseAsync(refreshEnv = false, progress = null) {
  // #629: `progress` is a live view of the checks completed so far. The global
  // timeout used to discard everything diagnoseAsync had already produced; with a
  // shared sink, a deadline can report "these finished, those did not" instead of
  // replacing the whole diagnosis with a placeholder.
  const checks = [];
  let issues = 0;
  if (progress) {
    progress.checks = checks;
    progress.getIssues = () => issues;
  }

  // Spawn capability probe FIRST (sync, no config dependency) — #525: it must
  // report even when the config early-exits below, and its WARN (environmental,
  // never an issue count) primes the interpretation of every later FAIL. The
  // attribution dedup scope is one diagnosis, so reset it here.
  ebusyAttributionShown = false;
  checkSpawnCapability(checks);

  // --- Phase 1: Config-dependent checks (sequential, data dependencies) ---
  const configResult = checkConfig();
  if (configResult.config === null) {
    return { checks: configResult.checks, issues: configResult.issues };
  }
  const { config } = configResult;
  checks.push(...configResult.checks);
  issues += configResult.issues;

  // Version check (sync, no I/O)
  issues += diagnoseVersion(config, getPackageVersion(), checks);
  // TemplateDir check (sync, no I/O)
  issues += diagnoseTemplateDir(config, checks);
  // (Spawn capability probe already ran at the top of diagnoseAsync — #525.)

  issues += await runDiagnosticGroups(checks, config, { refreshEnv });

  return { checks, issues };
}

/**
 * #469 layer 1: the hook environment is the authoritative visibility test.
 *
 * git executes hooks through `bash -c` (Git Bash on Windows, /bin/sh on
 * POSIX), so whether a gate tool is callable is decided by `command -v`
 * inside THAT shell — not by `where` in the doctor's cmd.exe, and not by the
 * doctor's own inherited PATH. Probing any other environment answers a
 * different question than the one the hook asks, which is exactly how
 * doctor came to report "healthy" on machines where every hook failed with
 * "command not found" (#469).
 *
 * @param {string} toolName
 * @param {string|null} bashPath — resolved bash (checkBash), null when absent
 * @param {NodeJS.ProcessEnv} [env] — environment override (--refresh-env)
 * @returns {Promise<string|null>} resolved path (bash's POSIX form on Windows) or null
 */
async function probeToolInHookEnv(toolName, bashPath, env) {
  const isWindows = process.platform === 'win32';
  // Interpolation guard (walkthrough FC-04): toolName goes into a shell
  // command string verbatim. Callers pass internal constants today, but this
  // function is exported — anything outside the tool-name character set is
  // rejected fail-closed rather than executed.
  if (!/^[A-Za-z0-9._-]+$/.test(toolName)) return null;
  const shell = isWindows ? (bashPath || 'bash') : '/bin/sh';
  const inner = `command -v ${toolName}`;
  const cmd = isWindows ? `"${shell}" -c "${inner}"` : `${shell} -c '${inner}'`;
  const result = await execWithTimeout(cmd, { stdio: ['ignore', 'pipe', 'pipe'], env });
  if (!result || !result.stdout) return null;
  const first = result.stdout.split('\n')[0].trim();
  return first || null;
}

/**
 * Split a Windows PATH-style list into entries. Accepts the raw string the
 * registry stores (`;`-separated) or an already-split array.
 */
function splitPathEntries(rawPath) {
  if (Array.isArray(rawPath)) return rawPath.filter(Boolean);
  return String(rawPath || '').split(';').map((s) => s.trim()).filter(Boolean);
}

/** Normalize a directory for set comparison: trailing separators, slashes, case. */
function normalizeDirEntry(entry) {
  return String(entry || '')
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

/**
 * Registry PATH entries the current process cannot see (#469 layer 2).
 *
 * On Windows the registry value and the process environment block are two
 * copies of PATH; anything written to the registry after this process
 * started is invisible to it (and to every hook it spawns). Such an entry
 * means "installed, but this terminal is too old to see it" — the false-green
 * class this issue exists to kill.
 */
function findStalePathEntries(processPath, registryEntries) {
  const visible = new Set(splitPathEntries(processPath).map(normalizeDirEntry));
  const stale = [];
  for (const entry of splitPathEntries(registryEntries)) {
    const norm = normalizeDirEntry(entry);
    if (!norm || visible.has(norm)) continue;
    if (stale.some((s) => normalizeDirEntry(s) === norm)) continue;
    stale.push(entry);
  }
  return stale;
}

/**
 * The process PATH extended with the registry entries it cannot see.
 *
 * Process PATH FIRST, registry-only entries appended: the purpose is not to
 * simulate a new terminal's resolution order but to make freshly-installed
 * tools VISIBLE to the probes without disturbing the resolution of the
 * environment this doctor run is diagnosing. Registry-first was tried and is
 * wrong: it re-resolves `bash` itself (System32's WSL stub can win), and the
 * probe layer dies with the shell it meant to use. Resolution-order fidelity
 * is irrelevant here — a stale entry is already reported by the PATH
 * freshness check, and `command -v` only needs the directory to be present.
 */
function buildRefreshedPath(processPath, registry) {
  const ordered = [
    ...splitPathEntries(processPath),
    ...findStalePathEntries(processPath, registry && registry.machine),
    ...findStalePathEntries(processPath, registry && registry.user),
  ];
  const out = [];
  const seen = new Set();
  for (const entry of ordered) {
    const norm = normalizeDirEntry(entry);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(entry);
  }
  return out.join(';');
}

/**
 * Extract the Path value from `reg query <key> /v Path` output:
 *   "    Path    REG_EXPAND_SZ    C:\a;C:\b"
 * Returns null when the value line is absent (bad key, wrong value name).
 */
function parseRegQueryPath(stdout) {
  const line = String(stdout || '')
    .split(/\r?\n/)
    .find((l) => /^\s+Path\s+REG_[A-Z_]+\s+\S/.test(l));
  if (!line) return null;
  return line.replace(/^\s+Path\s+REG_[A-Z_]+\s+/, '').trim();
}

async function queryRegistryPathValue(key) {
  const result = await execWithTimeout(`reg query "${key}" /v Path`, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!result) return { entries: [], error: `reg query failed for ${key}` };
  const raw = parseRegQueryPath(result.stdout);
  if (!raw) return { entries: [], error: `no Path value under ${key}` };
  return { entries: splitPathEntries(raw), error: null };
}

/**
 * The persistent PATH from the registry — what a NEW terminal would see.
 * Fail-closed: an unreadable hive returns `error`, and the caller WARNs
 * instead of claiming a freshness it cannot know.
 */
async function readRegistryPath() {
  if (process.platform !== 'win32') {
    return { supported: false, user: [], machine: [], userError: null, machineError: null, error: null };
  }
  const user = await queryRegistryPathValue('HKCU\\Environment');
  const machine = await queryRegistryPathValue(
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
  );
  // `error` is the combined view for callers that need a single boolean
  // ("could I read everything?"); userError/machineError carry the halves
  // separately so staleness can use partial evidence (walkthrough FC-07).
  return {
    supported: true,
    user: user.entries,
    machine: machine.entries,
    userError: user.error,
    machineError: machine.error,
    error: user.error || machine.error || null,
  };
}

/**
 * #469 layer 2: compare the process PATH against the registry.
 *
 * A registry entry the process cannot see means "installed, but this
 * terminal is too old to see it" — so a "Not found" verdict for a tool that
 * lives under such an entry is a false claim, and a "✓ All checks passed"
 * over a stale terminal is a false green. WARN, not FAIL: the machine may
 * be perfectly healthy; only this terminal is stale, and the remedy is a
 * new terminal (or `xp-gate doctor --refresh-env`).
 */
/**
 * Report that PATH freshness could not be determined.
 *
 * Fail closed: no readable registry hive is NOT evidence of freshness, so this is
 * a WARN with the reason attached, never a PASS. The advice is included because the
 * consequence is concrete -- after installing a tool, a stale PATH makes "not
 * found" mean "not in this terminal", and the operator needs to know that before
 * believing any verdict.
 *
 * @param {Array<{label: string, error: string}>} halves
 * @param {Array} checks appended to
 * @returns {number} 0 -- a WARN contributes no issue count
 */
function reportUnreadablePath(halves, checks) {
  const reasons = halves.map((h) => `${h.label}: ${h.error}`).join('; ');
  checks.push({
    name: 'PATH freshness',
    status: 'WARN',
    detail: `Could not read the registry PATH (${reasons}) — staleness unknown. `
      + 'After installing a tool, open a new terminal before trusting any "not found" verdict.',
  });
  return 0;
}

/**
 * Gate tools that are installed but invisible to THIS terminal.
 *
 * A tool visible only under the refreshed (registry) PATH is "installed but
 * invisible", never "not installed" -- the distinction the whole staleness check
 * exists for. The hook environment is probed first, because that is where the gate
 * will look for the tool; the refreshed path is the counterfactual.
 *
 * @param {object} registry as returned by readRegistryPath()
 * @param {string} refreshedPath the registry PATH
 * @returns {Promise<string[]>} `tool -> resolved path` entries
 */
async function findStaleInvisibleTools(registry, refreshedPath) {
  const bash = checkBash();
  const bashPath = bash.ok ? bash.path : null;
  if (!bashPath) return [];

  const invisible = [];
  await Promise.all(GATE_CLI_TOOLS.map(async (entry) => {
    const now = await probeToolInHookEnv(entry.tool, bashPath);
    if (now) return;
    const refreshed = await probeToolInHookEnv(entry.tool, bashPath, {
      ...process.env,
      PATH: refreshedPath,
    });
    if (refreshed) invisible.push(`${entry.tool} → ${refreshed}`);
  }));
  return invisible;
}

/**
 * The stale-PATH warning: what is invisible, and what to do about it.
 *
 * The preview is capped at three entries. A machine can have dozens of stale
 * entries, and a wall of paths is the reason a warning gets skimmed -- the count
 * carries the scale, the three examples carry the shape.
 *
 * @param {{stale: string[], parts: string[], invisible: string[], checks: Array}} p
 *   `checks` and `parts` are mutated
 */

/** Three entries convey the pattern; a wall of paths gets skimmed. */
const PREVIEW_ITEMS = 3;

function reportStalePath(p) {
  const { stale, parts, invisible, checks } = p;
  const preview = stale.length <= PREVIEW_ITEMS
    ? stale.join(' ; ')
    : `${stale.slice(0, PREVIEW_ITEMS).join(' ; ')} ; …+${stale.length - PREVIEW_ITEMS} more`;
  parts.unshift(`PATH is stale — ${stale.length} registry entr${stale.length === 1 ? 'y' : 'ies'} invisible to this process (${preview})`);
  checks.push({
    name: 'PATH freshness',
    status: 'WARN',
    detail: parts.join(' — ')
      + '. A tool installed after this terminal opened needs a NEW terminal — or re-run: xp-gate doctor --refresh-env'
      + (invisible.length ? ` — installed-but-invisible gate tools: ${invisible.join(', ')}` : ''),
  });
}

async function diagnosePathStaleness(checks, options = {}) {
  if (process.platform !== 'win32') return 0;
  const registry = options.registry || (await readRegistryPath());
  // Per-half fail-closed (walkthrough FC-07): a readable hive is still
  // evidence — discarding it because the OTHER half failed threw away partial
  // facts. Each half is compared independently; an unreadable half is
  // reported as an unknown, never as a PASS.
  const halves = [
    { label: 'User', entries: registry.user, error: registry.userError },
    { label: 'Machine', entries: registry.machine, error: registry.machineError },
  ];
  const usable = halves.filter((h) => !h.error);
  const unreadable = halves.filter((h) => h.error);

  let status = 'PASS';
  const parts = [];
  let stale;
  if (usable.length === 0) return reportUnreadablePath(halves, checks);
  stale = [
    ...usable.flatMap((h) => findStalePathEntries(process.env.PATH || '', h.entries)),
  ];
  if (unreadable.length > 0) {
    status = 'WARN';
    parts.push(`${unreadable.map((h) => `${h.label} hive unreadable (${h.error}), staleness unknown there`).join('; ')}`);
  }
  if (stale.length === 0) {
    parts.unshift(`process PATH matches the readable registry hive${usable.length === 2 ? 's' : ''} (${usable.map((h) => h.label).join(' + ')})`);
    checks.push({
      name: 'PATH freshness',
      status,
      detail: parts.join(' — '),
    });
    return 0;
  }
  status = 'WARN';
  // Which gate tools does THIS terminal lose to staleness? A tool visible in
  // the hook env only under the registry PATH is "installed but invisible" —
  // never "not installed".
  const refreshedPath = buildRefreshedPath(process.env.PATH || '', registry);
  const invisible = await findStaleInvisibleTools(registry, refreshedPath);
  reportStalePath({ stale, parts, invisible, checks });
  return 0;
}

/**
 * Async CLI tools check — runs each tool detection with a 3-second timeout
 * using async exec. Tools are checked IN PARALLEL via Promise.allSettled.
 * This mirrors checkCliTool logic but uses async exec for parallelization.
 *
 * #469: the probe environment is the HOOK environment (`bash -c`), and
 * `options.refreshEnv` re-probes against the registry PATH — what a freshly
 * opened terminal would see — so "installed but invisible" is distinguishable
 * from "not installed".
 *
 * @param {Array} checks
 * @param {{refreshEnv?: boolean}} [options]
 * @returns {Promise<number>} issue count
 */
async function diagnoseCliToolsAsync(checks, options = {}) {
  // DELEGATED (2026-11-23): this used to probe each tool itself, in parallel,
  // with an exit-code-only verdict. That made doctor disagree with check-tools
  // in three ways: an empty-output probe read as "available"
  // (psscriptanalyzer), duplicate installs were invisible (two identical
  // hadolint binaries), and versions were printed but never compared.
  // The rule now lives once, in tool-audit; this function only adapts its rows
  // to doctor's report contract.
  const rows = options.rows || (await auditGateCliTools(options));
  const mapped = mapAuditRowsToDoctorChecks(rows);
  let issues = 0;
  for (const check of mapped) {
    checks.push(check);
    if (check.status === 'WARN') issues += 1;
  }
  return issues;
}

/**
 * Async CLI tool detection — mirrors checkCliTool but uses async exec
 * with a hard 3-second timeout per subprocess call.
 *
 * #469: when bash is available the hook environment (`bash -c 'command -v'`)
 * is AUTHORITATIVE and there is no fall-through: a tool the hook cannot see
 * must not be reported available, however visible it is to `where` or to a
 * hardcoded local path. The where/which, direct-exec and local-path tiers
 * remain only for the no-bash case, where hooks cannot run at all
 * (checkEnv already FAILs Environment: Bash there).
 *
 * @param {string} toolName
 * @param {boolean} isWindows
 * @param {{bashPath?: string|null, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<{available: boolean, version?: string, path?: string}>}
 */
async function detectCliToolAsync(toolName, isWindows, options = {}) {
  const bashPath = options.bashPath || null;
  const env = options.env || undefined;

  // Inside the hook environment there is exactly ONE answer: the path the gate would
  // resolve. Falling through to a host probe would report a tool the hook cannot see.
  if (bashPath) return probeInHookEnv(toolName, isWindows, bashPath, env);

  // The steps are a LIST, tried in order: each returns null when it finds nothing.
  // Written as `||` chaining it was three branches to say "first one wins".
  const steps = [
    () => probeViaLocator(toolName, isWindows, env),
    () => probeViaDirectExec(toolName, isWindows, env),
    () => probeViaLocalPaths(toolName, isWindows),
  ];
  return unwrapProbeHit(await firstProbeHit(steps));
}

/**
 * Run each probe until one reports a hit.
 *
 * @param {Array<() => Promise<object|null>>} steps
 * @returns {Promise<object|null>} the first non-null result, or null
 */
/**
 * Normalise a probe result so the caller always gets an object.
 *
 * @param {object|null} hit
 * @returns {{available: boolean}}
 */
function unwrapProbeHit(hit) {
  return hit || { available: false };
}

async function firstProbeHit(steps) {
  for (const step of steps) {
    const hit = await step();
    if (hit) return hit;
  }
  return null;
}

/**
 * Probe where the gate would look, and stop there either way.
 *
 * @param {string} toolName
 * @param {boolean} isWindows
 * @param {string} bashPath
 * @param {object|undefined} env
 * @returns {Promise<{available: boolean, path?: string, version?: string}>}
 */
async function probeInHookEnv(toolName, isWindows, bashPath, env) {
  const hookEnvPath = await probeToolInHookEnv(toolName, bashPath, env);
  if (!hookEnvPath) return { available: false };
  const version = await getVersionAsync(hookEnvPath, isWindows, { bashPath, env });
  return { available: true, path: hookEnvPath, version };
}

/** The exec options every host probe shares: a shell, a hard timeout, piped streams. */
function hostExecOptions(isWindows) {
  return {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: isWindows ? 'cmd.exe' : '/bin/sh',
    timeout: EXEC_TIMEOUT_MS,
  };
}

/**
 * Step 1: `which` / `where`.
 *
 * @returns {Promise<{available: boolean, path?: string, version?: string}|null>} null
 *   when the locator found nothing, so the caller can try the next step.
 */
async function probeViaLocator(toolName, isWindows, env) {
  const locator = isWindows ? 'where' : 'which';
  const result = await execWithTimeout(`${locator} ${toolName}`, { ...hostExecOptions(isWindows), env });
  const resolvedPath = result && result.stdout ? result.stdout.split('\n')[0].trim() : '';
  if (!resolvedPath) return null;
  return { available: true, path: resolvedPath, version: await getVersionAsync(resolvedPath, isWindows) };
}

/**
 * Step 2: run the tool directly.
 *
 * The POSIX form tries `--version` then `-v`, because tools disagree about which one
 * they answer and a silent failure here means "not installed" to the caller.
 *
 * @returns {Promise<{available: boolean, path?: string, version?: string}|null>}
 */
async function probeViaDirectExec(toolName, isWindows, env) {
  const command = isWindows
    ? `${toolName} --version`
    : `${toolName} --version 2>/dev/null || ${toolName} -v 2>/dev/null`;
  const result = await execWithTimeout(command, { ...hostExecOptions(isWindows), env });
  if (!result || !result.stdout) return null;
  return { available: true, path: toolName, version: result.stdout.split('\n')[0] };
}

/**
 * Step 3: the well-known install directories, with no exec at all.
 *
 * Last because it is the most expensive to be wrong about: a stale path here reports
 * a tool as present that no shell would actually find.
 *
 * @returns {Promise<{available: boolean, path?: string, version?: string}|null>}
 */
async function probeViaLocalPaths(toolName, isWindows) {
  for (const localPath of getLocalFallbackPathsSync(toolName, isWindows)) {
    if (!fs.existsSync(localPath)) continue;
    const version = await getVersionAsync(localPath, isWindows);
    if (version) return { available: true, path: localPath, version };
  }
  return null;
}

/**
 * Get version string from a tool path using async exec with 3s timeout.
 *
 * #469: a path resolved inside Git Bash is a POSIX path (`/c/...`), which
 * cmd.exe cannot execute — so the version probe stays in the shell that
 * resolved the path instead of failing with a misleading ENOENT.
 */
async function getVersionAsync(execPath, isWindows, options = {}) {
  const bashPath = options.bashPath || null;
  const env = options.env || undefined;
  // POSIX path test: a Git Bash-resolved path starts with '/', a Windows path
  // never does (drive letter or UNC). Enumerating prefixes (usr/, opt/, /c/)
  // was tried and leaks: /bin, /sbin, and every mount point outside the list
  // fall through to cmd.exe, which cannot run them (walkthrough FC-05).
  if (isWindows && bashPath && execPath.startsWith('/')) {
    const result = await execWithTimeout(
      `"${bashPath}" -c "${execPath} --version 2>/dev/null || ${execPath} -v 2>/dev/null"`,
      { stdio: ['ignore', 'pipe', 'pipe'], env }
    );
    return result && result.stdout ? result.stdout.split('\n')[0] : undefined;
  }
  const fallbackCmd = isWindows
    ? `"${execPath}" --version`
    : `"${execPath}" --version 2>/dev/null || "${execPath}" -v 2>/dev/null`;
  const result = await execWithTimeout(fallbackCmd, { env });
  return result && result.stdout ? result.stdout.split('\n')[0] : undefined;
}

/**
 * Get local fallback paths for CLI tool (sync, no exec).
 * Mirrors getLocalFallbackPaths from detect-deps.js.
 */
/**
 * `<Python install>/Scripts/<tool>.exe` for every Python under LOCALAPPDATA.
 *
 * Windows installs put console scripts there rather than on PATH, which is why a tool
 * that IS installed can still look missing. A Python tree that cannot be listed
 * contributes nothing -- this is a fallback list, not a diagnostic.
 */
function windowsPythonScripts(toolName, home) {
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pythonBase = path.join(localAppData, 'Programs', 'Python');
  try {
    return fs.readdirSync(pythonBase)
      .filter((entry) => entry.startsWith('Python'))
      .map((entry) => path.join(pythonBase, entry, 'Scripts', `${toolName}.exe`));
  } catch {
    return [];
  }
}

function getLocalFallbackPathsSync(toolName, isWindows) {
  const os = require('os');
  const home = os.homedir();
  const paths = [path.join(home, '.local', 'bin', toolName)];

  if (!isWindows) return paths;

  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  paths.push(
    path.join(appData, 'npm', `${toolName}.cmd`),
    path.join(home, '.local', 'bin', `${toolName}.exe`),
    ...windowsPythonScripts(toolName, home),
  );
  return paths;
}

/**
 * Check 2: Version mismatch between config and package.
 * @returns {number} issue count (0 or 1)
 */
function diagnoseVersion(config, pkgVersion, checks) {
  const configVersion = config.version;
  if (configVersion && pkgVersion && configVersion !== pkgVersion) {
    checks.push({
      name: 'Version mismatch',
      status: 'FAIL',
      detail: `config: ${configVersion}, package: ${pkgVersion} — run 'xp-gate doctor --fix' to sync`
    });
    return 1;
  }
  return 0;
}

/**
 * Check 3: templateDir validation against platform expectation.
 * @returns {number} issue count (0 or 1)
 */
function diagnoseTemplateDir(config, checks) {
  const configTemplateDir = config.templateDir;
  if (configTemplateDir) {
    const expectedTemplateDir = getTemplateDir();
    if (configTemplateDir !== expectedTemplateDir) {
      checks.push({
        name: 'templateDir',
        status: 'FAIL',
        detail: `points to ${configTemplateDir}, expected ${expectedTemplateDir} for current platform`
      });
      return 1;
    }
  }
  return 0;
}

/**
 * Check CLI tools required by the quality gates.
 * Each gate has a set of CLI tools; if any are missing, that gate will SKIP
 * silently at commit time. This check makes the skip visible.
 *
 * @param {Array} checks
 * @returns {number} issue count
 */
function diagnoseCliTools(checks, options = {}) {
  let issues = 0;
  const platform = process.platform;
  // Injectable probe: the real one shells out to every gate tool, which is why
  // this loop was only ever reached by a full doctor run.
  const probe = options.check || checkCliTool;

  for (const entry of GATE_CLI_TOOLS) {
    const { available, version } = probe(entry.tool);
    const gateLabels = entry.gates.join(', ');

    if (available) {
      checks.push({
        name: `CLI tool: ${entry.tool} (${gateLabels})`,
        status: 'PASS',
        detail: version || 'available',
      });
    } else {
      const installCmd = getToolInstallCmd(entry, platform);
      checks.push({
        name: `CLI tool: ${entry.tool} (${gateLabels})`,
        status: 'WARN',
        detail: `Not found — install with: ${installCmd}`,
      });
      issues++;
    }
  }

  return issues;
}

/**
 * Print the check results in a readable format.
 */
function printReport(checks) {
  console.log('');
  console.log('Diagnosis Report:');
  console.log('-----------------');

  for (const check of checks) {
    // SKIP is "checked, not applicable" — rendering it as the failure symbol
    // made a healthy machine look broken (#525 R1 touched this via the
    // Spawn capability probe's SKIP branch).
    const statusSymbol = check.status === 'PASS' ? ' ✓' : check.status === 'WARN' ? ' ⚠' : check.status === 'SKIP' ? ' –' : ' ✗';
    console.log(`  ${statusSymbol} ${check.name}: ${check.detail}`);
  }
}

/**
 * Copy a hook file from package source to target, creating parent dir if needed.
 */
/**
 * Copy a hook from the package into place and make it executable.
 *
 * The chmod is part of the repair, not a detail: a hook without the execute bit
 * is one git silently ignores, which looks exactly like "the fix did nothing".
 */
function restoreHook(srcFile, destFile, label) {
  if (!fs.existsSync(srcFile)) return false;
  try {
    const destDir = path.dirname(destFile);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(srcFile, destFile);
    fs.chmodSync(destFile, 0o755);
  } catch (err) {
    throw new Error(`cannot restore ${label} to ${destFile}: ${err.message}`);
  }
  console.log(`  ✓ Restored ${label}`);
  return true;
}

/**
 * Fix version mismatch — update config.version to match package version.
 * @param {object} config
 * @param {string|null} pkgVersion
 * @returns {boolean} Whether a fix was applied
 */
function fixVersionMismatch(config, pkgVersion) {
  if (pkgVersion && config.version !== pkgVersion) {
    config.version = pkgVersion;
    saveConfig(config);
    console.log(`  ✓ Updated config version to ${pkgVersion}`);
    return true;
  }
  return false;
}

/**
 * Fix templateDir mismatch — update config.templateDir to match expected.
 * @param {object} config
 * @param {string} expectedTemplateDir
 * @returns {boolean} Whether a fix was applied
 */
function fixTemplateDirMismatch(config, expectedTemplateDir) {
  if (config.templateDir && config.templateDir !== expectedTemplateDir) {
    config.templateDir = expectedTemplateDir;
    saveConfig(config);
    console.log(`  ✓ Updated templateDir to ${expectedTemplateDir}`);
    return true;
  }
  return false;
}

/**
 * Restore missing hooks from package source.
 * @param {'local'|'global'} mode
 * @param {string} srcDir - Package source directory
 * @param {string} hooksDir - Target hooks directory
 * @returns {boolean} Whether any hooks were restored
 */
function fixMissingHooks(mode, srcDir, hooksDir) {
  let fixed = false;
  const label = mode === 'local' ? '' : 'global ';
  const preCommitLabel = `${label}pre-commit hook`;
  const prePushLabel = `${label}pre-push hook`;
  const postMergeLabel = `${label}post-merge hook`;
  fixed = restoreHook(path.join(srcDir, 'hooks', 'pre-commit'), path.join(hooksDir, 'pre-commit'), preCommitLabel) || fixed;
  fixed = restoreHook(path.join(srcDir, 'hooks', 'pre-push'), path.join(hooksDir, 'pre-push'), prePushLabel) || fixed;
  fixed = restoreHook(path.join(srcDir, 'hooks', 'post-merge'), path.join(hooksDir, 'post-merge'), postMergeLabel) || fixed;
  return fixed;
}

/**
 * Fix core.hooksPath for global mode.
 * @param {string} globalHooksDir
 * @returns {boolean} Whether the fix was applied
 */
function fixCoreHooksPath(globalHooksDir) {
  try {
    // Args array instead of shell string interpolation: the value is a path
    // that must never be re-parsed by a shell. Also keeps semgrep's
    // detect-child-process rule from flagging this audited-safe call
    // (same baseline as .semgrepignore).
    execFileSync('git', ['config', '--global', 'core.hooksPath', globalHooksDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: EXEC_TIMEOUT_MS,
    });
    console.log(`  ✓ Set core.hooksPath to ${globalHooksDir}`);
    return true;
  } catch (e) {
    console.log(`  ✗ Could not set core.hooksPath: ${e.message}`);
    return false;
  }
}

/**
 * Restore missing adapters from package source.
 * @param {'local'|'global'} mode
 * @param {string} srcDir - Package source directory
 * @param {string} adaptersDir - Target adapters directory
 * @returns {boolean} Whether adapters were restored
 */
function fixMissingAdapters(mode, srcDir, adaptersDir) {
  if (!adaptersDir || !needsAdapterRepair(adaptersDir)) return false;
  const pkgAdaptersDir = path.join(srcDir, 'adapters');
  if (!fs.existsSync(pkgAdaptersDir)) return false;
  try {
    fs.mkdirSync(adaptersDir, { recursive: true });
    const adapterFiles = fs.readdirSync(pkgAdaptersDir).filter(f => f.endsWith('.sh'));
    for (const f of adapterFiles) {
      fs.copyFileSync(path.join(pkgAdaptersDir, f), path.join(adaptersDir, f));
    }
    console.log(`  ✓ Restored ${adapterFiles.length} adapter(s)`);
    return true;
  } catch (err) {
    // A partial restore leaves a half-installed adapter set; naming the failure is
    // what stops the caller reporting a repair that did not finish.
    console.log(`  ✗ Could not restore adapters to ${adaptersDir}: ${err.message}`);
    return false;
  }
}

/**
 * Whether the adapters directory is missing or holds no `.sh` files.
 *
 * An unreadable directory counts as needing repair: the copy would fail anyway, and
 * reporting it as "already fine" would skip the only code that can say why.
 */
function needsAdapterRepair(adaptersDir) {
  if (!fs.existsSync(adaptersDir)) return true;
  try {
    return fs.readdirSync(adaptersDir).filter((f) => f.endsWith('.sh')).length === 0;
  } catch {
    return true;
  }
}

/**
 * Restore missing gate scripts from package root to adapters directory.
 * Gate scripts (gate-3.sh through gate-10.sh) are stored in the package root,
 * not in the adapters subdirectory.
 */
function fixMissingGateScripts(srcDir, adaptersDir) {
  if (!adaptersDir || !fs.existsSync(adaptersDir)) return false;

  let existingFiles;
  try {
    existingFiles = fs.readdirSync(adaptersDir);
  } catch (err) {
    // Unreadable is not empty: "no gate scripts missing" would skip the only repair.
    console.log(`  ✗ Could not read ${adaptersDir}: ${err.message}`);
    return false;
  }
  const missingGates = EXPECTED_GATE_SCRIPTS.filter(g => !existingFiles.includes(g));

  if (missingGates.length === 0) return false;

  let restored = 0;
  for (const gateScript of missingGates) {
    const srcFile = path.join(srcDir, gateScript);
    const destFile = path.join(adaptersDir, gateScript);
    if (!fs.existsSync(srcFile)) continue;
    try {
      fs.copyFileSync(srcFile, destFile);
      fs.chmodSync(destFile, 0o755);
      restored++;
    } catch (err) {
      // One unwritable gate script must not strand the others.
      console.log(`  ✗ Could not restore ${gateScript}: ${err.message}`);
    }
  }

  if (restored > 0) {
    console.log(`  ✓ Restored ${restored} gate script(s)`);
    return true;
  }
  return false;
}

function fixConfigMismatches(config) {
  let fixed = false;
  fixed = fixVersionMismatch(config, getPackageVersion()) || fixed;
  fixed = fixTemplateDirMismatch(config, getTemplateDir()) || fixed;
  return fixed;
}

function fixHooksByMode(config, srcDir) {
  let fixed = false;
  if (config.mode === 'local') {
    const gitDir = getGitDirSync();
    if (gitDir) {
      const hooksDir = path.join(gitDir, 'hooks');
      fixed = fixMissingHooks('local', srcDir, hooksDir) || fixed;
    }
  } else {
    fixed = fixMissingHooks('global', srcDir, GLOBAL_HOOKS_DIR()) || fixed;
  }
  return fixed;
}

function fixGlobalHooksPath(config) {
  if (config.mode !== 'global') return false;
  const hooksPath = getCurrentHooksPathSync();
  if (!pathsEquivalent(hooksPath, GLOBAL_HOOKS_DIR())) {
    return fixCoreHooksPath(GLOBAL_HOOKS_DIR());
  }
  return false;
}

function getAdaptersDirByMode(config) {
  return config.mode === 'local'
    ? path.join(path.dirname(getGitDirSync() || ''), 'githooks', 'adapters')
    : GLOBAL_ADAPTERS_DIR();
}

/**
 * Attempt to fix known issues.
 * Only operates when mode === 'active' (local or global).
 */
function fixIssues(checks, config, installToolsFlag = false) {
  console.log('');
  console.log('Attempting fixes...');
  console.log('-------------------');

  const srcDir = PKG_DIR;
  let fixed = false;

  fixed = fixConfigMismatches(config) || fixed;
  fixed = fixHooksByMode(config, srcDir) || fixed;
  fixed = fixGlobalHooksPath(config) || fixed;
  fixed = fixMissingAdapters(config.mode, srcDir, getAdaptersDirByMode(config)) || fixed;
  fixed = fixMissingGateScripts(srcDir, getAdaptersDirByMode(config)) || fixed;
  fixed = fixStaleHooks(config) || fixed;
  fixed = fixHookDriftFromRepo() || fixed;
  // Installing a gate CLI (gitleaks/semgrep/lizard) changes the machine the same
  // way a language toolchain does, so it goes behind the same opt-in: `xp-gate
  // install` ends by running `doctor --fix`, which made an unguarded call here a
  // post-install network write nobody asked for (#502 Round 2). Guidance below
  // stays ungated, because reporting is not a mutation.
  if (installToolsFlag) {
    fixed = fixMissingCliTools() || fixed;
  }
  fixed = fixTuiRegistration() || fixed;
  fixed = printCliToolGuidance() || fixed;

  if (!fixed) {
    console.log('  No fixable issues found.');
  }
}

/**
 * Repair repo-vs-installed hook drift (#451).
 *
 * Only acts when the current project carries its own `githooks/` -- i.e. the
 * xp-gate repo (or a fork) rather than a consumer project, where githooks/ is
 * absent and the installed copy is the only source of truth.
 *
 * @returns {boolean} whether anything was synced
 */
function fixHookDriftFromRepo() {
  const repoHooks = path.join(process.env.XP_GATE_REPO_ROOT || process.cwd(), 'githooks');
  if (!fs.existsSync(repoHooks)) return false;

  const { synced, refused, errors } = syncGlobalHooksFromRepo();
  if (errors.length > 0) {
    for (const err of errors) console.log(`  ✗ ${err}`);
    return false;
  }
  for (const r of refused) {
    console.log(`  ⚠️  ${r.name} NOT synced — install has ${r.installedOnly} unique line(s); judge it, then use --sync-hooks --force, which overwrites with no backup, so keep a copy of the installed file first`);
  }
  if (synced.length === 0) return false;

  console.log(`  ✓ Synced ${synced.join(', ')} from githooks/ to ${GLOBAL_HOOKS_DIR()}`);
  return true;
}

/**
 * Sync hooks/adapters from the installed package to the project/global dir.
 * Catches cases where xp-gate was upgraded (npm update) but hooks are stale.
 * Refreshes only the files a content judgement has called safe to overwrite.
 *
 * @returns {boolean} Whether any hooks were updated
 */
/**
 * Where the hooks and adapters live for this install mode.
 *
 * Global mode uses one machine-wide pair. Local mode derives both from the git
 * directory, and a project with no resolvable git dir cannot be repaired -- there is
 * nowhere to write, so the caller reports "nothing fixed" rather than guessing a
 * path.
 *
 * @param {boolean} isGlobal
 * @returns {{hooksDestDir: string, adaptersDestDir: string}|null}
 */
function resolveHookDestinations(isGlobal) {
  if (isGlobal) {
    return { hooksDestDir: GLOBAL_HOOKS_DIR(), adaptersDestDir: GLOBAL_ADAPTERS_DIR() };
  }
  const gitDir = getGitDirSync();
  if (!gitDir) return null;
  const projectRoot = path.dirname(gitDir);
  return {
    hooksDestDir: path.join(gitDir, 'hooks'),
    adaptersDestDir: path.join(projectRoot, 'githooks'),
  };
}

/**
 * Print what the sync refused to touch, and why it refused.
 *
 * The warning ends by saying there is NO rollback. That is not decoration: the
 * refusal exists because the installed copy may hold work that exists nowhere else,
 * so the operator has to judge against a copy they kept -- telling them to "undo" a
 * write that never happened would be worse than saying nothing.
 *
 * @param {{diverged: Array, unknown: Array}} plan
 */
function reportBlockedHookSync(plan) {
  if (!plan.hasBlocking) return;
  console.log(`  ⚠️  ${plan.diverged.length + plan.unknown.length} hook/adapter file(s) NOT refreshed —`);
  console.log('     the installed copy carries content the package does not, and overwriting');
  console.log('     it would delete work that exists nowhere else:');
  for (const d of plan.diverged) {
    console.log(`     - ${d.name}: install has ${d.installedOnly} unique line(s), package has ${d.repoOnly}`);
  }
  for (const u of plan.unknown) {
    console.log(`     - ${u.name}: installed copy could not be read`);
  }
  console.log('     Judge them (fold the hardening into the package, or move the file aside),');
  console.log('     then re-run --fix.');
  console.log('     There is no automatic backup of an overwritten hook/adapter file and nothing');
  console.log('     in this tool can undo one — judge against a copy you kept, not against a rollback.');
}

/**
 * Copy the files the plan judged safe, one at a time.
 *
 * A failure on one file is printed and the rest continue: a single unwritable
 * target must not strand the other outdated hooks.
 *
 * @param {Array<{name: string, source: string, target: string}>} safe
 * @returns {boolean} whether anything was refreshed
 */
function refreshSafeHooks(safe) {
  console.log(`  Refreshing ${safe.length} outdated hook/adapter file(s)...`);
  let refreshed = 0;
  for (const entry of safe) {
    if (!fs.existsSync(entry.source)) continue;
    try {
      fs.mkdirSync(path.dirname(entry.target), { recursive: true });
      fs.copyFileSync(entry.source, entry.target);
      fs.chmodSync(entry.target, 0o755);
      refreshed++;
    } catch (err) {
      console.log(`  ✗ Could not refresh ${entry.name}: ${err.message}`);
    }
  }
  return refreshed > 0;
}

function fixStaleHooks(config) {
  try {
    const { detectLocalModifications, getPackageRoot } = require('./update-hooks.js');
    const isGlobal = config.mode === 'global';
    const srcDir = getPackageRoot();

    const dest = resolveHookDestinations(isGlobal);
    if (!dest) return false;
    const { hooksDestDir, adaptersDestDir } = dest;

    // Check if any hook files are stale (differ from package version)
    const modified = detectLocalModifications(srcDir, hooksDestDir, adaptersDestDir);
    if (modified.length === 0) return false;

    // Round 2 (architecture) caught the second overwrite standard inside this one
    // command: it handed every stale label to a forced updateHooks(), destroying
    // machine-only content the module path of the same release refuses to clobber.
    // `copyAdapters` writes flat AND nested, so both destinations are judged before
    // anything is written, and the refresh then copies file by file instead of
    // running a blanket force -- a backup-less blanket force deletes work, while the
    // backed-up alternative litters the user's work tree with .bak (#495 Round 3).
    const plan = planStaleHookSync(
      modified.flatMap((label) => staleSyncEntries(label, srcDir, hooksDestDir, adaptersDestDir)),
    );

    reportBlockedHookSync(plan);
    if (plan.safe.length === 0) return plan.hasBlocking;
    return refreshSafeHooks(plan.safe);
  } catch {
    return false;
  }
}

/**
 * Where one `detectLocalModifications()` label lives on both sides.
 *
 * `adapters/<f>.sh` is listed once but written twice by `copyAdapters` (flat and
 * nested), so a machine edit to either copy has to block the refresh. The flat
 * copy is only judged where it already exists -- creating one here would plant
 * the very installer residue #500 is about (#495 Round 3).
 */
function staleSyncEntries(label, srcDir, hooksDestDir, adaptersDestDir) {
  if (DRIFT_COMPARED_HOOKS.includes(label) || label === 'sprint-gate.sh') {
    const hooksSource = label === 'sprint-gate.sh'
      ? path.join(srcDir, label)
      : path.join(srcDir, 'hooks', label);
    return [{ name: label, source: hooksSource, target: path.join(hooksDestDir, label) }];
  }
  if (label.startsWith('adapters/')) {
    const file = label.slice('adapters/'.length);
    const source = path.join(srcDir, 'adapters', file);
    const entries = [{ name: label, source, target: path.join(adaptersDestDir, 'adapters', file) }];
    const flat = path.join(adaptersDestDir, file);
    if (fs.existsSync(flat)) entries.push({ name: `${label} (flat)`, source, target: flat });
    return entries;
  }
  return [{ name: label, source: path.join(srcDir, label), target: path.join(adaptersDestDir, label) }];
}

/**
 * Auto-install missing CLI tools via bootstrap.
 * @returns {boolean} Whether any tools were installed
 */
function fixMissingCliTools() {
  try {
    const { bootstrap } = require('./bootstrap.js');
    const missing = [];
    for (const entry of GATE_CLI_TOOLS) {
      const { available } = checkCliTool(entry.tool);
      if (!available) missing.push(entry.tool);
    }
    if (missing.length === 0) return false;

    console.log(`  Auto-installing ${missing.length} missing CLI tool(s)...`);
    const code = bootstrap([]);
    return code === 0;
  } catch {
    return false;
  }
}

/**
 * Print install guidance for missing CLI tools.
 * Does NOT auto-install — just shows commands.
 *
 * @returns {boolean} Whether any guidance was printed
 */
function printCliToolGuidance() {
  let guidance = false;
  const platform = process.platform;
  const missingTools = [];

  for (const entry of GATE_CLI_TOOLS) {
    const { available } = checkCliTool(entry.tool);
    if (!available) {
      const installCmd = getToolInstallCmd(entry, platform);
      missingTools.push({ tool: entry.tool, gates: entry.gates, installCmd, script: entry.optScript });
    }
  }

  if (missingTools.length > 0) {
    console.log('');
    console.log('  Missing CLI tools (affects quality gates):');
    for (const mt of missingTools) {
      const gateLabel = mt.gates[0];
      console.log(`    ${mt.tool}: needed by ${gateLabel}`);
      console.log(`      Install: ${mt.installCmd}`);
      if (mt.script) {
        console.log(`      Or run:  bash ${mt.script}`);
      }
    }
    console.log('');
    console.log(`  Or run 'xp-gate bootstrap' to install all at once.`);
    guidance = true;
  }

  return guidance;
}

/**
 * @param {string[]} args CLI arguments
 * @returns {number} exit code (0 = all clear, 1 = issues found)
 */
function isActiveMode(config) {
  return config && config !== 'corrupt' && (config.mode === 'local' || config.mode === 'global');
}

function isUninstalledMode(config) {
  return config && config !== 'corrupt' && config.mode === 'uninstalled';
}

/**
 * Check 7: Version upgrade check (non-blocking).
 */
async function diagnoseUpgrade() {
  try {
    const upgradeResult = await checkUpgrade();
    const msg = formatUpgradeMsg(upgradeResult, 'doctor');
    if (msg) {
      console.log(`\n  ℹ ${msg}`);
    }
  } catch { /* non-blocking — don't fail doctor on network issue */ }
}

/** The OpenCode plugin package, as installed by `npm install` in ~/.config/opencode. */
const OPENCODE_PLUGIN_PKG = '@boyingliu01/opencode-plugin';

/**
 * Compare an installed version against the newest published one.
 *
 * Field-by-field numeric compare, NOT string ordering: `lexicographic "0.41.9"
 * > "0.41.10"` would call a current install outdated as soon as the patch level
 * grows a digit. `check-version.js::compareVersions` is the same rule and is
 * reused rather than re-implemented, so the two checks cannot disagree.
 *
 * @param {string} installed
 * @param {string} latest
 * @returns {boolean} true when a newer release exists
 */
function isBehind(installed, latest) {
  return compareVersions(installed, latest) < 0;
}

/**
 * Read the installed OpenCode plugin version, or null when it is not installed.
 *
 * A manifest that exists but cannot be parsed is reported as an empty version
 * rather than swallowed: "installed but unreadable" is a different state from
 * "not installed", and the caller must be able to say so.
 *
 * Takes `homeDir` so the lookup is reachable from a test without a real
 * `~/.config/opencode` install (vitest workers cannot chdir a HOME either).
 *
 * @param {string} [homeDir] defaults to the resolved HOME_DIR()
 * @returns {{version: string}|null}
 */
function readOpenCodePluginVersion(homeDir = HOME_DIR()) {
  const pluginPath = path.join(homeDir, '.config', 'opencode', 'node_modules', ...OPENCODE_PLUGIN_PKG.split('/'), 'package.json');
  if (!fs.existsSync(pluginPath)) return null;
  try {
    const pluginPkg = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
    return { version: typeof pluginPkg.version === 'string' ? pluginPkg.version : '' };
  } catch {
    return { version: '' };
  }
}

/**
 * Ask the registry for the plugin's newest version, bounded by the probe budget.
 *
 * Returns null — never a guessed version — when the lookup fails or runs out of
 * time. `getRemoteVersion` already resolves null on a network error, but it does
 * NOT apply the probe budget: `check-version.js` uses its own 5 s socket timeout,
 * and a socket that opens and then stalls can exceed that. The race makes the
 * bound explicit at the call site, which is also the documented contract.
 *
 * @param {(pkgName: string) => Promise<{latest?: string}|null>} [fetchRemote]
 * @returns {Promise<string|null>}
 */
async function lookupPluginLatest(fetchRemote = getRemoteVersion) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), UPGRADE_PROBE_TIMEOUT_MS);
    // Never hold the process open on account of a probe.
    if (typeof timer.unref === 'function') timer.unref();
  });
  const lookup = (async () => {
    try {
      const result = await fetchRemote(OPENCODE_PLUGIN_PKG);
      return result && typeof result.latest === 'string' ? result.latest : null;
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([lookup, budget]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check 8: OpenCode plugin version (#896).
 *
 * The plugin is compared against ITS OWN newest release. It used to be compared
 * against the xp-gate CLI version, on the assumption that the two "should match";
 * they are separate packages and do not release in lockstep (the plugin declares
 * no dependency on the CLI), so on a fully current install the old check warned
 * forever and prescribed an `npm update` that re-resolves to the same version.
 *
 * Three outcomes, and the third is the point: a lookup that produced no answer
 * is reported as unverified. It is neither PASS (nothing was compared) nor WARN
 * (nothing is known to be stale) — "not checked" must not be reachable as
 * "passed", and must not demand an action that may be wrong either.
 *
 * Inputs are injectable for the same reason as `diagnoseLanguageTools`: the
 * decision table is the part worth pinning, and it must be testable without a
 * real install and without the network.
 *
 * @param {Array<{name:string,status:string,detail:string}>} checks
 * @param {{homeDir?: string, fetchRemote?: Function}} [options]
 * @returns {Promise<number>} issue count (WARNs only — an unverified comparison is not an issue)
 */
async function diagnoseOpenCodePlugin(checks, options = {}) {
  const installed = readOpenCodePluginVersion(options.homeDir);
  if (!installed) {
    checks.push({ name: 'OpenCode plugin', status: 'SKIP', detail: 'Not installed in OpenCode config' });
    return 0;
  }
  if (!installed.version) {
    checks.push({ name: 'OpenCode plugin version', status: 'WARN', detail: 'installed, but package.json has no readable version' });
    return 1;
  }
  checks.push({ name: 'OpenCode plugin version', status: 'PASS', detail: installed.version });

  const remote = await lookupPluginLatest(options.fetchRemote);
  if (!remote) {
    checks.push({
      name: 'OpenCode plugin version freshness',
      status: 'SKIP',
      detail: `comparison not completed — could not reach the registry for ${OPENCODE_PLUGIN_PKG}`,
    });
    return 0;
  }
  if (isBehind(installed.version, remote)) {
    checks.push({
      name: 'OpenCode plugin version',
      status: 'WARN',
      detail: `installed ${installed.version}, latest ${remote} — run 'cd ~/.config/opencode && npm update ${OPENCODE_PLUGIN_PKG}'`,
    });
    return 1;
  }
  return 0;
}

/**
 * Diagnose language-specific tool availability.
 *
 * Takes its inputs as options so the loop below is reachable from a test: it used
 * to read `process.cwd()` and call the real detection + probing chain directly,
 * which made 34 lines of output logic untestable except by running a whole
 * `doctor` against a real project (and vitest workers cannot chdir).
 *
 * @param {{detect?: Function, getTools?: Function, registry?: object, projectRoot?: string}} [options]
 * @returns {number} Number of issues found (missing required tools)
 */
function diagnoseLanguageTools(options = {}) {
  try {
    const lt = require('./language-tools.js');
    const detectProjectLanguages = options.detect || lt.detectProjectLanguages;
    const getToolsForLanguages = options.getTools || lt.getToolsForLanguages;
    const LANGUAGE_REGISTRY = options.registry || lt.LANGUAGE_REGISTRY;
    const projectRoot = options.projectRoot || process.cwd();
    const { detected } = detectProjectLanguages(projectRoot);

    if (detected.length === 0) return 0;

    console.log('');
    console.log('Language-Specific Tools:');
    console.log('------------------------');

    const toolStatus = getToolsForLanguages(detected);
    let issues = 0;

    for (const [lang, tools] of Object.entries(toolStatus)) {
      const langDef = LANGUAGE_REGISTRY[lang];
      console.log(`  ${langDef?.name || lang}:`);

      for (const t of tools) {
        const statusIcon = t.status === 'available' ? '✓' : '✗';
        const optMark = t.tool.optional ? ' (optional)' : '';
        const version = t.version || 'N/A';
        console.log(`    ${statusIcon} ${t.tool.name}${optMark} — ${version}`);

        if (t.status === 'missing' && !t.tool.optional) {
          issues++;
        }
      }
    }

    if (issues > 0) {
      console.log('');
      console.log(`  ${issues} required tool(s) missing — gates will SKIP.`);
      console.log('  Run "xp-gate install-tools --yes" to install.');
    }

    return issues;
  } catch {
    return 0;
  }
}

// #488: an unrecognised flag used to be silently ignored — the npm release
// that predates --sync-hooks made "doctor --sync-hooks" a silent no-op and the
// user believed a sync had happened. Fail loudly instead.
const KNOWN_FLAGS = ['--fix', '--sync-hooks', '--force', '--install-tools', '--json', '--format', '--refresh-env', '--brief'];

/**
 * The accepted flag surface of `doctor`, as a pure function.
 *
 * The reason this is not inline in `doctor()`: this contract is about which
 * combinations are accepted, and answering that by running the real command
 * would exercise the repair surface (`--sync-hooks` copies repo files over the
 * installed ones). A contract that can only be tested by mutating the machine
 * is a contract nobody tests.
 *
 * @returns {{errors: string[], fixMode: boolean, syncHooks: boolean, force: boolean, installToolsFlag: boolean, jsonMode: boolean}}
 */
/**
 * Reject flag combinations that would silently do nothing, or do the wrong thing.
 *
 * Each rule here exists because the combination was accepted and misled someone.
 * The recurring shape is a flag that only one code path reads: passing it alone was
 * accepted, printed nothing, and changed nothing (#488 Round 4 found this for
 * `--force`), which is indistinguishable from a repair that ran and found nothing
 * to do.
 *
 * @param {{fixMode: boolean, syncHooks: boolean, force: boolean,
 *   installToolsFlag: boolean, jsonMode: boolean, briefFlag: boolean}} f
 * @param {{formatGiven: boolean, formatValue: string|null}} format
 * @returns {string[]}
 */
/** `--format` accepts exactly these; anything else is a typo, not a mode. */
const FORMAT_VALUES = ['json', 'text'];

/**
 * Reject flag combinations that would silently do nothing, or do the wrong thing.
 *
 * Each rule exists because the combination was accepted and misled someone. The
 * recurring shape is a flag that only ONE code path reads: passing it alone was
 * accepted, printed nothing, and changed nothing (#488 Round 4 found this for
 * `--force`), which is indistinguishable from a repair that ran and found nothing
 * to do.
 *
 * The rules are DATA -- `{ when, messages }` -- rather than an `if` ladder. Each rule
 * is a sentence about a combination; the ladder made that five branches inside one
 * function and buried the sentences in control flow.
 *
 * @param {object} f parsed flags
 * @param {{formatGiven: boolean, formatValue: string|null}} format
 * @returns {string[]}
 */
/** A JSON report is a read; the repair surface writes. They cannot share a run. */
function isReadMixedWithRepair(f) {
  return f.jsonMode && (f.fixMode || f.syncHooks);
}

/** `--force` is read only by `--sync-hooks`, so alone it changes nothing. */
function isOrphanedForce(f) {
  return f.force && !f.syncHooks;
}

/** `--install-tools` is read only by `--fix`. */
function isOrphanedInstallTools(f) {
  return f.installToolsFlag && !f.fixMode;
}

/** `--brief` is a read-only fact dump and cannot carry a write flag. */
function isBriefWithWrite(f) {
  return f.briefFlag && (f.fixMode || f.syncHooks || f.installToolsFlag || f.force);
}

function validateFlagCombinations(f, format) {
  const formatProblem = format.formatGiven && !FORMAT_VALUES.includes(format.formatValue)
    ? [`Unknown --format value: ${format.formatValue || '(none)'} — expected ${FORMAT_VALUES.join(' or ')}`]
    : [];

  const rules = [
    {
      // A JSON report is a read; mixing it with the repair surface would put progress
      // prose into the stream a script is parsing.
      when: isReadMixedWithRepair(f),
      messages: ['--json/--format json cannot be combined with --fix or --sync-hooks'],
    },
    {
      when: isOrphanedForce(f),
      messages: [
        '--force is only read by --sync-hooks, where it overrides the divergence refusal and overwrites without a backup',
        'Pass --sync-hooks --force, or drop --force',
      ],
    },
    {
      when: isOrphanedInstallTools(f),
      messages: [
        '--install-tools is only read by --fix, and it is the only flag that installs toolchains onto this machine',
        'Pass --fix --install-tools, or drop --install-tools',
      ],
    },
    {
      // #653: --brief collapses exploratory probes into one cheap read. Users call it
      // often BECAUSE it is cheap, so a write smuggled in would compound state changes
      // instead of only latency.
      when: isBriefWithWrite(f),
      messages: ['--brief is a read-only fact dump and cannot be combined with --fix, --sync-hooks, --install-tools or --force'],
    },
  ];

  return [...formatProblem, ...rules.filter((r) => r.when).flatMap((r) => r.messages)];
}

function doctorFlagContract(args) {
  const errors = [];
  // One pass over argv, not eight `args.includes` calls. Each `includes` is a branch
  // to the complexity metric, and eight of them put this function at CCN 6 for no
  // reason: the flags are a SET, and a set is built in one pass.
  const present = new Set(args);

  // `--format` has THREE states, not two: absent (no opinion), present with a value,
  // and present with nothing after it (an error -- silently dropping the flag was
  // #488 AC-09). `indexOf` returns -1 when absent and -1 + 1 is 0, so a run without
  // `--format` used to read its own first flag as the format value and reject
  // `doctor --fix` as "unknown --format".
  const formatIndex = args.indexOf('--format');
  const formatGiven = formatIndex >= 0;
  const formatValue = formatGiven ? (args[formatIndex + 1] ?? null) : null;

  errors.push(...unknownFlagErrors(args, formatGiven));

  const flags = {
    fixMode: present.has('--fix'),
    syncHooks: present.has('--sync-hooks'),
    force: present.has('--force'),
    installToolsFlag: present.has('--install-tools'),
    refreshEnv: present.has('--refresh-env'),
    jsonMode: present.has('--json') || (formatGiven && formatValue === 'json'),
    briefFlag: present.has('--brief'),
  };
  errors.push(...validateFlagCombinations(flags, { formatGiven, formatValue }));

  return { errors, ...flags };
}

/**
 * Unknown-flag errors, if any.
 *
 * The `--format` VALUE is skipped: without that, `doctor --format json` would report
 * `json` itself as an unknown flag and the documented machine-readable mode could
 * never be reached (#304 promised it, nothing ever implemented it).
 *
 * @param {string[]} args
 * @param {boolean} formatGiven
 * @returns {string[]}
 */
function unknownFlagErrors(args, formatGiven) {
  const tokens = args.filter((a, i) => !(formatGiven && i > 0 && args[i - 1] === '--format'));
  const unknown = tokens.filter((a) => !KNOWN_FLAGS.includes(a));
  if (unknown.length === 0) return [];
  return [
    `Unknown flag(s) for doctor: ${unknown.join(', ')}`,
    `Supported flags: ${KNOWN_FLAGS.join(', ')}`,
  ];
}

/**
 * Report one sync result group: what was written, what was refused and why.
 *
 * The hook sync and the gate-module sync (#495) produced the same six-branch
 * printout, including word-for-word the refusal warning. They differ only in
 * the nouns, so the shape is here once and the callers supply those.
 *
 * @param {{synced: string[], skipped?: string[], refused: Array<{name: string, installedOnly: number, repoOnly: number}>, errors: string[], target?: string, syncedLabel?: string, refusedNouns?: string}} result
 * @returns {number} 1 when errors were reported, 0 otherwise
 */
function reportSyncResult(result) {
  if (result.errors.length > 0) {
    for (const err of result.errors) console.log(`  ✗ ${err}`);
    return 1;
  }
  if (result.synced.length > 0) {
    console.log(`  ✓ Synced ${result.synced.join(', ')} from githooks/ to ${result.target}`);
    console.log('    The updated hooks take effect on the next commit.');
  } else if (result.skipped) {
    console.log(`  ✓ Global hooks already match githooks/ (${result.skipped.join(', ') || 'nothing to sync'})`);
  }
  if (result.refused.length > 0) {
    console.log('');
    console.log(`  ⚠️  ${result.refused.length} ${result.refusedLabel} NOT synced — the installed copy`);
    console.log('     carries content githooks/ does not, so overwriting would delete work:');
    for (const r of result.refused) {
      console.log(`     - ${r.name}: install has ${r.installedOnly} unique line(s), githooks/ has ${r.repoOnly}`);
    }
    console.log('     Review them, then either fold the hardening into githooks/ or re-run --sync-hooks --force.');
    console.log('     Forcing overwrites the installed file, whose previous version is saved under backups/.');
  }
  return 0;
}

/**
 * Sync installed hooks and gate modules from the repo, reporting both.
 *
 * @param {boolean} force
 * @returns {number} 0 on success, 1 when either sync reported errors
 */
function runHookAndModuleSync(force) {
  const hookSync = syncGlobalHooksFromRepo({ force });
  const hookCode = reportSyncResult({
    synced: hookSync.synced,
    skipped: hookSync.skipped,
    refused: hookSync.refused,
    errors: hookSync.errors,
    target: hookSync.installedHooks,
    refusedLabel: 'shared library file(s)',
  });
  if (hookCode !== 0) return hookCode;
  if (hookSync.backups.length > 0) {
    console.log(`    Previous version(s) saved under ${path.join(hookSync.installedHooks, 'backups')}/ (${hookSync.backups.length} file(s)).`);
  }

  // #495: the gate modules are what the hook sources for Gates 3/4/7/8/9/10, so
  // syncing only the hook files left the executed surface untouched.
  const moduleSync = syncModulesFromRepo({ force });
  return reportSyncResult({
    synced: moduleSync.synced,
    refused: moduleSync.refused,
    errors: moduleSync.errors,
    target: moduleSync.installedAdapters,
    refusedLabel: 'module(s)',
  });
}


/**
 * The `--brief` answer: one cheap read of what this machine looks like.
 *
 * #653 designed `--brief` to replace a class of exploratory probes with a single
 * call, so it must stay cheap -- it loads one module and prints one summary.
 *
 * @param {boolean} jsonMode
 * @returns {Promise<void>} never returns a code; the caller sets the exit code
 */
function runBriefReport(jsonMode) {
  const { buildBriefReport } = require('./doctor-brief');
  const report = buildBriefReport({ cwd: process.cwd() });
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${report.summary}\n`);
  }
  process.exitCode = 0;
}

/**
 * Report that xp-gate is not installed, in whichever shape the caller asked for.
 *
 * Not an error: an uninstalled machine is a valid state, and `doctor` is the command
 * that tells you so.
 *
 * @param {boolean} jsonMode
 * @returns {number} exit code (always 0)
 */
function reportUninstalled(jsonMode) {
  if (jsonMode) {
    const skip = [{ name: 'Install', status: 'SKIP', detail: 'xp-gate is not installed' }];
    console.log(JSON.stringify(formatDoctorJson(skip, 0)));
    return 0;
  }
  console.log('xp-gate is not installed.');
  console.log('Run xp-gate init to install.');
  return 0;
}

/**
 * Fill in what a timed-out run could not reach, and check the flaky ledger.
 *
 * #495 Round 2: a timeout discards every check that had not reported yet,
 * INCLUDING the drift surface, so a timed-out result must never read as clean --
 * that is exactly the "stale modules, doctor green" outcome. The drift checks are
 * re-run synchronously here and the issue count is floored at 1.
 *
 * The flaky-quarantine expiry (#603) is a WARN, not a FAIL: an overdue ledger breaks
 * nothing at runtime, it only means an intentional gap outlived its intent.
 *
 * @param {boolean} timedOut
 * @param {Array} checks appended to
 * @param {number} issues current count
 * @returns {number} the issues this function contributes
 */
function coverIncompleteRun(timedOut, checks, issues) {
  let added = 0;

  if (timedOut) {
    const hookDrift = diagnoseHookDrift();
    const moduleDrift = diagnoseModuleDrift();
    checks.push(...hookDrift.checks, ...moduleDrift.checks);
    added += hookDrift.issues + moduleDrift.issues;
  }

  try {
    const flaky = diagnoseFlakyQuarantine({ repoRoot: process.cwd() });
    checks.push(...flaky.checks);
    added += flaky.issues;
  } catch (err) {
    // Surface the cause: a bare "could not be read" hid the real error and made this
    // look like a missing file rather than a bug in the check itself.
    const reason = err && err.message ? err.message : String(err);
    checks.push({ name: 'Flaky quarantine', status: 'SKIP', detail: `ledger check failed: ${reason}` });
  }

  return added;
}

/**
 * The checks that run after the report: upgrade, plugin and language tools.
 *
 * Kept as one function because a `--format json` run still has to execute all of it
 * (#488) -- the machine-readable mode changes what is PRINTED, not what is checked.
 * The upgrade probe is raced against a 3 s timeout and its failure is ignored: it
 * reaches the network, and a doctor that blocks on a slow registry is worse than one
 * that does not mention an available upgrade.
 *
 * @param {Array} checks appended to
 * @returns {Promise<{issues: number, langIssues: number}>} `langIssues` is returned
 *   separately because `--fix --install-tools` acts on it, and recomputing it
 *   would probe the toolchain twice.
 */
async function collectTrailing(checks) {
  try {
    const upgradePromise = diagnoseUpgrade();
    const upgradeTimeout = new Promise((resolve) => setTimeout(() => resolve(), UPGRADE_PROBE_TIMEOUT_MS));
    await Promise.race([upgradePromise, upgradeTimeout]);
  } catch {
    // Non-blocking: the upgrade hint is a convenience, never a verdict.
  }
  const trailing = await diagnoseOpenCodePlugin(checks);
  const langIssues = diagnoseLanguageTools();
  return { issues: trailing + langIssues, langIssues };
}

/**
 * Report missing language tools, and install them only on explicit opt-in.
 *
 * #502: installing a toolchain changes the MACHINE, not the repository, so it is
 * never a side effect of `--fix`. Without `--install-tools` this prints what is
 * missing and names the flag; with it, the install runs and a project config is
 * generated so the next run does not rediscover the same gaps.
 *
 * Failures are non-blocking: a package manager that cannot reach its registry must
 * not turn a diagnosis into an error.
 *
 * @param {{fixMode: boolean, installToolsFlag: boolean, langIssues: number}} opts
 */
function reportLanguageToolRepairs(opts) {
  const { fixMode, installToolsFlag, langIssues } = opts;
  if (!fixMode || langIssues <= 0) return;

  if (!installToolsFlag) {
    console.log(`\n  ${langIssues} language tool(s) are missing. --fix did not install them —`);
    console.log('  installing a toolchain changes the machine, so opt in with --install-tools (#502).');
    return;
  }

  try {
    const { detectProjectLanguages, getToolsForLanguages, installTool, generateProjectConfig } = require('./language-tools.js');
    const projectRoot = process.cwd();
    const { detected } = detectProjectLanguages(projectRoot);
    if (detected.length === 0) return;

    const toolStatus = getToolsForLanguages(detected);
    let installed = 0;
    for (const [lang, tools] of Object.entries(toolStatus)) {
      for (const t of tools) {
        if (t.status === 'missing' && installTool(t.tool).success) {
          console.log(`  \u2713 ${t.tool.name} (${lang}) installed`);
          installed++;
        }
      }
    }
    if (installed > 0) {
      console.log(`  ${installed} language tool(s) installed.`);
      generateProjectConfig(projectRoot, detected, toolStatus);
    }
  } catch {
    // Non-blocking: a package manager failure is not a diagnosis failure.
  }
}

/**
 * Run the diagnosis under a deadline, keeping whatever finished.
 *
 * #348: a stack of network/subprocess probes once took 43 s on Windows, so the whole
 * run needs a bound. #629: the naive `Promise.race` DISCARDED everything the
 * diagnosis had produced, so the same healthy install reported different results run
 * to run and a timed-out run lost the skills section entirely (scrapers read 0/12
 * installed skills). The live `progress` sink is what makes a deadline able to say
 * "these finished, those did not" instead of replacing the diagnosis with a
 * placeholder.
 *
 * The pending surfaces are named individually so the reader knows exactly which
 * conclusions are missing, not merely that "something timed out".
 *
 * @param {boolean} refreshEnv
 * @returns {Promise<{checks: Array, issues: number, timedOut: boolean}>}
 */
async function raceDiagnosis(refreshEnv) {
  const progress = { checks: [], getIssues: () => 0 };
  const diagnosisPromise = diagnoseAsync(refreshEnv, progress);

  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      const completed = Array.isArray(progress.checks) ? progress.checks : [];
      // #777: derive the pending set from the surface PATTERNS above, matched against
      // the names this run actually recorded. The previous form listed five labels and
      // none of them is a check name, so all five were reported missing every time --
      // next to the very lines showing them succeeding.
      const reported = completed.map((c) => c && c.name).filter(Boolean);
      const pending = REPORTED_SURFACE_PATTERNS
        .filter((re) => !reported.some((name) => re.test(name)))
        .map((re) => re.source.replace(/^\^|\$$/g, '').replace(/\\/g, ''));
      resolve(mergeTimedOutDiagnosis(
        { checks: completed, issues: progress.getIssues() },
        pending,
      ));
    }, GLOBAL_DIAGNOSIS_TIMEOUT_MS);
  });

  const result = await Promise.race([
    diagnosisPromise.then((r) => ({ ...r, timedOut: false })),
    timeoutPromise,
  ]);
  clearTimeout(timer);
  return { checks: result.checks, issues: result.issues, timedOut: result.timedOut };
}

/**
 * Run the explicitly requested hook/module sync.
 *
 * §4.13 (#451 REQ-2): `doctor --sync-hooks` exists because editing `githooks/` changes
 * nothing until the installed copies are refreshed -- the trap that made #451 read as
 * "my edit does nothing". A non-zero result stops the run: the diagnosis that follows
 * would describe the state the sync just failed to reach.
 *
 * @param {boolean} force
 * @returns {boolean} whether the sync succeeded
 */
function runExplicitSync(force) {
  return runHookAndModuleSync(force) === 0;
}

/**
 * Emit the machine-readable report.
 *
 * `--format json` means EXACTLY one JSON document on stdout, so the human report and
 * the trailing checks' own chatter are silenced while their results are still
 * collected into `checks`. Silencing by swapping `console.log` is the blunt way to do
 * it, and the `finally` is not optional: a throwing check would otherwise leave the
 * process unable to print anything at all.
 *
 * @param {Array} checks
 * @param {number} issues
 * @param {number} issues
 * @returns {Promise<number>} exit code
 */
async function emitJsonReport(checks, issues) {
  const say = console.log;
  console.log = () => {};
  try {
    // JSON mode is read-only by contract, so the language-tool count is discarded.
    issues += (await collectTrailing(checks)).issues;
  } finally {
    console.log = say;
  }
  console.log(JSON.stringify(formatDoctorJson(checks, issues)));
  return issues > 0 ? 1 : 0;
}

/**
 * Re-diagnose after `--fix` so the run reports the RESULT, not the intent.
 *
 * The post-fix race mirrors the pre-fix one, including its failure mode: a timeout
 * discards the drift surface, so the post-fix report must not read as "all clear".
 * The placeholder says the result is UNCONFIRMED, not clean -- otherwise a fix that
 * could not be verified would be indistinguishable from one that worked.
 *
 * @returns {Promise<void>}
 */
async function reportPostFixDiagnosis() {
  console.log('\nRe-running diagnosis after fix...');
  const postDiagPromise = diagnoseAsync();
  let postTimer = null;
  const postTimeout = new Promise((resolve) => {
    postTimer = setTimeout(() => resolve({
      checks: [{
        name: 'Post-fix diagnosis',
        status: 'WARN',
        detail: `Timed out after ${GLOBAL_DIAGNOSIS_TIMEOUT_MS / 1000}s — the fix result is unconfirmed, not clean`,
      }],
      issues: 1,
      timedOut: true,
    }), GLOBAL_DIAGNOSIS_TIMEOUT_MS);
  });

  const { checks: postChecks, timedOut: postTimedOut } = await Promise.race([
    postDiagPromise.then((r) => ({ ...r, timedOut: false })),
    postTimeout,
  ]);
  clearTimeout(postTimer);
  if (postTimedOut) {
    postChecks.push(...diagnoseHookDrift().checks, ...diagnoseModuleDrift().checks);
  }
  printReport(postChecks);
}

/**
 * Print the header and which hook files and gate modules actually execute.
 *
 * §4.13 (#451 REQ-3): the question "I edited `githooks/` but nothing changed" is
 * answered by printing the effective paths, not by asking the reader to work it out
 * from git config. #495 added the same for the gate modules the hook sources at
 * runtime, since those drift independently of the hook files.
 *
 * Human output only -- `--format json` puts one document on stdout and nothing else.
 */
function printEffectiveLayout() {
  console.log('XP-Gate Doctor');
  console.log('==============');
  printEffectiveHooks();
  printEffectiveModules();
}

/**
 * Handle the two ways a run can end before any diagnosis: `--brief`, and bad flags.
 *
 * `--brief` is checked FIRST and only when the flags are valid: it answers its own
 * question and never reads the diagnosis surface, so flagging an unrelated unknown
 * flag would be noise on a call designed to be cheap.
 *
 * @param {{briefFlag: boolean, errors: string[], jsonMode: boolean}} p
 * @returns {number|null} an exit code when the run ends here, else null
 */
function handlePreflight(p) {
  const { briefFlag, errors, jsonMode } = p;
  if (briefFlag && errors.length === 0) {
    runBriefReport(jsonMode);
    return process.exitCode ?? 0;
  }
  if (errors.length === 0) return null;
  for (const error of errors) console.error(error);
  return 1;
}

async function doctor(args) {
  const { errors, fixMode, syncHooks, force, installToolsFlag, jsonMode, refreshEnv, briefFlag } = doctorFlagContract(args);
  const preflight = handlePreflight({ briefFlag, errors, jsonMode });
  if (preflight !== null) return preflight;

  const config = getConfig();
  if (!jsonMode) printEffectiveLayout();
  // §4.8: mode === "uninstalled" → print "xp-gate is not installed"
  if (isUninstalledMode(config)) return reportUninstalled(jsonMode);

  if (syncHooks && !runExplicitSync(force)) return 1;
  if (fixMode && isActiveMode(config)) fixIssues(null, config, installToolsFlag);

  // Global timeout wrapper — ensures doctor completes within GLOBAL_DIAGNOSIS_TIMEOUT_MS
  // even if network/subprocess checks stack up (fix #348: 43s on Windows).
  // #629: give diagnoseAsync a live sink so a deadline can keep what finished.
  // Without it, `Promise.race` discarded the entire diagnosis -- so the SAME
  // healthy install reported different results run to run, and a timed-out run
  // lost the skills section entirely (scrapers read 0/12 installed skills).
  const diagnosis = await raceDiagnosis(refreshEnv);
  const { checks, timedOut } = diagnosis;
  let issues = diagnosis.issues;

  // A timeout discards every check that had not reported yet, including the
  // drift surface, so the raced result must never be allowed to read as clean
  // (#495 Round 2 -- this is the "stale modules, doctor green" outcome itself).
  issues += coverIncompleteRun(timedOut, checks, issues);

  if (jsonMode) return await emitJsonReport(checks, issues);

  printReport(checks);

  const trailing = await collectTrailing(checks);
  issues += trailing.issues;
  reportLanguageToolRepairs({ fixMode, installToolsFlag, langIssues: trailing.langIssues });



  if (issues === 0) {
    console.log('\n✓ All checks passed');
    return 0;
  }

  console.log(`\n✗ ${issues} issue(s) found`);

  if (fixMode && isActiveMode(config)) await reportPostFixDiagnosis();

  return issues > 0 ? 1 : 0;
}

function formatDoctorJson(checks, issues) {
  // missing_tools means "installable CLI tool absent" (#525 R1): the Spawn
  // capability WARN is environmental (host sandbox) and must not appear here,
  // or machine consumers would read a healthy machine as needing an install.
  const missing_tools = checks
    .filter(c => c.name !== 'Spawn capability' && (c.status === 'WARN' || c.status === 'FAIL'))
    .map(c => ({ name: c.name, detail: c.detail }));
  return {
    ok: issues === 0,
    issues,
    checks: checks.map(c => ({ name: c.name, status: c.status, detail: c.detail })),
    missing_tools,
  };
}

// ── doctor delphi (#414 REQ-3/REQ-6) ───────────────────────────────────
// Diagnoses the Delphi review chain end to end. Each check exists because a
// real failure was silent: drifted agent bindings looked like a working setup
// (B2), a stale skill copy made reinstall = downgrade (B4), and a missing
// runner script surfaced only as a failed review (B3).
/**
 * Check 2: Qoder Delphi agent bindings.
 *
 * Extracted from `doctorDelphi`, which measured CCN 81 over 235 lines by
 * holding five independent checks. Each one is its own question with its own
 * states, and inlining them made a failure impossible to locate.
 *
 * Reports through the caller's `add` so the check list stays one list.
 *
 * @param {(name: string, status: string, detail?: string) => void} add
 * @param {{projectDir?: string}} options
 */
/** The three Delphi expert roles, in the order every report lists them. */

/**
 * Work out which Delphi agent directory applies, and whether the native path is
 * even in use.
 *
 * Project-level agents (from `delphi-setup --local --project`) take precedence when
 * a complete set exists there, so `doctor` agrees with the repair command (#414 R1
 * FC-09).
 *
 * #646: when the machine is configured for the external channel only, the native
 * path is DISABLED BY CHOICE, not broken. Reporting FAIL there told external users
 * their working setup was broken and pointed them at a repair that reinstalls what
 * they just removed. Callers SKIP with the reason, so the line can never read green
 * either.
 *
 * The channel home is the directory CONTAINING `.config`: `resolveChannels()`
 * appends `<home>/.config/xp-gate/...`, so passing `.config` itself would look in
 * `.config/.config/xp-gate` and never find the file.
 *
 * @param {{projectDir?: string}} options
 * @returns {{nativeDisabled: boolean, channelResolution: object, agentsDir: string,
 *   agentsSource: string, agentDetails: string[]}} `channelResolution` is returned so
 *   the SKIP detail can name the channels and where they came from.
 */
/**
 * The verdict for the native path when the channels preference switched it off (#711).
 *
 * A SKIP alone could not tell "switched off cleanly" from "switched off but the files
 * are still there". The difference matters: Qoder still loads leftover `delphi-*.md` as
 * custom agents, and the repair is one command. So leftovers WARN.
 *
 * @param {string} agentsDir directory that may hold `delphi-*.md`
 * @param {{channels: string[], source: string}} channelResolution how channels resolved
 * @returns {[string, string]} status and detail
 */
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
  //
  // #646: when the machine is configured for the external channel only, the native
  // path is DISABLED BY CHOICE, not broken. Reporting FAIL here is what told external
  // users their working setup was broken and pointed them at a repair command that
  // reinstalls the thing they just removed. SKIP carries the reason so the line can
  // never be read as green either -- the same rule every other gate follows.
  const { nativeDisabled, channelResolution, agentsDir, agentsSource, agentDetails } = resolveAgentTarget(options);
  const { readQoderModelId } = require('./init.js');
  const agentIds = [];
  let agentsStatus = 'PASS';
  // #646: skip the whole native binding check when the machine is external-only.
  // The check exists to keep the native path healthy; when that path is switched off
  // by configuration there is nothing to keep healthy, and reporting its absence as
  // FAIL told users their working setup was broken.
  if (nativeDisabled) {
    add('Qoder Delphi agent bindings', ...disabledBindingVerdict(agentsDir, channelResolution));
  }
  for (const role of nativeDisabled ? [] : DELPHI_ROLES) {
    const outcome = inspectAgentBinding(role, agentsDir, readQoderModelId);
    if (!outcome.ok) agentsStatus = 'FAIL';
    agentDetails.push(outcome.detail);
    if (outcome.id) agentIds.push(outcome.id);
  }
  // Report every problem class independently: missing files, unparseable
  // bindings and duplicates can coexist, and each has a different remedy
  // (#414 R1 MI-02).
  //
  // #646: only when the native channel is actually enabled. Running this over an
  // empty agentIds (the disabled path) would compute `0 !== 3` and re-report the very
  // FAIL the SKIP above just replaced.
  if (!nativeDisabled) {
    if (agentIds.length !== DELPHI_ROLES.length) agentsStatus = 'FAIL';
    if (new Set(agentIds).size !== agentIds.length) {
      agentsStatus = 'FAIL';
      agentDetails.push('duplicate model binding across experts — three DISTINCT ids are required');
    }
    add('Qoder Delphi agent bindings', agentsStatus, agentDetails.join('; ') || 'all three bound');
  }
  // #711: the channel preference resolves, so far, from the machine config and
  // the env var. A project that puts `channels` in ITS OWN .delphi-config.json
  // gets no effect from it, and before this line got no warning either -- the
  // file looked authoritative and did nothing. Reported as its own row so the
  // fact is visible whether or not the native path is enabled.
  if (channelResolution.warning) {
    add('Delphi channel preference', 'WARN', channelResolution.warning);
  }
}

/**
 * Check 3: installed skill copies match what this version ships.
 *
 * A drifted installed copy is how "reinstall from an old local repo" became a
 * downgrade (#414 B4). Every bundled file is compared, not just SKILL.md --
 * the install script copies *.json and references/ too (#414 R1 MI-03).
 *
 * @param {(name: string, status: string, detail?: string) => void} add
 * @param {object} options
 * @returns {string} the resolved installed skill dir, which the runner-locate
 *   check below reads. Returning it keeps ONE resolution instead of duplicating
 *   the platform mapping at the second call site.
 */
/**
 * Every file in the bundled skill, relative to its root.
 *
 * A bundle we cannot read is reported as an EMPTY bundle, which the parity check
 * already treats as "every installed file is extra" -- a truthful, loud outcome.
 *
 * @param {string} dir
 * @param {string} [base]
 * @param {string[]} [out]
 * @returns {string[]}
 */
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
      const probed = await execWithTimeout('npm view @boyingliu01/xp-gate version', NPM_PROBE_TIMEOUT_MS);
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
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const profileName = raw.active_profile || 'default';
      const profile = raw.profiles && raw.profiles[profileName];
      if (!profile) {
        add(cfgLabel, 'FAIL', `profile "${profileName}" not found`);
      } else {
        const models = DELPHI_ROLES.map((r) => (profile.experts || {})[r] && profile.experts[r].model);
        const problems = delphiModelProblems(profile);
        if (problems.length > 0) {
          add(cfgLabel, 'FAIL', problems.join('; '));
        } else {
          // Always name the file that was actually read. Without it a user with
          // both scopes present cannot tell which one the review will use — the
          // exact ambiguity that made #684 hard to see.
          const scopeNote = usingGlobalConfig ? ` [global: ${cfgPath}]` : ` [project: ${cfgPath}]`;
          add(cfgLabel, 'PASS',
            `profile "${profileName}": ${models.join(' / ')}${scopeNote}`);
          // #574: non-local seats are reported, not blocked. The local-only rule
          // is an operator preference (the 2026-10-03 quota burn), so doctor
          // surfaces the cost exposure without failing a deliberately hosted
          // seat. The HARD enforcement lives in Gate MW, which binds evidence to
          // whatever this file declares rather than to a local- prefix.
          // `scripts/check_delphi_local_models.py` holds the same rule with the
          // same allowlist and exit code; doctor reports it here so the guard
          // finally has a caller (`xp-gate doctor delphi`) instead of existing
          // only in its own docstring.
          reportHostedSeats(add, models);
          // #712: a project may PIN the three seats. Absent means "no opinion",
          // which keeps every existing config's behaviour identical.
          if (Object.prototype.hasOwnProperty.call(raw, 'pinned_models')) {
            reportPinnedSeats(add, raw.pinned_models, models);
          }
        }
        reportConfigShadow({ add, cfgPath, globalConfigPath, models });
      }
    } catch (err) {
      add(cfgLabel, 'FAIL', `unparseable: ${err.message}`);
    }
  }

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
  add(`Node.js >= ${MIN_NODE_MAJOR}`, nodeMajor >= MIN_NODE_MAJOR ? 'PASS' : 'FAIL',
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
  checkDshChannelReadiness,
  reportUnreadablePath, reportStalePath, reportSyncResult,
  runHookAndModuleSync, staleSyncEntries,
  planStaleHookSync, reportBlockedHookSync, refreshSafeHooks,
  doctor, doctorDelphi, isXpGateFile, diagnoseLanguageTools, diagnoseCliTools, SIGNATURES, getHookSignatures, isXpGateHookContent,
  diagnoseOpenCodePlugin,
  fixVersionMismatch,
  fixTemplateDirMismatch,
  fixMissingHooks,
  fixCoreHooksPath,
  fixMissingAdapters,
  diagnoseTuiRegistration,
  fixTuiRegistration,
  ensureTuiRegistration,
  readTuiJson,
  formatDoctorJson,
  diagnoseHookDrift,
  mergeTimedOutDiagnosis,
  classifyHooksDir,
  syncGlobalHooksFromRepo,
  diagnoseModuleDrift,
  moduleDriftDetail,
  tokenDelta,
  diagnoseAuditLedger,
  syncModulesFromRepo,
  resolveExecutedModuleDirs,
  executedModulePath,
  repoModuleNames,
  copyGuardDecision,
  planStaleHookSync,
  doctorFlagContract,
  listExecutedModules,
  repoModuleSource,
  contentDelta,
  pathsEquivalent,
  checkSpawnCapability,
  execWithTimeout,
  EBUSY_ATTRIBUTION,
  probeToolInHookEnv,
  detectCliToolAsync,
  splitPathEntries,
  normalizeDirEntry,
  findStalePathEntries,
  buildRefreshedPath,
  parseRegQueryPath,
  readRegistryPath,
  diagnosePathStaleness,
};
