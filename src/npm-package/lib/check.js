// allow: SIZE_OK - check orchestration owns all gate wiring; large-file is covered by focused tests.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { principles } = require('./principles.js');
const { getGateInfo, runGate, resolveAlias, getAliases, GATE_NOT_RUN } = require('./gate-runner.js');
const checkScenarioModule = require('./check-scenario.js');
const {
  GATE_MANIFEST,
  buildLegacyToGateIds,
  buildCheckToGateIdMap,
  gateDisplayLabel,
  gateDisplayHeading,
} = require('./gate-manifest.js');
const vocabulary = require('./gate-vocabulary.js');
const { gateSpawnStdio } = require('./gate-stdio.js');
const { withPolicyMode, isPolicyOff } = require('./gate-policy-mode.js');
const { readExportedFindings } = require('./check-runner.js');
const { sanitizeString, sanitizeReport } = require('./report-sanitizer.js');
// Resolve the function at call time through the module object so tests can
// spy on runCheckScenario (review arch CI-01).
const runCheckScenario = (...args) => checkScenarioModule.runCheckScenario(...args);

/**
 * Resolve a token (gate ID or alias) to a canonical gate ID.
 * Returns null if unresolved.
 */
function resolveGateToken(token) {
  return resolveAlias(token);
}

/** Lazy access to gate-runner's helpers (avoid a load-cycle between the two modules). */
function gateRunnerLib() {
  return require('./gate-runner.js');
}

/**
 * Map a scenario check id to the legacy gate id that implements it.
 * Check ids are tool-level (`eslint`, `tsc`, `coverage`); legacy gate ids are
 * numbered/aliases (`1`, `9`, `5`, `M`, ...). Resolution goes through the
 * existing alias resolver first, then the small table for tool-level checks
 * that are nested inside a composite gate (eslint lives in gate 1, tsc is the
 * shared TypeScript check that gate-1/9/13 consume, coverage is gate 5's
 * coverage half, mutation is gate M).
 */
/** Windows command-line length ceiling for list arguments. */
const MAX_COMMAND_LINE_LENGTH = 32767;
/** Exit codes reported by gate scripts, derived from the unified vocabulary. */
const GATE_WARN_EXIT_CODE = vocabulary.exitCodeFromStatus(vocabulary.STATUS.WARN);
const GATE_FAIL_EXIT_CODE = vocabulary.exitCodeFromStatus(vocabulary.STATUS.BLOCK);
const GATE_ERROR_EXIT_CODE = vocabulary.exitCodeFromStatus(vocabulary.STATUS.ERROR);
/** Widths of the gate-id and description columns in the gate-list table. */
const GATE_ID_COL_WIDTH = 18;
const GATE_DESC_COL_WIDTH = 40;

/** Tool-level check -> legacy gate id, from the Single Manifest. */
const CHECK_TO_GATE = { ...GATE_MANIFEST.legacy.checkToGate };
/** Tool-level check -> canonical G-* gate id (display/report identity). */
const CHECK_TO_GATE_ID = buildCheckToGateIdMap(GATE_MANIFEST);

function resolveScenarioGate(gateRunner, checkId) {
  const gates = gateRunner.getAllGates();
  const direct = gates.find((g) => String(g.id) === String(checkId));
  if (direct) return direct;
  const mapped = CHECK_TO_GATE[checkId];
  if (mapped) {
    const byId = gates.find((g) => String(g.id) === String(mapped));
    if (byId) return byId;
  }
  const alias = gateRunner.resolveAlias(checkId);
  if (alias) return gates.find((g) => String(g.id) === String(alias)) || null;
  return null;
}

/** Set scenario-gate env (selectors, scope, shared results, findings file); return saved values. */
function selectScenarioGateEnv(checkId, mode, options, sharedResultEnv) {
  const saved = {};
  saved.coverageOpt = process.env.XP_GATE_GATE5_COVERAGE;
  if (checkId === 'tests' && options && options.coverage === true) process.env.XP_GATE_GATE5_COVERAGE = '1';
  else delete process.env.XP_GATE_GATE5_COVERAGE;
  saved.name = sharedResultEnv && sharedResultEnv.name ? sharedResultEnv.name : null;
  saved.prev = saved.name ? process.env[saved.name] : undefined;
  if (saved.name) process.env[saved.name] = sharedResultEnv.file;
  saved.sharedMap = process.env.XP_GATE_SHARED_RESULTS;
  if (sharedResultEnv && sharedResultEnv.map && Object.keys(sharedResultEnv.map).length > 0) {
    process.env.XP_GATE_SHARED_RESULTS = JSON.stringify(sharedResultEnv.map);
  } else {
    delete process.env.XP_GATE_SHARED_RESULTS;
  }
  saved.gateScope = process.env.GATE_SCOPE;
  process.env.GATE_SCOPE = mode === 'full' ? 'all' : 'diff';
  saved.selector = process.env.XP_GATE_GATE1_CHECK;
  if (checkId === 'eslint' || checkId === 'tsc') process.env.XP_GATE_GATE1_CHECK = checkId;
  else delete process.env.XP_GATE_GATE1_CHECK;
  saved.g5Selector = process.env.XP_GATE_GATE5_CHECK;
  if (checkId === 'tests' || checkId === 'coverage') process.env.XP_GATE_GATE5_CHECK = checkId;
  else delete process.env.XP_GATE_GATE5_CHECK;
  saved.findings = process.env.XP_GATE_FINDINGS_FILE;
  saved.findingsFile = path.join(os.tmpdir(), `xp-gate-findings-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  // A fresh random path should not exist, but remove any stale file before the
  // gate runs so a failed gate cannot inherit an earlier run's findings.
  try { fs.unlinkSync(saved.findingsFile); } catch { /* absent is expected */ }
  // Gate 5 runs the project's test suite, whose tests may invoke the gate
  // engine themselves. Handing them this outer check's findings path lets a
  // nested gate write its findings into the wrong result (measured: a Gate 3
  // fixture path appeared as G-TEST's only finding). Gate 5 exports no
  // findings of its own, so it runs without the handoff.
  if (checkId === 'tests' || checkId === 'coverage') delete process.env.XP_GATE_FINDINGS_FILE;
  else process.env.XP_GATE_FINDINGS_FILE = saved.findingsFile;
  return saved;
}

/** Restore scenario-gate env saved by selectScenarioGateEnv. */
function restoreScenarioGateEnv(saved, findingsFile) {
  if (saved.selector === undefined) delete process.env.XP_GATE_GATE1_CHECK;
  else process.env.XP_GATE_GATE1_CHECK = saved.selector;
  if (saved.g5Selector === undefined) delete process.env.XP_GATE_GATE5_CHECK;
  else process.env.XP_GATE_GATE5_CHECK = saved.g5Selector;
  if (saved.findings === undefined) delete process.env.XP_GATE_FINDINGS_FILE;
  else process.env.XP_GATE_FINDINGS_FILE = saved.findings;
  if (saved.sharedMap === undefined) delete process.env.XP_GATE_SHARED_RESULTS;
  else process.env.XP_GATE_SHARED_RESULTS = saved.sharedMap;
  if (saved.gateScope === undefined) delete process.env.GATE_SCOPE;
  else process.env.GATE_SCOPE = saved.gateScope;
  if (saved.coverageOpt === undefined) delete process.env.XP_GATE_GATE5_COVERAGE;
  else process.env.XP_GATE_GATE5_COVERAGE = saved.coverageOpt;
  try { fs.unlinkSync(findingsFile); } catch { /* absent is fine */ }
  if (saved.name) {
    if (saved.prev === undefined) delete process.env[saved.name];
    else process.env[saved.name] = saved.prev;
  }
}

/** Run a bash gate body with status/detail/metric files and clean them up. */
function runBashGateWithStatus(gateId, invoke) {
  const { statusFile, detailFile, metricsFile, restore } = useGateStatusFile(gateId);
  try {
    const code = invoke();
    const verdict = statusOverride(code, statusFile);
    recordScenarioGateDetail(gateId, detailFile);
    const metrics = readGateMetrics(metricsFile);
    if (metrics) scenarioGateMetrics.set(String(gateId), metrics);
    return { code, verdict };
  } finally {
    restore();
  }
}

/**
 * A push-only gate has a bash entry body. Returns its verdict, or null when
 * there is no body (fall through to the normal runner).
 */
function runPrePushOnlyGate(gate, gateRunner, t, bashOpts) {
  if (!gate.prePushOnly || !gateRunner || typeof gateRunner.runBashGate !== 'function') return null;
  const before = new Map(scenarioGateDetails);
  let ran = false;
  try {
    const { code, verdict } = runBashGateWithStatus(gate.id, () => gateRunner.runBashGate(gate.id, t, bashOpts));
    if (code !== GATE_NOT_RUN) {
      ran = true;
      return verdict;
    }
  } finally {
    if (!ran) {
      scenarioGateDetails.clear();
      for (const [k, v] of before) scenarioGateDetails.set(k, v);
    }
  }
  return null;
}

/** Run a hook-context bash gate with XP_GATE_ONLY_GATE temporarily cleared. */
function runHookContextGate(gate, gateRunner, t, bashOpts) {
  const prevOnly = process.env.XP_GATE_ONLY_GATE;
  const prevState = process.env.XP_GATE_ONLY_GATE_STATE;
  delete process.env.XP_GATE_ONLY_GATE;
  delete process.env.XP_GATE_ONLY_GATE_STATE;
  try {
    return runBashGateWithStatus(gate.id, () => gateRunner.runBashGate(gate.id, t, bashOpts)).verdict;
  } finally {
    if (prevOnly === undefined) delete process.env.XP_GATE_ONLY_GATE; else process.env.XP_GATE_ONLY_GATE = prevOnly;
    if (prevState === undefined) delete process.env.XP_GATE_ONLY_GATE_STATE; else process.env.XP_GATE_ONLY_GATE_STATE = prevState;
  }
}

/** TS gates report PASS/SKIP/WARN as exit 0 and write the verdict to a file. */
async function runTsScenarioGate(gate, gateRunner, t, opts) {
  const { statusFile, detailFile, metricsFile, restore } = useGateStatusFile(gate.id);
  try {
    const code = await gateRunner.runGate(gate.id, t, opts || {});
    const verdict = statusOverride(code, statusFile);
    recordScenarioGateDetail(gate.id, detailFile);
    const metrics = readGateMetrics(metricsFile);
    if (metrics) scenarioGateMetrics.set(String(gate.id), metrics);
    return verdict;
  } finally {
    restore();
  }
}

/** Run one scenario gate: pre-push hook for push-only gates, else the normal runner. */
async function runScenarioGate(gate, gateRunner, pathArg, t, opts) {
  // check --all asks for the whole tracked tree; gated scenarios keep the
  // pushed/staged change set supplied by the hook environment.
  const bashOpts = opts && opts.allMode ? { scope: opts.scope || 'all' } : {};
  const prePushVerdict = runPrePushOnlyGate(gate, gateRunner, t, bashOpts);
  if (prePushVerdict !== null) return prePushVerdict;
  const inv = gateRunner.describeGateInvocation(gate.id);
  if (inv && inv.needsHookContext) return runHookContextGate(gate, gateRunner, t, bashOpts);
  return runTsScenarioGate(gate, gateRunner, t, opts);
}

/** Gate id -> reason detail captured from its status/detail files this run. */
const scenarioGateDetails = new Map();

/** Gate id -> numeric metrics the body exported this run (name=value lines). */
const scenarioGateMetrics = new Map();

/** Remember the gate body's own reason for the scenario verdict line. */
function recordScenarioGateDetail(gateId, detailFile) {
  let detail = '';
  try { detail = fs.readFileSync(detailFile, 'utf8').trim(); } catch { /* none written */ }
  try { fs.unlinkSync(detailFile); } catch { /* gone */ }
  if (detail) scenarioGateDetails.set(String(gateId), detail);
}

/** Point XP_GATE_STATUS_FILE/XP_GATE_DETAIL_FILE at temp files for one bash gate body. */
function useGateStatusFile(gateId) {
  const statusFile = path.join(os.tmpdir(), `xp-gate-status-${process.pid}-scenario-${gateId}.txt`);
  const detailFile = path.join(os.tmpdir(), `xp-gate-detail-${process.pid}-scenario-${gateId}.txt`);
  const metricsFile = path.join(os.tmpdir(), `xp-gate-metrics-${process.pid}-scenario-${gateId}.txt`);
  const prev = process.env.XP_GATE_STATUS_FILE;
  const prevDetail = process.env.XP_GATE_DETAIL_FILE;
  const prevMetrics = process.env.XP_GATE_METRICS_FILE;
  process.env.XP_GATE_STATUS_FILE = statusFile;
  process.env.XP_GATE_DETAIL_FILE = detailFile;
  process.env.XP_GATE_METRICS_FILE = metricsFile;
  return {
    statusFile,
    detailFile,
    metricsFile,
    restore() {
      if (prev === undefined) delete process.env.XP_GATE_STATUS_FILE;
      else process.env.XP_GATE_STATUS_FILE = prev;
      if (prevDetail === undefined) delete process.env.XP_GATE_DETAIL_FILE;
      else process.env.XP_GATE_DETAIL_FILE = prevDetail;
      if (prevMetrics === undefined) delete process.env.XP_GATE_METRICS_FILE;
      else process.env.XP_GATE_METRICS_FILE = prevMetrics;
    },
  };
}

/** Parse "name=value" lines from a gate body's metrics file into {name: number}. */
function readGateMetrics(metricsFile) {
  let raw = '';
  try { raw = fs.readFileSync(metricsFile, 'utf8'); } catch { /* none written */ }
  try { fs.unlinkSync(metricsFile); } catch { /* gone */ }
  const metrics = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = Number(line.slice(idx + 1).trim());
    if (!name || !Number.isFinite(value)) continue;
    metrics[name] = value;
  }
  return Object.keys(metrics).length > 0 ? metrics : null;
}

/**
 * Let a gate body's recorded status refine a CLEAN process exit. A non-zero
 * exit is an actual failure and must never be downgraded to SKIP/NOT_RUN by a
 * stale status variable: a test failure that returned 1 while GATE_5_STATUS
 * still held SKIP was reported as "did not run", hiding the red suite.
 */
function verdictFromGateStatus(code, status) {
  if (!status || code !== 0) return code;
  const fromStatus = verdictFromStatusFile(status);
  return fromStatus === 0 ? code : fromStatus;
}

/** Apply the gate body's own verdict (SKIP/WARN/BLOCK) over an exit-0 result. */
function statusOverride(code, statusFile) {
  let status;
  try { status = fs.readFileSync(statusFile, 'utf8').trim(); } catch { /* none written */ }
  try { fs.unlinkSync(statusFile); } catch { /* gone */ }
  return verdictFromGateStatus(code, status);
}

/** Resolve changed files + per-status name lists for a scenario (git, cached). */
function createChangeSetResolver(pathArg, scenario) {
  const { spawnSync: spRun } = require('node:child_process');
  const gitRun = (args) => {
    const r = spRun('git', args, { cwd: pathArg, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  };
  // Single source for the pre-push range: base-branch merge-base, else upstream,
  // else HEAD~1, else root. Lazy: only pre-push pays the git spawns (MC-04).
  let prePushRangeCache = null;
  const prePushRange = () => {
    if (prePushRangeCache) return prePushRangeCache;
    const current = spRun('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: pathArg, encoding: 'utf8' });
    const onBranch = current.status === 0 ? current.stdout.trim() : '';
    for (const base of ['origin/main', 'origin/master', 'main', 'master']) {
      if (base === onBranch) continue; // pushing the base branch itself: diff is empty, not "this change"
      const mb = spRun('git', ['merge-base', 'HEAD', base], { cwd: pathArg, encoding: 'utf8' });
      if (mb.status === 0 && mb.stdout.trim()) { prePushRangeCache = { spec: `${mb.stdout.trim()}...HEAD`, kind: 'range' }; return prePushRangeCache; }
    }
    const up = spRun('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { cwd: pathArg, encoding: 'utf8' });
    if (up.status === 0 && up.stdout.trim()) { prePushRangeCache = { spec: `${up.stdout.trim()}...HEAD`, kind: 'range' }; return prePushRangeCache; }
    const parent = spRun('git', ['rev-parse', '--verify', 'HEAD~1'], { cwd: pathArg });
    if (parent.status === 0) { prePushRangeCache = { spec: 'HEAD~1...HEAD', kind: 'range' }; return prePushRangeCache; }
    prePushRangeCache = { spec: null, kind: 'root' };
    return prePushRangeCache;
  };
  const diffNamesCache = new Map();
  const diffNames = (filter) => {
    if (diffNamesCache.has(filter)) return diffNamesCache.get(filter);
    const range = prePushRange();
    const names = range.kind === 'root'
      ? gitRun(['diff-tree', '--root', '-r', '--name-only', '--no-commit-id', `--diff-filter=${filter}`, 'HEAD'])
      : gitRun(['diff', '--name-only', `--diff-filter=${filter}`, range.spec]);
    diffNamesCache.set(filter, names);
    return names;
  };
  // Boy Scout needs the changed-file set: staged diff first, worktree-vs-HEAD fallback.
  const changedFiles = (() => {
    if (scenario === 'pre-push') return diffNames('ACM');
    const staged = gitRun(['diff', '--cached', '--name-only', '--diff-filter=ACM']);
    if (staged.length > 0) return staged;
    return gitRun(['diff', 'HEAD', '--name-only', '--diff-filter=ACM']);
  })();
  return { changedFiles, diffNames };
}

/** Set/clear the staged handoff env for the scenario (32767-char cap with degrade). */
function setupScenarioStagedEnv(scenario, changedFiles, diffNames) {
  if (scenario !== 'pre-push') {
    // Non-pre-push judge the staged index; an ambient XP_STAGED_ACM must not leak.
    delete process.env.XP_STAGED_ACM;
    for (const letter of ['A', 'D', 'M']) delete process.env[`XP_GATE_STAGED_${letter}`];
    return;
  }
  // #809: env var capped at 32767 chars (Windows limit); over the cap degrade as
  // a whole and warn (FC-02). Set-but-empty means "explicitly no pushed changes"
  // (FC-03), not a fallback to the staged index.
  const stagedList = changedFiles.join('\n');
  const tooLong = stagedList.length > MAX_COMMAND_LINE_LENGTH;
  if (tooLong) {
    delete process.env.XP_STAGED_ACM;
    console.error('[xp-gate check --scenario pre-push] change list exceeds the Windows 32767-char env limit; gate bodies fall back to the staged index (degraded)');
  } else {
    process.env.XP_STAGED_ACM = stagedList;
  }
  // Status-split lists for A/D/M gates, derived from the same pushed range (FC-01).
  // One-set invariant (MA-03/CI-01): if ANY list overflows, withdraw the WHOLE
  // handoff — never a mix of pushed A/M and staged D in one gate-5 run.
  let anyListTooLong = false;
  for (const letter of ['A', 'D', 'M']) {
    if (diffNames(letter).join('\n').length > MAX_COMMAND_LINE_LENGTH) anyListTooLong = true;
  }
  if (tooLong || anyListTooLong) {
    for (const letter of ['A', 'D', 'M']) delete process.env[`XP_GATE_STAGED_${letter}`];
    if (anyListTooLong) {
      delete process.env.XP_STAGED_ACM;
      console.error('[xp-gate check --scenario pre-push] a status list exceeds the 32767-char env limit; whole change-set handoff withdrawn, gate bodies fall back to the staged index (degraded)');
    }
  } else {
    for (const letter of ['A', 'D', 'M']) {
      process.env[`XP_GATE_STAGED_${letter}`] = diffNames(letter).join('\n');
    }
  }
}

/** Build the scenario runner closure (env isolate + gate dispatch). */
/**
 * True when every pushed ref is a tag pointing at a commit already published on
 * the base branch (legacy #491 rule: "a tag carries no code beyond the commit
 * it points at"). Reads XP_GATE_PUSH_REFS ("<ref> <sha>" lines, exported by the
 * pre-push hook). A commit only on a side branch is NOT published.
 */
function gitQuery(pathArg, args) {
  const { spawnSync } = require('node:child_process');
  try {
    const result = spawnSync('git', args, { cwd: pathArg, encoding: 'utf8' });
    if (result.error) return { ok: false, stdout: '' };
    return { ok: result.status === 0, stdout: result.stdout || '' };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function pushedRefsArePublishedTags(pathArg) {
  const raw = process.env.XP_GATE_PUSH_REFS;
  if (!raw || !raw.trim()) return false;
  let base = null;
  for (const cand of ['origin/main', 'origin/master']) {
    if (gitQuery(pathArg, ['rev-parse', '--verify', cand]).ok) { base = cand; break; }
  }
  if (!base) return false;
  for (const line of raw.split('\n')) {
    const [ref, sha] = line.trim().split(/\s+/);
    if (!ref) continue;
    if (!ref.startsWith('refs/tags/')) return false;
    if (!sha) return false;
    const commit = gitQuery(pathArg, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (!commit.ok) return false;
    const anc = gitQuery(pathArg, ['merge-base', '--is-ancestor', commit.stdout.trim(), base]);
    if (!anc.ok) return false;
  }
  return true;
}

function makeScenarioRunner(gateRunner, pathArg, runGateAsCheck) {
  return async ({ check: checkId, mode, sharedResultEnv, options }) => {
    const gate = resolveScenarioGate(gateRunner, checkId);
    if (!gate) return { check: checkId, mode, status: 'error', errors: 0, warnings: 0, findings: [], duration_ms: 0, detail: `no gate for check ${checkId}` };
    const ctx = selectScenarioGateEnv(checkId, mode, options, sharedResultEnv);
    const findingsFile = ctx.findingsFile;
    try {
      if (checkId === 'code-walkthrough' && pushedRefsArePublishedTags(pathArg)) {
        return {
          check: checkId, mode, status: 'not_applicable', errors: 0, warnings: 0, findings: [],
          duration_ms: 0, detail: 'tag_on_published_commit (no new code content)',
        };
      }
      const result = await runGateAsCheck({
        check: checkId, mode, target: pathArg, findingsFile,
        run: (t, opts) => runScenarioGate(gate, gateRunner, pathArg, t, opts),
      });
      const metrics = scenarioGateMetrics.get(String(gate.id));
      if (metrics) {
        scenarioGateMetrics.delete(String(gate.id));
        result.metrics = { ...(result.metrics || {}), ...metrics };
      }
      return result;
    } finally {
      restoreScenarioGateEnv(ctx, findingsFile);
    }
  };
}

/** Report pre-commit/pre-push gates not in this scenario as "not run, not a pass". */
function reportNotInScenarioGates(scenario, result, gateRunner, onlySelection = null) {
  try {
    const { loadRegistry, parseRegistry } = require('./gate-identity.js');
    // Derive scenario gates from the registry hook column (config-derived, S6).
    const rows = parseRegistry(loadRegistry().text);
    const scenarioHook = scenario === 'pre-push' ? 'pre-push' : 'pre-commit';
    const plannedGates = new Set();
    for (const key of Object.keys(result.results || {})) {
      const g = resolveScenarioGate(gateRunner, key.split('/')[0]);
      if (g) plannedGates.add(String(g.id));
    }
    // With XP_GATE_ONLY_GATE the deselected gates were NOT run because the
    // caller asked for a subset, not because this scenario omits them. Report
    // the selection explicitly instead of mislabelling them "not-in-scenario".
    if (onlySelection && onlySelection.tokens.length > 0) {
      console.log(`[xp-gate check --scenario ${scenario}] XP_GATE_ONLY_GATE=${onlySelection.tokens.join(',')} (subset run; deselected gates not run, not a pass)`);
      if (onlySelection.unknown.length > 0) {
        console.log(`[xp-gate check --scenario ${scenario}] XP_GATE_ONLY_GATE named unknown gate(s) (ignored): ${onlySelection.unknown.join(', ')}`);
      }
      const selectedIds = onlySelection.gates.map(String);
      const missingSelected = selectedIds.filter((id) => !plannedGates.has(id));
      if (missingSelected.length > 0) {
        console.log(`[xp-gate check --scenario ${scenario}] XP_GATE_ONLY_GATE gate(s) not part of this scenario (not run, not a pass): ${missingSelected.join(', ')}`);
      }
      return;
    }
    const missing = [];
    for (const row of rows) {
      if (row.hook !== scenarioHook || row.hook === 'cli') continue;
      if (plannedGates.has(String(row.number))) continue;
      const canonical = (row.gates || []).length > 0 ? row.gates.join('/') : String(row.number);
      missing.push(canonical);
    }
    if (missing.length > 0) console.log(`[xp-gate check --scenario ${scenario}] not-in-scenario (not run, not a pass): ${missing.join(', ')}`);
  } catch {
    /* gate identity unavailable: the scenario run itself already decided */
  }
}

/** Row number of a G-* gate id, from the manifest registry rows (first match wins). */
function rowNumberForGateId(gateId) {
  const wanted = String(gateId).trim().toLowerCase();
  for (const row of GATE_MANIFEST.legacy.registryRows) {
    for (const gid of row.gates || []) {
      if (String(gid).toLowerCase() === wanted) return String(row.number);
    }
  }
  return null;
}

/**
 * Turn XP_GATE_ONLY_GATE tokens into the legacy gate ids used by scenario
 * configs (`G-ARCH` -> `6`).
 *
 * A scenario config names gates by the manifest's legacy row numbers (`6`,
 * `MW`), not by G-* canonical ids, so G-* tokens map through the manifest
 * registry rows and legacy ids through the alias resolver. `check:<id>` names a
 * single tool-level check inside a composite gate (eslint/tsc share gate 1;
 * tests/coverage share gate 5). Unknown tokens are collected, never silently
 * dropped.
 */
function resolveOnlyGateSelection(gateRunner, tokens) {
  const gates = [];
  const checks = [];
  const unknown = [];
  for (const token of tokens || []) {
    const raw = String(token).trim();
    if (!raw) continue;
    const [prefix, alias] = raw.split(':');
    if (prefix === 'check' && alias) {
      if (CHECK_TO_GATE[alias] || resolveScenarioGate(gateRunner, alias)) checks.push(alias);
      else unknown.push(raw);
      continue;
    }
    if (/^G-[A-Z0-9-]+$/i.test(raw)) {
      const rowNo = rowNumberForGateId(raw) || gateRunner.resolveAlias(raw);
      if (rowNo) gates.push(String(rowNo));
      else unknown.push(raw);
      continue;
    }
    const resolved = gateRunner.resolveAlias(raw);
    if (resolved) gates.push(String(resolved));
    else unknown.push(raw);
  }
  const unique = [...new Set(gates)];
  return { gates: unique, checks, unknown, tokens: [...(tokens || [])] };
}

/** Stamp the scenario run start so a later coverage check can recognize the
 * report produced by the earlier tests check in the same scenario run. */
async function withRunStart(fn) {
  const prev = process.env.XP_GATE_RUN_START;
  process.env.XP_GATE_RUN_START = String(Date.now());
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.XP_GATE_RUN_START;
    else process.env.XP_GATE_RUN_START = prev;
  }
}

async function runScenario(scenario, target, options = {}) {
  const { runGateAsCheck } = require('./check-runner.js');
  const gateRunner = require('./gate-runner.js');
  const { parseOnlyGateSelector } = require('./check-scenario.js');
  const pathArg = target || process.cwd();
  const { changedFiles, diffNames } = createChangeSetResolver(pathArg, scenario);
  // The bash gate bodies build CHANGED_FILES from git diff --cached unless
  // XP_STAGED_ACM is set. In the pre-push scenario the staged index is the
  // WRONG set (the pushed commits are), so hand the scenario's own change set
  // through that documented env for every gate body call (review CI-02).
  const previousStagedAcm = process.env.XP_STAGED_ACM;
  const prevStagedList = {};
  for (const letter of ['A', 'D', 'M']) prevStagedList[letter] = process.env[`XP_GATE_STAGED_${letter}`];
  const onlyRaw = options.onlyGate !== undefined ? options.onlyGate : process.env.XP_GATE_ONLY_GATE;
  const onlyTokens = parseOnlyGateSelector(onlyRaw);
  const selection = onlyTokens ? resolveOnlyGateSelection(gateRunner, onlyTokens) : null;
  let result;
  try {
    setupScenarioStagedEnv(scenario, changedFiles, diffNames);
    result = await withRunStart(() => withPolicyMode('on', () => runCheckScenario({
      scenario,
      repoRoot: pathArg,
      changedFiles,
      runner: makeScenarioRunner(gateRunner, pathArg, runGateAsCheck),
      onlyGate: selection
        ? [...selection.gates, ...selection.checks]
        : null,
    })));
  } finally {
    if (previousStagedAcm === undefined) delete process.env.XP_STAGED_ACM;
    else process.env.XP_STAGED_ACM = previousStagedAcm;
    for (const letter of ['A', 'D', 'M']) {
      const prev = prevStagedList[letter];
      if (prev === undefined) delete process.env[`XP_GATE_STAGED_${letter}`];
      else process.env[`XP_GATE_STAGED_${letter}`] = prev;
    }
  }
  // Audit contract (AC-7): an unexecuted gate must have a reason. Name every
  // pre-commit gate whose check is not part of this scenario so "did not run"
  // is explicit and never mistaken for a pass.
  reportNotInScenarioGates(scenario, result, gateRunner, selection);
  reportScenarioGateVerdicts(scenario, result, gateRunner);
  if (scenario === 'pre-push') writeScenarioPrePushReport(result, pathArg);
  return result.exitCode;
}

/**
 * Write the pre-push report from the scenario results (TC-01).
 *
 * The default pre-push path runs the scenario orchestrator and exits 0; the
 * legacy EXIT trap still writes `.xp-gate/reports/pre-push/<ts>.json` from the
 * `GATE_*` variables the scenario path never populates, so a passing push was
 * journaled as all-SKIP. Write the same report shape from the scenario's own
 * gate verdicts instead, so the journal matches what actually ran.
 *
 * @param {object} result the runCheckScenario result
 * @param {string} pathArg repository root
 */
/** Name for one scenario report row; lookup failure leaves the raw gate name. */
function scenarioReportGateName(gateRunner, id, canonical, gateName) {
  try {
    const info = gateRunner.getGateInfo(id) || gateRunner.getGateInfo(canonical) || gateRunner.getGateInfo(gateName);
    if (info && info.name) return info.name;
  } catch { /* name is advisory */ }
  return gateName;
}

/** One gate's persisted pre-push row (canonical id, name, status, details). */
function buildPrePushReportRow(gateName, gateResult, gateRunner) {
  const canonical = GATE_MANIFEST.gates[gateName]
    ? gateName
    : (buildLegacyToGateIds(GATE_MANIFEST)[String(gateName)] || [])[0] || gateName;
  const id = rowNumberForGateId(canonical) || rowNumberForGateId(gateName) || gateName;
  const name = scenarioReportGateName(gateRunner, id, canonical, gateName);
  const status = gateResult && gateResult.status ? gateResult.status : 'ERROR';
  const failure = gateResult && Array.isArray(gateResult.failures) && gateResult.failures.length > 0
    ? gateResult.failures[0] : null;
  const detail = (failure && (failure.detail || failure.code))
    || scenarioGateDetails.get(String(id)) || scenarioGateDetails.get(String(gateName))
    || (typeof gateRunner.getGateSkipDetail === 'function' ? gateRunner.getGateSkipDetail(id) : '')
    || '';
  const details = {};
  if (status === 'SKIP' || status === 'NOT_CHECKED') details.skip_reason = detail || 'reason_not_recorded';
  else if (detail) details.detail = detail;
  return { id: String(canonical), name, status, details };
}

/** Branch and HEAD of the repository the report describes. */
function readGitReportMeta(pathArg) {
  let branch = '';
  let commit = '';
  try {
    const { execFileSync } = require('node:child_process');
    branch = execFileSync('git', ['branch', '--show-current'], { cwd: pathArg, encoding: 'utf8' }).trim();
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pathArg, encoding: 'utf8' }).trim();
  } catch { /* report is advisory */ }
  return { branch, commit };
}

/** Persist the pre-push report; a write failure must not change the verdict. */
function savePrePushReport(reportDir, reportFile, report) {
  try {
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  } catch { /* advisory journal: a write failure must not change the verdict */ }
}

function writeScenarioPrePushReport(result, pathArg) {
  const gatesObj = result && result.gates ? result.gates : {};
  if (Object.keys(gatesObj).length === 0) return;
  const gateRunner = require('./gate-runner.js');
  const rows = Object.entries(gatesObj)
    .map(([gateName, gateResult]) => buildPrePushReportRow(gateName, gateResult, gateRunner));
  const { branch, commit } = readGitReportMeta(pathArg);
  const now = new Date();
  const iso = now.toISOString().replace(/\.\d+Z$/, 'Z');
  const reportDir = path.join(pathArg, '.xp-gate', 'reports', 'pre-push');
  // Same name shape as the legacy trap (`%Y-%m-%d-%H%M%S.json`) so readers
  // that sort the directory by name order both writers' journals together.
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19).replace(/:/g, '');
  const reportFile = path.join(reportDir, `${datePart}-${timePart}.json`);
  const failed = rows.filter((r) => r.status === 'FAIL' || r.status === 'ERROR').length;
  // The legacy writer measured a wall-clock run duration; the scenario report
  // sums its per-check durations (a real number when at least one check ran,
  // omitted as null rather than a fabricated 0 when none did).
  const checkResults = result && result.results ? Object.values(result.results) : [];
  const measured = checkResults.reduce((n, r) => n + (typeof r.duration_ms === 'number' ? r.duration_ms : 0), 0);
  const durationMs = checkResults.length > 0 ? measured : null;
  const report = {
    timestamp: iso,
    trigger: 'pre-push',
    branch,
    commit,
    scenario: 'pre-push',
    duration_ms: durationMs,
    changed_files: [],
    // gates_passed: the count of PASS rows (the legacy writer scored through
    // prepush-score.py; the scenario report fills the count it can derive).
    overall: { score: null, score_scope: null, gates_passed: rows.filter((r) => r.status === 'PASS').length, gates_total: rows.length, verdict: result.exitCode === 0 ? 'PASS' : 'BLOCKED' },
    gates: rows,
    warnings: [],
    errors: failed > 0 ? [`${failed} gate(s) did not pass`] : [],
  };
  savePrePushReport(reportDir, reportFile, sanitizeReport(report));
}

/**
 * Print one verdict line per gate the scenario evaluated, e.g.
 *
 *   [xp-gate check --scenario pre-commit] gate 6 = FAIL (layer_violation_forbidden_import)
 *
 * The legacy chain writes GATE_N_STATUS variables that `generate_quality_report`
 * reads; the scenario path has no such variables in the hook process, so the
 * quality report it leaves behind is all-SKIP. This line is the scenario
 * path's own machine-readable verdict surface (the meta-gate corpus and any
 * log parser read it).
 */
function reportScenarioGateVerdicts(scenario, result, gateRunner) {
  const gates = result.gates || {};
  for (const [gateName, gateResult] of Object.entries(gates)) {
    // Scenario verdict lines are a user-visible identity surface: print the
    // canonical G-* id, while keeping the legacy row lookup for skip details.
    const canonical = GATE_MANIFEST.gates[gateName]
      ? gateName
      : (buildLegacyToGateIds(GATE_MANIFEST)[String(gateName)] || [])[0] || gateName;
    const rowNo = rowNumberForGateId(canonical) || rowNumberForGateId(gateName) || gateName;
    const status = gateResult && gateResult.status ? gateResult.status : 'ERROR';
    const failure = gateResult && Array.isArray(gateResult.failures) && gateResult.failures.length > 0
      ? gateResult.failures[0]
      : null;
    const reason = failure ? (failure.detail || failure.code || '') : '';
    const detail = sanitizeString(reason
      || scenarioGateDetails.get(String(rowNo)) || scenarioGateDetails.get(String(gateName))
      || (typeof gateRunner.getGateSkipDetail === 'function' ? gateRunner.getGateSkipDetail(rowNo) : '')
      || '');
    console.log(`[xp-gate check --scenario ${scenario}] gate ${canonical} = ${status}${detail ? ` (${detail})` : ''}`);
  }
}

/** Split a comma-separated `--gates` value into trimmed, non-empty tokens. */
function splitGateIds(value) {
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * The boolean flags `check` accepts.
 *
 * A table rather than an if/else chain: the chain had one branch per flag and
 * the checker measured the function at 7 nesting levels against a limit of 4.
 * Adding a flag is now a row.
 */
const BOOLEAN_FLAGS = {
  '--all': 'all',
  '--list': 'list',
  '--changed': 'changed',
  '--brief': 'brief',
  '--json': 'json',
};

const VALUE_FLAGS = {
  '--scenario': 'scenario',
  '--manifest-hash': 'manifestHash',
};

/**
 * Parse `xp-gate check` arguments.
 *
 * Two shapes for `--gates`: `--gates a,b` consumes the next argv slot, while
 * `--gates=a,b` carries its value inline. Both are supported because the help
 * text documents the first and shell users habitually type the second.
 *
 * @param {string[]} args argv after the subcommand
 * @returns {{all: boolean, list: boolean, gateIds: string[]|null, changed: boolean,
 *   brief: boolean, positionals: string[], pathArg: string|null, gateNumber: string|null}}
 */
/** Apply one CLI arg to flags/positionals; return how many args it consumed. */
function applyCheckArg(args, i, flags, posArgs) {
  const arg = args[i];
  const boolField = BOOLEAN_FLAGS[arg];
  if (boolField) { flags[boolField] = true; return 1; }
  if (VALUE_FLAGS[arg] && i + 1 < args.length) { flags[VALUE_FLAGS[arg]] = args[i + 1]; return 2; }
  if (arg.startsWith('--scenario=')) { flags.scenario = arg.slice('--scenario='.length); return 1; }
  if (arg.startsWith('--manifest-hash=')) { flags.manifestHash = arg.slice('--manifest-hash='.length); return 1; }
  if (arg === '--gates' && i + 1 < args.length) { flags.gateIds = splitGateIds(args[i + 1]); return 2; }
  if (arg.startsWith('--gates=')) { flags.gateIds = splitGateIds(arg.slice('--gates='.length)); return 1; }
  if (arg === '--exclude' && i + 1 < args.length) { flags.exclude = splitGateIds(args[i + 1]); return 2; }
  if (arg.startsWith('--exclude=')) { flags.exclude = splitGateIds(arg.slice('--exclude='.length)); return 1; }
  posArgs.push(arg);
  return 1;
}

function parseCheckArgs(args) {
  const flags = { all: false, list: false, gateIds: null, changed: false, brief: false, json: false, exclude: null, scenario: null, manifestHash: null };
  const posArgs = [];
  let i = 0;
  while (i < args.length) {
    const consumed = applyCheckArg(args, i, flags, posArgs);
    i += consumed;
  }
  const rawTarget = posArgs[0] || null;
  // Try to resolve positional as a gate alias/number
  const resolvedGate = rawTarget ? resolveGateToken(rawTarget) : null;
  return {
    ...flags,
    positionals: posArgs,
    pathArg: resolvedGate ? posArgs[1] || null : rawTarget,
    gateNumber: resolvedGate,
  };
}

/**
 * Coerce a runGate() verdict into a valid process exit code (#657).
 *
 * The only non-numeric verdict is GATE_NOT_RUN (the SKIP string sentinel).
 * Passing it to process.exit() crashes Node, so it is mapped to a number.
 * #618 fixed the numbered gate commands to exit 2 for "did not run" (never the
 * same exit status as "ran clean"); `check <gate>` and `--gates` must agree
 * (design §3.4 / §4.2 one exit-code mapping).
 * @param {number|string} verdict
 * @returns {number}
 */
function normalizeGateExit(verdict) {
  if (typeof verdict === 'number') return verdict;
  return verdict === GATE_NOT_RUN ? GATE_ERROR_EXIT_CODE : 0;
}

/** Print the `xp-gate check` usage block. */
function printCheckUsage() {
  console.error('Usage: xp-gate check <file_or_directory|gate-or-alias> [options]');
  console.error('');
  console.error('Options:');
  console.error('  --gates <ids>    Run specific gates (comma-separated IDs or aliases, e.g. "G-VERSION,G-PRINCIPLES,G-SECRET")');
  console.error('  --all             Run all invokable gates (full checks, report-only, exit 0)');
  console.error('  --json            With --all: machine-readable JSON report (pure stdout)');
  console.error('  --exclude <ids>   With --all: exclude checks/gates (excluded entries are shown with reason)');
  console.error('  --scenario <name> Run a configured scenario (pre-commit | pre-push) through the gate-policy layer');
  console.error('  --manifest-hash <sha> Expected manifest sha256; hooks pass the pinned hash (fail closed on mismatch)');
  console.error('  --changed --brief Fast: run only the gates the current diff can trip, one-screen summary');
  console.error('  --list            List all available gates');
  console.error('');
  console.error('Available Gates:');
  // Derived from the Single Manifest registry rows — the previous hand-written
  // list had 9/sast and 10/build swapped (#717 family).
  const rows = GATE_MANIFEST.legacy.registryRows
    .filter((row) => row.gates && row.gates.length > 0)
    .map((row) => row.gates.join('/'));
  for (let i = 0; i < rows.length; i += 3) {
    console.error(`  ${rows.slice(i, i + 3).join('  ')}`);
  }
  console.error('');
  console.error('Examples:');
  console.error('  xp-gate check src/                              # Default: principles + architecture');
  console.error('  xp-gate check G-CCN                             # Run G-CCN (Complexity)');
  console.error('  xp-gate check G-SECRET                          # Run G-SECRET (Secret Scanning)');
  console.error('  xp-gate check . --gates G-VERSION,G-PRINCIPLES,G-SECRET');
  console.error('  xp-gate check . --all                           # Run all invokable gates');
  console.error('  xp-gate check . --changed --brief               # Fast: only what this diff trips');
  console.error('  xp-gate check --list                            # List available gates');
}

/** Fail-closed startup check: hook-pinned manifest hash must match this CLI. */
function verifyHookManifestHash(expected) {
  const { verifyManifestHash } = require('./gate-manifest-integrity.js');
  const result = verifyManifestHash(expected);
  if (!result.ok) {
    console.error(`[xp-gate check] manifest integrity check failed: ${result.reason}`);
    console.error('  Reinstall the hooks and CLI from the same release: xp-gate doctor --sync-hooks');
    return false;
  }
  return true;
}

async function check(args) {
  const opts = parseCheckArgs(args);

  if (opts.manifestHash !== null && !verifyHookManifestHash(opts.manifestHash)) return 1;
  if (opts.list) return listGates();
  if (opts.changed) return runChangedBrief();
  if (opts.scenario) {
    try {
      return await runScenario(opts.scenario, opts.pathArg, { onlyGate: opts.onlyGate });
    } catch (error) {
      // Scenario load/policy errors (missing baseline, invalid config, unknown
      // scenario) are fail-closed verdicts, not crashes: report the reason and
      // return a non-zero exit code so a hook caller blocks on them.
      if (error && ['CheckPlanError', 'GatePolicyError', 'CheckConfigError', 'CheckCatalogError'].includes(error.name)) {
        console.error(`[xp-gate check --scenario ${opts.scenario}] ${error.message}`);
        return 1;
      }
      throw error;
    }
  }
  // #657: runGate() can return the GATE_NOT_RUN sentinel (a string) when a gate
  // has no module/fallback. Returning it straight to the caller let it reach
  // process.exit(), which throws ERR_INVALID_ARG_TYPE and dumps a stack trace.
  // Map it to exit 0 here (the gate honestly reported "did not run"); a real
  // failure code passes through unchanged.
  if (opts.gateNumber && !opts.all && !opts.gateIds) {
    return normalizeGateExit(await runGate(opts.gateNumber, opts.pathArg));
  }
  if (opts.all) return checkAllGates(opts.pathArg, { json: opts.json, exclude: opts.exclude });
  if (opts.gateIds && opts.gateIds.length > 0) return runGatesByIds(opts.gateIds, opts.pathArg);

  if (!opts.pathArg) { printCheckUsage(); return 1; }

  return runDefaultChecks(opts.pathArg);
}

/**
 * Called only when every gate in the default run passed (#871).
 *
 * Only a clean run earns the star invitation: congratulating someone on a
 * failed check would read as tone-deaf. Exported so the integration test can
 * prove the side effect happens on the pass path and, more importantly, does
 * NOT happen on the fail path.
 */
function celebrateCleanRun(target) {
  try {
    const notice = require('./star-notice.js');
    notice.maybeShowStarNotice();
    // Offered after the same clean run, and only then: the badge claims a
    // passing gate, so offering it after a failure would be a false claim.
    //
    // The project root is the checked TARGET, not the working directory: CI and
    // `xp-gate check ../other` both run from somewhere else, and reading the
    // wrong README would either nag a project that already has the badge or
    // skip one that wants it.
    // Resolve, do not assume: `check ../other` passes a relative path and
    // `check .` passes the cwd literal. resolve() makes both name the same
    // directory the gates just inspected.
    notice.maybeOfferBadge({ projectRoot: path.resolve(target || process.cwd()) });
  } catch {
    // A decoration must never turn a green check into a crash. The notice and
    // the badge are optional; the exit code is not.
  }
}

async function runDefaultChecks(target) {
  // #1072: the default path used to count ANY non-zero exit as a failure, so
  // Gate 6's honest NOT_CHECKED (exit 4) made `check <path>` exit 1 while the
  // pre-commit hook it previews passed. Reuse the same tally as --all / --gates
  // so the third state is non-blocking but visible.
  const codes = [];

  console.log(`━━━ ${gateDisplayHeading('G-PRINCIPLES', 'Principles')} ━━━`);
  codes.push(await principles([target]));

  console.log(`━━━ ${gateDisplayHeading('G-ARCH', 'Architecture')} ━━━`);
  // #1206: default check goes through the same Gate 6 runner as --gates 6 and
  // the hook, so the layer-boundary checker runs here too (and an exemption is
  // still a SKIP, never PASS).
  codes.push(await runGateWithVerdict('6', target));

  console.log('');
  const tally = tallyGateCodes(codes);
  console.log(`[xp-gate check] ${formatGateTally(tally)}`);
  // A clean run is one with no failure and no warning; an honest SKIP
  // (e.g. Gate 6 .architecture-skip exemption) does not turn it into a failure.
  // Warnings and honest SKIPs are non-blocking; only a failure suppresses the star.
  if (tally.failed === 0) celebrateCleanRun(target);
  return tally.failed === 0 ? 0 : 1;
}

/**
 * Render a gate tally as one honest line.
 *
 * Deliberately omits any state with a zero count, so a clean run reads
 * "10 passed / 10 total" and a run with skips reads "5 passed / 5 skipped /
 * 10 total" — the reader can see which of the two happened. The old
 * `${ran - failures}/${ran}` form produced the same "10/10" for both (#568).
 *
 * @param {{passed: number, skipped: number, failed: number, warned: number, total: number}} tally
 * @returns {string} e.g. "2 passed / 1 failed / 1 skipped / 4 total"
 */
const {
  formatGateTally, GATE_WARN_EXIT, GATE_NOT_CHECKED_EXIT,
  tallyGateCodes, tallyWithNotApplicable, verdictFromStatusFile,
} = require('./check-tally.js');
/**
 * Run every standalone-invokable gate and report the result honestly.
 *
 * `preCommitOnly` entries are NOT invokable from the CLI: `runGate` prints
 * "SKIPPED - <reason>" and returns 0. Counting that 0 as a pass made
 * `10/10 gate(s) passed` the summary for a run where five of fifteen gates
 * never executed (#568, report §5 phase-0 action 0.2). Skips are now counted
 * separately, still do not fail the run, and always appear in the summary.
 *
 * @param {string} target - path to check
 * @returns {Promise<number>} 0 when nothing failed, 1 otherwise
 */
async function checkAllGates(target, opts = {}) {
  // Three-layer model (confirmed requirement): `check --all` runs every
  // registered gate as a check in FULL mode through the single orchestrator
  // service, applies no gate policy, and exits 0 — it reports completely and
  // does not block. Gate policy (blocking/thresholds) belongs to the git-event
  // scenarios (pre-commit / pre-push) only.
  return checkAllGatesViaOrchestrator(target, opts);
}

/**
 * Report-only entry point that routes through the shared scenario service.
 *
 * The plan is `all` = every check in the gate-backed catalogue x `full` mode;
 * the orchestrator dedupes by `(check, mode)`, so a shared check (e.g. `tsc`)
 * runs once per run. Gate scopes decide which gates participate in the `full`
 * scenario (`none`, `n/a`, `all`); the orchestrator applies no gate
 * policy, so the exit code is always 0 and the output lists every check's
 * outcome.
 */
/** Set the sub-check selector/shared-result env; return saved values for restore. */
function selectGateEnv(checkId, options, sharedResultEnv) {
  const saved = {};
  saved.g1 = process.env.XP_GATE_GATE1_CHECK;
  if (checkId === 'eslint' || checkId === 'tsc') process.env.XP_GATE_GATE1_CHECK = checkId;
  else delete process.env.XP_GATE_GATE1_CHECK;
  saved.g5 = process.env.XP_GATE_GATE5_CHECK;
  if (checkId === 'tests' || checkId === 'coverage') process.env.XP_GATE_GATE5_CHECK = checkId;
  else delete process.env.XP_GATE_GATE5_CHECK;
  saved.cov = process.env.XP_GATE_GATE5_COVERAGE;
  if (checkId === 'tests' && options && options.coverage === true) process.env.XP_GATE_GATE5_COVERAGE = '1';
  else delete process.env.XP_GATE_GATE5_COVERAGE;
  saved.name = sharedResultEnv && sharedResultEnv.name ? sharedResultEnv.name : null;
  saved.prev = saved.name ? process.env[saved.name] : undefined;
  if (saved.name) process.env[saved.name] = sharedResultEnv.file;
  saved.sharedMap = process.env.XP_GATE_SHARED_RESULTS;
  if (sharedResultEnv && sharedResultEnv.map && Object.keys(sharedResultEnv.map).length > 0) {
    process.env.XP_GATE_SHARED_RESULTS = JSON.stringify(sharedResultEnv.map);
  }
  return saved;
}

/** Restore env values saved by selectGateEnv. */
function restoreGateEnv(saved) {
  if (saved.name) {
    if (saved.prev === undefined) delete process.env[saved.name];
    else process.env[saved.name] = saved.prev;
  }
  if (saved.sharedMap === undefined) delete process.env.XP_GATE_SHARED_RESULTS;
  else process.env.XP_GATE_SHARED_RESULTS = saved.sharedMap;
  if (saved.g1 === undefined) delete process.env.XP_GATE_GATE1_CHECK;
  else process.env.XP_GATE_GATE1_CHECK = saved.g1;
  if (saved.g5 === undefined) delete process.env.XP_GATE_GATE5_CHECK;
  else process.env.XP_GATE_GATE5_CHECK = saved.g5;
  if (saved.cov === undefined) delete process.env.XP_GATE_GATE5_COVERAGE;
  else process.env.XP_GATE_GATE5_COVERAGE = saved.cov;
}

/** Map a gate exit code to a check result object. */
function gateCodeToResult(checkId, mode, gateId, code, duration, extras = {}) {
  const base = { check: checkId, mode, duration_ms: duration };
  const metrics = extras.metrics && Object.keys(extras.metrics).length > 0 ? extras.metrics : undefined;
  const withMetrics = (result) => (metrics ? { ...result, metrics } : result);
  if (code === GATE_NOT_RUN) return withMetrics({ ...base, status: vocabulary.resultStatusFromExitCode(code), errors: 0, warnings: 0, findings: [], detail: 'gate did not run (not applicable)' });
  // Only a normal/WARN/BLOCK exit may be described from an exported findings
  // file. An error/tool-missing/stale exit code with a leftover findings file
  // must stay an error/incomplete result rather than being masked as findings.
  const exportedAllowed = code === 0 || code === GATE_WARN_EXIT_CODE || code === GATE_FAIL_EXIT_CODE;
  const exported = exportedAllowed && Array.isArray(extras.findings) && extras.findings.length > 0 ? extras.findings : null;
  if (exported) {
    let findings = exported;
    let errors = exported.filter((finding) => finding.severity === 'error').length;
    const warnings = exported.filter((finding) => finding.severity === 'warning').length;
    // Match check-runner.mapExitCodeToResult: a BLOCK exit whose exported
    // findings are only warnings must still carry a blocking error when gate
    // policy is on. Raw (policy-off) keeps the unmodified findings.
    if (code === GATE_FAIL_EXIT_CODE && errors === 0 && !isPolicyOff()) {
      findings = [...exported, {
        file: `.xp-gate/result/${gateId}`,
        line: 1,
        column: 1,
        severity: 'error',
        rule: 'gate-failure',
        message: 'gate reported failure (exit 1)',
      }];
      errors = 1;
    }
    return withMetrics({
      ...base,
      status: 'findings',
      errors,
      warnings,
      findings,
      detail: code === GATE_WARN_EXIT_CODE
        ? `gate reported warnings (exit ${GATE_WARN_EXIT_CODE})`
        : code === GATE_FAIL_EXIT_CODE
          ? `gate reported failure (exit ${GATE_FAIL_EXIT_CODE})`
          : 'gate reported findings',
    });
  }
  if (code === 0) return withMetrics({ ...base, status: vocabulary.resultStatusFromExitCode(code), errors: 0, warnings: 0, findings: [], detail: 'gate passed' });
  if (code === GATE_WARN_EXIT_CODE) return withMetrics({ ...base, status: 'findings', errors: 0, warnings: 1, findings: [{ file: `.xp-gate/result/${gateId}`, severity: 'warning', message: 'gate reported WARN' }], detail: 'gate warned' });
  if (code === GATE_FAIL_EXIT_CODE) return withMetrics({ ...base, status: 'findings', errors: 1, warnings: 0, findings: [{ file: `.xp-gate/result/${gateId}`, severity: 'error', message: 'gate reported failure' }], detail: 'gate failed' });
  if (code === vocabulary.TABLE.NOT_CHECKED.exitCode) {
    return withMetrics({ ...base, status: vocabulary.TABLE.NOT_CHECKED.resultStatus, errors: 0, warnings: 0, findings: [], detail: vocabulary.formatToolMissing(checkId, 'gate reported NOT_CHECKED') });
  }
  return withMetrics({ ...base, status: 'error', errors: 0, warnings: 0, findings: [], detail: `gate exited with code ${code}` });
}

/**
 * Classify gates for the full scenario. Everything runs; gates whose declared
 * full scope is `n/a` (they need a staged diff the full scenario does not have)
 * are reported as not-applicable rather than silently skipped.
 */
function classifyFullScenarioGates(allGates, scopes) {
  const executed = [];
  const notApplicable = [];
  const skipped = [];
  for (const gate of allGates) {
    const entry = scopes.get(String(gate.id));
    const full = entry ? entry.full : 'all';
    if (full === 'n/a') {
      notApplicable.push({ gate, why: 'the full scenario has no staged diff for it to read' });
      continue;
    }
    // `none` means the gate does not run at all in this scenario: the
    // pre-push-only gates (M/ML/UI/MW/S/MP) have no full-tree meaning. Running
    // them at `all` scope made UI/walkthrough fail on a whole-tree scan with no
    // push context while mutation/mock/mirror reported a false clean pass.
    if (full === 'none') {
      skipped.push({
        gate,
        why: 'the full scenario does not run this gate (declared full scope: none)',
      });
      continue;
    }
    executed.push(gate);
  }
  return { executed, notApplicable, skipped };
}

/** Checks bound to one legacy gate, primaries first (from the Single Manifest). */
function checksForLegacyGate(gateId) {
  return Object.entries(GATE_MANIFEST.legacy.checkToGate)
    .filter(([, target]) => String(target) === String(gateId))
    .map(([check]) => check);
}

/** Build the tool-level check catalogue for --all (one check per executing gate). */
function buildAllGateCatalog(executed) {
  // ONE id vocabulary for --all: every catalog key is the tool-level check id.
  const { DEFAULT_CHECK_CATALOG, CHECK_MODES } = require('./check-catalog.js');
  const catalog = {};
  const checkIdForGate = (gateId) => checksForLegacyGate(gateId)[0] || String(gateId);
  for (const gate of executed) {
    const mapped = checksForLegacyGate(gate.id);
    for (const checkId of mapped.length > 0 ? mapped : [String(gate.id)]) {
      const base = DEFAULT_CHECK_CATALOG[checkId];
      if (!base) {
        catalog[checkId] = { modes: [...CHECK_MODES] };
        continue;
      }
      const meta = { modes: [...base.modes] };
      if (base.consumes) meta.consumes = JSON.parse(JSON.stringify(base.consumes));
      catalog[checkId] = meta;
    }
  }
  return { catalog, checkIdForGate };
}

/** Build the --all runner: resolve gate from check id, run with env isolation. */
function makeAllGateRunner(allGates, checkIdForGate, target) {
  const { validateCheckResult } = require('./check-catalog.js');
  return async ({ check: checkId, mode, sharedResultEnv, options }) => {
    const gate = allGates.find(g => String(g.id) === String(checkId))
      || allGates.find(g => checkIdForGate(g.id) === String(checkId))
      || (CHECK_TO_GATE[checkId] ? allGates.find(g => String(g.id) === CHECK_TO_GATE[checkId]) : undefined);
    if (!gate) throw new Error(`gate-backed check ${checkId} disappeared from the registry`);
    const savedEnv = selectScenarioGateEnv(checkId, mode, options, sharedResultEnv);
    const findingsFile = process.env.XP_GATE_FINDINGS_FILE;
    const gateInv = gateRunnerLib().describeGateInvocation(gate.id);
    if (gateInv && gateInv.needsHookContext) console.log(`━━━ ${gateDisplayHeading(gate.id, gate.name)} ━━━`);
    const t0 = Date.now();
    let code;
    let exported = null;
    let metrics = null;
    try {
      code = await runScenarioGate(gate, gateRunnerLib(), target, target, { scope: mode === 'full' ? 'all' : 'diff', allMode: true });
      exported = readExportedFindings(findingsFile);
      metrics = scenarioGateMetrics.get(String(gate.id)) || null;
      scenarioGateMetrics.delete(String(gate.id));
    } finally {
      restoreScenarioGateEnv(savedEnv, findingsFile);
    }
    // A backward wall-clock jump (NTP/WSL) must not produce a negative
    // duration; validateCheckResult rejects it and turns the gate into an
    // error ("invalid check result: duration_ms ..."), losing a real verdict.
    const rawDuration = Date.now() - t0;
    const duration = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : 0;
    // Result's check id MUST be the catalog key (`checkId`) — validateCheckResult
    // enforces equality and a mismatch drops it from the tally.
    const result = gateCodeToResult(checkId, mode, gate.id, code, duration, { findings: exported, metrics });
    validateCheckResult(result);
    return result;
  };
}

/** Run fn with stdout reserved for the JSON document when json mode is on. */
async function withJsonStdout(json, fn) {
  if (!json) return fn();
  const prevEnv = process.env.XP_GATE_JSON_OUT;
  const prevLog = console.log;
  const prevError = console.error;
  process.env.XP_GATE_JSON_OUT = '1';
  console.log = (...args) => process.stderr.write(`${args.join(' ')}\n`);
  console.error = (...args) => process.stderr.write(`${args.join(' ')}\n`);
  try {
    return await fn();
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (prevEnv === undefined) delete process.env.XP_GATE_JSON_OUT;
    else process.env.XP_GATE_JSON_OUT = prevEnv;
  }
}

async function checkAllGatesViaOrchestrator(target, opts = {}) {
  const { getAllGates } = require('./gate-runner.js');
  const { loadGateScopes, loadRegistry } = require('./gate-identity.js');
  const { buildAllReport, printAllReport } = require('./check-all-report.js');
  const { resolveExcludeTokens, applyExclusions } = require('./check-all-exclude.js');

  const allGates = getAllGates();
  let scopes = new Map();
  try {
    scopes = loadGateScopes(loadRegistry().text);
  } catch {
    scopes = new Map();
  }

  const exclude = resolveExcludeTokens(opts.exclude);
  if (exclude.unknown.length > 0) {
    console.error(`[xp-gate check --all] unknown --exclude entry: ${exclude.unknown.join(', ')}`);
    return 1;
  }

  const { executed, notApplicable, skipped } = classifyFullScenarioGates(allGates, scopes);
  const { catalog, checkIdForGate } = buildAllGateCatalog(executed);
  const excluded = applyExclusions(catalog, exclude);
  const runner = makeAllGateRunner(allGates, checkIdForGate, target);

  const json = Boolean(opts.json);
  return withJsonStdout(json, async () => {
    const execution = await withRunStart(() => withPolicyMode('off', () => runCheckScenario({ scenario: 'all', catalog, runner })));
    const checkToGate = {};
    for (const checkId of Object.keys(catalog)) {
      checkToGate[checkId] = CHECK_TO_GATE_ID[checkId] || null;
    }
    const report = buildAllReport({
      execution,
      catalog,
      checkToGate,
      notApplicable,
      skipped,
      excluded,
      target: path.resolve(target || process.cwd()),
    });
    if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printAllReport(report);
    // Report-only: no gate policy, exit 0 regardless of findings.
    return 0;
  });
}

/**
 * #1051: run one gate and recover its real verdict. TS gates return 0 for
 * PASS/SKIP/WARN (verdict.ts), so the exit code alone cannot tell "ran clean"
 * from "skipped". We ask the gate to write its status to a temp file and use
 * that when present; otherwise the process exit code is authoritative.
 */
async function runGateWithVerdict(gateId, target, opts) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const statusFile = path.join(os.tmpdir(), `xp-gate-status-${process.pid}-${gateId}.txt`);
  const prev = process.env.XP_GATE_STATUS_FILE;
  process.env.XP_GATE_STATUS_FILE = statusFile;
  try {
    const code = await runGate(gateId, target, opts);
    let status;
    try { status = fs.readFileSync(statusFile, 'utf8').trim(); } catch { /* no status written */ }
    try { fs.unlinkSync(statusFile); } catch { /* already gone */ }
    return verdictFromGateStatus(code, status);
  } finally {
    if (prev === undefined) delete process.env.XP_GATE_STATUS_FILE;
    else process.env.XP_GATE_STATUS_FILE = prev;
  }
}

/**
 * #1127: bash gates (Gate 1 etc.) write GATE_<id>_STATUS but exit 0 on SKIP.
 * The shell runner now mirrors that status to XP_GATE_STATUS_FILE; read it the
 * same way runGateWithVerdict does for TS gates, so SKIP/NOT_RUN is never tallied
 * as a clean pass in `check --all`.
 */
async function runBashGateWithVerdict(gateId, target, scope) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runBashGate, GATE_NOT_RUN } = require('./gate-runner.js');
  const statusFile = path.join(os.tmpdir(), `xp-gate-status-${process.pid}-bash-${gateId}.txt`);
  const prev = process.env.XP_GATE_STATUS_FILE;
  process.env.XP_GATE_STATUS_FILE = statusFile;
  try {
    const code = runBashGate(gateId, target, { scope });
    let status;
    try { status = fs.readFileSync(statusFile, 'utf8').trim(); } catch { /* none */ }
    try { fs.unlinkSync(statusFile); } catch { /* gone */ }
    return verdictFromGateStatus(code, status);
  } finally {
    if (prev === undefined) delete process.env.XP_GATE_STATUS_FILE;
    else process.env.XP_GATE_STATUS_FILE = prev;
  }
}

async function runGatesByIds(gateIds, target) {
  const codes = [];
  const resolvedGates = [];
  const unknown = [];

  for (const gateId of gateIds) {
    const resolved = resolveGateToken(gateId);
    if (resolved) {
      resolvedGates.push(resolved);
    } else {
      unknown.push(gateId);
    }
  }

  if (unknown.length > 0) {
    const { getAllGates } = require('./gate-runner.js');
    const allAliases = getAllGates().flatMap(g => g.aliases);
    console.error(`[xp-gate check] Unknown gate(s) in --gates list: ${unknown.join(', ')}`);
    console.error(`  Known aliases/IDs: ${allAliases.join(', ')}`);
    return 1;
  }

  for (const resolvedId of resolvedGates) {
    // #1051/#657: a NOT_RUN sentinel is a skip, not a pass and not a failure.
    // TS gates report SKIP/WARN with exit 0 (verdict.ts), so read the status a
    // gate wrote (if any) before trusting the process exit code.
    const code = await runGateWithVerdict(resolvedId, target);
    codes.push(code);
    console.log('');
  }

  const tally = tallyGateCodes(codes);
  if (tally.total === 0) {
    console.error(`[xp-gate check] No valid gates in --gates list: ${gateIds.join(',')}`);
    console.error('  Run: xp-gate check --list  to see available gates');
    return 1;
  }

  console.log(`[xp-gate check] ${formatGateTally(tally)}`);
  return tally.failed === 0 ? 0 : 1;
}

/**
 * Fast "what will this commit trip?" view (P1-4, diagnosis 2026-10-30).
 *
 * `check . --all` runs the whole tree (minutes). During BUILD the developer only
 * needs to know which blocking rules the CURRENT diff touches, in one screen and
 * in seconds. This maps the diff to the gates that read changed files and runs
 * only those, so the common case (docs / a couple of sources) returns fast.
 *
 * Honest by construction: prints only gate->verdict, never implying a gate ran
 * when it was skipped. Gates not modelled here are listed as "commit-time".
 */

/** Extension of a path, lowercased, without the dot ('' when none). */
function fileExtension(file) {
  const m = /\.([a-z0-9]+)$/i.exec(file);
  return m ? m[1].toLowerCase() : '';
}

/** Wall-clock budget for one `git diff` used by the --changed resolver. */
const GIT_DIFF_TIMEOUT_MS = 10000;

/**
 * Run one git diff and split its stdout into file names. Returns null ONLY for a
 * failed diff (not a git repo); any git error is caught and mapped to null so the
 * caller can report "not a repository" instead of crashing on a null status.
 */
function gitChangedNames(spawnSync, args) {
  try {
    const res = spawnSync('git', args, { encoding: 'utf-8', timeout: GIT_DIFF_TIMEOUT_MS });
    if (res.status !== 0 || typeof res.stdout !== 'string') return null;
    return res.stdout.split('\n').map((f) => f.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** Diff scope mirrors pre-commit: staged first, then anything vs HEAD. */
function readChangedFiles() {
  const { spawnSync } = require('child_process');
  const staged = gitChangedNames(spawnSync, ['diff', '--cached', '--name-only', '--diff-filter=ACM']);
  if (staged === null) return null;
  if (staged.length > 0) return staged;
  const vsHead = gitChangedNames(spawnSync, ['diff', 'HEAD', '--name-only', '--diff-filter=ACM']);
  return vsHead === null ? staged : vsHead;
}

/**
 * Run the gates a diff can trip that are both diff-scoped and fast. Gate 2
 * (jscpd) is excluded on purpose: it scans the whole tree and duplicate
 * detection is a codebase-wide question, not a per-diff one. Gate 4 is handed the
 * actual files — calling it with '.' examined 0 files and printed a vacuous
 * "No violations found", the exact anti-pattern this project forbids.
 */
async function runBriefGates(sourceFiles) {
  const results = [];
  if (sourceFiles.length === 0) return results;
  results.push({ id: '3', code: await runGate('3', '.', {}) });
  results.push({ id: '4', code: await principles(sourceFiles) });
  return results;
}

const BRIEF_GATE_NAMES = { 'G-DUPLICATE': 'Duplicates', 'G-CCN': 'Complexity', 'G-PRINCIPLES': 'Principles' };
const COMMIT_TIME_GATES = ['G-LINT', 'G-TEST', 'G-ARCH', 'G-IAC', 'G-SECRET', 'G-SAST', 'G-BUILD', 'G-SPRINT'];

/**
 * The label for one gate's exit code, matching `githooks/lib/gate-status.sh`.
 *
 * @param {number|string} code exit code or the GATE_NOT_RUN sentinel
 * @returns {'PASS'|'WARN'|'SKIP'|'BLOCK'} the verdict to print
 */
function verdictLabel(code) {
  const status = vocabulary.statusFromExitCode(code);
  if (status === vocabulary.STATUS.ERROR && code !== GATE_ERROR_EXIT_CODE) {
    return vocabulary.STATUS.BLOCK;
  }
  return status;
}

/** Print the one-screen summary; returns the number of blocking gates. */
function printBriefSummary(changed, sourceFiles, results, ms) {
  console.log('');
  console.log(`━━━ xp-gate check --changed (${changed.length} file(s), ${sourceFiles.length} source) ━━━`);
  if (sourceFiles.length === 0) {
    console.log('  No source files changed — no blocking source gate applies (docs/config only).');
  }
  let failures = 0;
  for (const r of results) {
    // #908: this used to label every non-zero code 'BLOCK', which reported a
    // gate that said "verified, imperfect" one severity too high -- the same
    // four-state machine as gate-status.sh, collapsed at the display instead of
    // at the count. Only a real BLOCK moves the blocking total.
    const verdict = verdictLabel(r.code);
    if (vocabulary.isBlocking(verdict)) failures += 1;
    const label = gateDisplayLabel(r.id);
    console.log(`  ${label} ${(BRIEF_GATE_NAMES[label] || BRIEF_GATE_NAMES[r.id] || r.id).padEnd(12)} ${verdict}`);
  }
  // Every commit-time gate belongs in this list: filtering 1/5/6 out when source
  // files changed made 'clear' read as coverage of lint/tests/Boy Scout while the
  // brief run only executes Gates 3 and 4.
  console.log(`  commit-time (not run here): ${COMMIT_TIME_GATES.join(', ')}`);
  console.log(`  ${failures === 0 ? '✅ clear' : `❌ ${failures} blocking`} — ${ms} ms`);
  return failures;
}

async function runChangedBrief() {
  const { SOURCE_FILE_EXTENSIONS } = require('./gate-runner.js');
  const t0 = Date.now();

  const changed = readChangedFiles();
  if (changed === null) {
    console.error('[xp-gate check --changed] not a git repository');
    return 1;
  }
  if (changed.length === 0) {
    console.log('[xp-gate check --changed] no staged/tracked changes — nothing to gate (0 files).');
    return 0;
  }

  const srcExt = new Set(SOURCE_FILE_EXTENSIONS);
  const sourceFiles = changed.filter((f) => srcExt.has(fileExtension(f)));
  const results = await runBriefGates(sourceFiles);
  const failures = printBriefSummary(changed, sourceFiles, results, Date.now() - t0);
  return failures === 0 ? 0 : 1;
}

/** Width of the gate name / aliases columns in the `check --list` table. */
const GATE_NAME_COL_WIDTH = 28;

/** Table rows for manifest gates, then registry-only gates. */
function listGateRows(describeGateInvocation) {
  const rows = [];
  for (const [gateId, gate] of Object.entries(GATE_MANIFEST.gates)) {
    const row = GATE_MANIFEST.legacy.registryRows.find((candidate) => (candidate.gates || []).includes(gateId));
    const legacyId = row ? String(row.number) : null;
    const inCommit = GATE_MANIFEST.scenarios['pre-commit'].some((entry) => entry.gate === gateId);
    const inPush = GATE_MANIFEST.scenarios['pre-push'].some((entry) => entry.gate === gateId);
    const inv = legacyId ? describeGateInvocation(legacyId) : null;
    let cli = 'check';
    if (inPush && !inCommit) cli = 'push';
    else if (inCommit && inv && inv.needsHookContext) cli = 'commit';
    rows.push({
      id: gateId,
      name: gate.displayName,
      aliases: (gate.aliases || []).join(', ') || '-',
      cli,
      desc: gate.description || gate.evidence || '',
    });
  }
  return rows;
}

function listExtraGateRows(allGates, describeGateInvocation, manifestGateIds) {
  const rows = [];
  const mappedLegacyIds = new Set();
  for (const row of GATE_MANIFEST.legacy.registryRows) {
    for (const gid of row.gates || []) if (manifestGateIds.has(gid)) mappedLegacyIds.add(String(row.number));
  }
  for (const gate of allGates) {
    if (mappedLegacyIds.has(String(gate.id)) || manifestGateIds.has(String(gate.id))) continue;
    const inv = describeGateInvocation(String(gate.id));
    let cli = 'check';
    if (gate.prePushOnly) cli = 'push';
    else if (inv && inv.needsHookContext) cli = 'commit';
    rows.push({
      id: gate.id,
      name: gate.name,
      aliases: (gate.aliases || []).filter((alias) => !/^G-/i.test(alias)).join(', ') || '-',
      cli,
      desc: gate.description || '',
    });
  }
  return rows;
}

function listGates() {
  const { getAllGates, describeGateInvocation } = require('./gate-runner.js');
  const allGates = getAllGates();
  const manifestGateIds = new Set(Object.keys(GATE_MANIFEST.gates));
  const rows = [
    ...listGateRows(describeGateInvocation),
    ...listExtraGateRows(allGates, describeGateInvocation, manifestGateIds),
  ];
  const widths = [GATE_ID_COL_WIDTH, GATE_NAME_COL_WIDTH, GATE_NAME_COL_WIDTH, 8, GATE_DESC_COL_WIDTH];
  const border = (left, mid, right) => `${left}${widths.map((w) => '─'.repeat(w + 2)).join(mid)}${right}`;
  const cell = (text, width) => ` ${String(text ?? '').slice(0, width).padEnd(width)} `;

  console.log('');
  console.log('XP-Gate Quality Gates:');
  console.log(border('┌', '┬', '┐'));
  console.log(`│${cell('Gate ID', widths[0])}│${cell('Name', widths[1])}│${cell('Aliases', widths[2])}│${cell('CLI', widths[3])}│${cell('Description', widths[4])}│`);
  console.log(border('├', '┼', '┤'));
  for (const row of rows) {
    console.log(`│${cell(row.id, widths[0])}│${cell(row.name, widths[1])}│${cell(row.aliases, widths[2])}│${cell(row.cli, widths[3])}│${cell(row.desc, widths[4])}│`);
  }
  console.log(border('└', '┴', '┘'));
  console.log('');
  console.log('Legend:');
  console.log('  check   — invokable via xp-gate check <gate-id-or-alias>');
  console.log('  commit  — only runs during git commit (pre-commit hook)');
  console.log('  push    — runs during git push (pre-push hook; via check --scenario pre-push)');
  console.log('');
  console.log('Examples:');
  console.log('  xp-gate check . --gates G-VERSION,G-PRINCIPLES,G-SECRET');
  console.log('  xp-gate check G-SECRET');
  console.log('  xp-gate check . --all');
  console.log('');
  return 0;
}

// BOTH halves: the branch added the low-level helpers, main added `celebrateCleanRun`.
// Either export list alone breaks the other side's callers.
module.exports = {
  runScenario, resolveGateToken, resolveScenarioGate, resolveOnlyGateSelection, parseCheckArgs, gitChangedNames, readChangedFiles,
  check, checkAllGates, runChangedBrief, fileExtension,
  printBriefSummary, normalizeGateExit, celebrateCleanRun,
  verdictLabel,
  runDefaultChecks,
  runBashGateWithVerdict,
  // Re-exported from check-tally.js for backwards compatibility.
  formatGateTally, tallyGateCodes, tallyWithNotApplicable, verdictFromStatusFile,
  // Test seams: the scenario report writer and verdict renderer (#599 AC-11 /
  // AC-06 behaviour).
  writeScenarioPrePushReport,
  reportScenarioGateVerdicts,
};
