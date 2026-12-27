'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { principles } = require('./principles.js');
const { arch } = require('./arch.js');
const { getGateInfo, runGate, resolveAlias, getAliases, GATE_NOT_RUN } = require('./gate-runner.js');
const checkScenarioModule = require('./check-scenario.js');
const { GATE_MANIFEST } = require('./gate-manifest.js');
const vocabulary = require('./gate-vocabulary.js');
const { gateSpawnStdio } = require('./gate-stdio.js');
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
const GATE_ID_COL_WIDTH = 4;
const GATE_DESC_COL_WIDTH = 40;

/** Tool-level check -> legacy gate id, from the Single Manifest. */
const CHECK_TO_GATE = { ...GATE_MANIFEST.legacy.checkToGate };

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
  process.env.XP_GATE_FINDINGS_FILE = saved.findingsFile;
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

/** Run one scenario gate: pre-push hook for push-only gates, else the normal runner. */
async function runScenarioGate(gate, gateRunner, pathArg, t, opts) {
  if (gate.prePushOnly) {
    // A push-only gate that has a bash entry body (gate-entries/gate-<id>-entry.sh,
    // e.g. gate S) runs through the same gate-entry-runner as the pre-commit gates:
    // no pre-push hook spawn, no XP_GATE_PREPUSH_GATE selector. runBashGate returns
    // GATE_NOT_RUN when the entry runner reports "no body" (status 2), which is the
    // contract for a push-only gate that still lives inline in pre-push.
    if (gateRunner && typeof gateRunner.runBashGate === 'function') {
      const before = new Map(scenarioGateDetails);
      const { statusFile, detailFile, metricsFile, restore } = useGateStatusFile(gate.id);
      try {
        const code = gateRunner.runBashGate(gate.id, t);
        if (code !== GATE_NOT_RUN) {
          const verdict = statusOverride(code, statusFile);
          recordScenarioGateDetail(gate.id, detailFile);
          const metrics = readGateMetrics(metricsFile);
          if (metrics) scenarioGateMetrics.set(String(gate.id), metrics);
          return verdict;
        }
      } finally {
        restore();
      }
      scenarioGateDetails.clear();
      for (const [k, v] of before) scenarioGateDetails.set(k, v);
    }
    // Push-only gates have no subcommand; the pre-push hook runs the selected gate
    // when XP_GATE_PREPUSH_GATE is set. Give it a real ref line (empty stdin makes
    // context-bound gates stand down as a false clean — review CI-02).
    const { spawnSync, execFileSync } = require('node:child_process');
    // The project's own hook wins; otherwise the installed/package copy (the
    // hook is what defines the push-only gates, so a fixture without githooks/
    // is not a reason to report the gate as failed with 127).
    const hook = [
      path.join(pathArg, 'githooks', 'pre-push'),
      path.resolve(__dirname, '..', 'hooks', 'pre-push'),
      path.join(os.homedir(), '.config', 'xp-gate', 'hooks', 'pre-push'),
    ].find((candidate) => fs.existsSync(candidate));
    if (!hook) {
      console.log(`⏭️  Gate ${gate.id} did not run: pre-push hook not found`);
      return GATE_NOT_RUN;
    }
    const branch = (() => { try { return execFileSync('git', ['branch', '--show-current'], { cwd: pathArg, encoding: 'utf8' }).trim() || 'sprint'; } catch { return 'sprint'; } })();
    const headSha = (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pathArg, encoding: 'utf8' }).trim(); } catch { return ''; } })();
    const refLine = headSha ? `refs/heads/${branch} ${headSha} refs/heads/${branch} ${'0'.repeat(40)}
` : '';
    const e = { ...process.env, XP_GATE_PREPUSH_GATE: String(gate.id), XP_GATE_PREPUSH_FROM_SCENARIO: '1' };
    delete e.XP_STAGED_ACM;
    delete e.XP_GATE_STAGED_A; delete e.XP_GATE_STAGED_D; delete e.XP_GATE_STAGED_M;
    const reportBefore = latestPrePushReport(pathArg);
    // stdin MUST be a pipe for `input` to be delivered (stdio:'inherit' drops
    // it, and the hook then reads no ref line and stands every gate down as
    // "no files changed"). stdout/stderr keep the caller's visibility.
    const stdio = gateSpawnStdio();
    const pipedStdio = Array.isArray(stdio) ? ['pipe', stdio[1], stdio[2]] : ['pipe', 'inherit', 'inherit'];
    const ret = spawnSync('bash', [hook], { cwd: pathArg, stdio: pipedStdio, env: e, input: refLine });
    if (ret.status === null) return 2;
    if (ret.status !== 0) return ret.status;
    // The pre-push hook exits 0 for a gate that skipped (its verdict lives in the
    // report it just wrote). Read that verdict so a skip is not reported PASS.
    const reportAfter = latestPrePushReport(pathArg, reportBefore);
    const status = prePushReportGateStatus(reportAfter, gate.id);
    const detail = prePushReportGateDetail(reportAfter, gate.id);
    if (detail) scenarioGateDetails.set(String(gate.id), detail);
    if (!status || status === 'PASS') return 0;
    if (status === 'SKIP') return GATE_NOT_RUN;
    if (status === 'WARN') return GATE_WARN_EXIT_CODE;
    return GATE_FAIL_EXIT_CODE;
  }
  const inv = gateRunner.describeGateInvocation(gate.id);
  if (inv && inv.needsHookContext) {
    const { statusFile, detailFile, metricsFile, restore } = useGateStatusFile(gate.id);
    // The scenario plan already narrowed the run to the selected gates; the
    // body-level XP_GATE_ONLY_GATE selector must not re-filter a gate that is
    // running as a selected gate's dependency (e.g. gate 1/tsc for gate 9).
    const prevOnly = process.env.XP_GATE_ONLY_GATE;
    const prevState = process.env.XP_GATE_ONLY_GATE_STATE;
    delete process.env.XP_GATE_ONLY_GATE;
    delete process.env.XP_GATE_ONLY_GATE_STATE;
    try {
      const code = gateRunner.runBashGate(gate.id, t);
      const verdict = statusOverride(code, statusFile);
      recordScenarioGateDetail(gate.id, detailFile);
      const metrics = readGateMetrics(metricsFile);
      if (metrics) scenarioGateMetrics.set(String(gate.id), metrics);
      return verdict;
    } finally {
      restore();
      if (prevOnly === undefined) delete process.env.XP_GATE_ONLY_GATE; else process.env.XP_GATE_ONLY_GATE = prevOnly;
      if (prevState === undefined) delete process.env.XP_GATE_ONLY_GATE_STATE; else process.env.XP_GATE_ONLY_GATE_STATE = prevState;
    }
  }
  // TS gates report PASS/SKIP/WARN all as exit 0 and write the real verdict to
  // XP_GATE_STATUS_FILE (gate-scope.ts, #1051). Without this a semgrep runtime
  // error SKIP read as PASS in the scenario verdict line.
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

/** Apply the gate body's own verdict (SKIP/WARN/BLOCK) over an exit-0 result. */
function statusOverride(code, statusFile) {
  let status;
  try { status = fs.readFileSync(statusFile, 'utf8').trim(); } catch { /* none written */ }
  try { fs.unlinkSync(statusFile); } catch { /* gone */ }
  if (!status) return code;
  const fromStatus = verdictFromStatusFile(status);
  return fromStatus === 0 ? code : fromStatus;
}

/**
 * The newest pre-push report file in the fixture, or null. `newerThan` limits to
 * files written after a given mtime so a stale report cannot decide a verdict.
 */
function latestPrePushReport(root, newerThan = 0) {
  try {
    const dir = path.join(root, '.xp-gate', 'reports', 'pre-push');
    const files = fs.readdirSync(dir).map((f) => path.join(dir, f)).filter((f) => f.endsWith('.json'));
    if (files.length === 0) return null;
    const latest = files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (newerThan && fs.statSync(latest).mtimeMs <= newerThan) return null;
    return JSON.parse(fs.readFileSync(latest, 'utf8'));
  } catch {
    return null;
  }
}

/** Skip reason / detail of one legacy pre-push gate id in a pre-push report. */
function prePushReportGateDetail(report, gateId) {
  if (!report || !Array.isArray(report.gates)) return '';
  const hit = report.gates.find((g) => String(g.id) === String(gateId));
  if (!hit || !hit.details || typeof hit.details !== 'object') return '';
  return String(hit.details.skip_reason || hit.details.detail || '');
}

/** Status of one legacy pre-push gate id in a pre-push report. */
function prePushReportGateStatus(report, gateId) {
  if (!report || !Array.isArray(report.gates)) return '';
  const hit = report.gates.find((g) => String(g.id) === String(gateId));
  return hit ? String(hit.status || '') : '';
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
function makeScenarioRunner(gateRunner, pathArg, runGateAsCheck) {
  return async ({ check: checkId, mode, sharedResultEnv, options }) => {
    const gate = resolveScenarioGate(gateRunner, checkId);
    if (!gate) return { check: checkId, mode, status: 'error', errors: 0, warnings: 0, findings: [], duration_ms: 0, detail: `no gate for check ${checkId}` };
    const ctx = selectScenarioGateEnv(checkId, mode, options, sharedResultEnv);
    const findingsFile = ctx.findingsFile;
    try {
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
      missing.push(String(row.number));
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
    result = await runCheckScenario({
      scenario,
      repoRoot: pathArg,
      changedFiles,
      runner: makeScenarioRunner(gateRunner, pathArg, runGateAsCheck),
      onlyGate: selection
        ? [...selection.gates, ...selection.checks]
        : null,
    });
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
function writeScenarioPrePushReport(result, pathArg) {
  const gatesObj = result && result.gates ? result.gates : {};
  const entries = Object.entries(gatesObj);
  if (entries.length === 0) return;
  const gateRunner = require('./gate-runner.js');
  const rows = [];
  for (const [gateName, gateResult] of entries) {
    const id = rowNumberForGateId(gateName) || gateName;
    let name = gateName;
    try {
      const info = gateRunner.getGateInfo(id) || gateRunner.getGateInfo(gateName);
      if (info && info.name) name = info.name;
    } catch { /* name is advisory */ }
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
    rows.push({ id: String(id), name, status, details });
  }
  let branch = '';
  let commit = '';
  try {
    const { execFileSync } = require('node:child_process');
    branch = execFileSync('git', ['branch', '--show-current'], { cwd: pathArg, encoding: 'utf8' }).trim();
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pathArg, encoding: 'utf8' }).trim();
  } catch { /* report is advisory */ }
  const now = new Date();
  const iso = now.toISOString().replace(/\.\d+Z$/, 'Z');
  const reportDir = path.join(pathArg, '.xp-gate', 'reports', 'pre-push');
  // Same name shape as the legacy trap (`%Y-%m-%d-%H%M%S.json`) so readers
  // that sort the directory by name order both writers' journals together.
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19).replace(/:/g, '');
  const reportFile = path.join(reportDir, `${datePart}-${timePart}.json`);
  const failed = rows.filter((r) => r.status === 'FAIL' || r.status === 'ERROR').length;
  const report = {
    timestamp: iso,
    trigger: 'pre-push',
    branch,
    commit,
    scenario: 'pre-push',
    duration_ms: null,
    changed_files: [],
    overall: { score: null, score_scope: null, gates_passed: null, gates_total: rows.length, verdict: result.exitCode === 0 ? 'PASS' : 'BLOCKED' },
    gates: rows,
    warnings: [],
    errors: failed > 0 ? [`${failed} gate(s) did not pass`] : [],
  };
  try {
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  } catch { /* advisory journal: a write failure must not change the verdict */ }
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
    const rowNo = rowNumberForGateId(gateName) || gateName;
    const status = gateResult && gateResult.status ? gateResult.status : 'ERROR';
    const failure = gateResult && Array.isArray(gateResult.failures) && gateResult.failures.length > 0
      ? gateResult.failures[0]
      : null;
    const reason = failure ? (failure.detail || failure.code || '') : '';
    const detail = reason
      || scenarioGateDetails.get(String(rowNo)) || scenarioGateDetails.get(String(gateName))
      || (typeof gateRunner.getGateSkipDetail === 'function' ? gateRunner.getGateSkipDetail(rowNo) : '')
      || '';
    console.log(`[xp-gate check --scenario ${scenario}] gate ${rowNo} = ${status}${detail ? ` (${detail})` : ''}`);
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
  console.error('  --gates <ids>    Run specific gates (comma-separated IDs or aliases, e.g. "version,4,secrets")');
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
    .map((row) => `${row.number}/${row.name}`);
  for (let i = 0; i < rows.length; i += 3) {
    console.error(`  ${rows.slice(i, i + 3).join('  ')}`);
  }
  console.error('');
  console.error('Examples:');
  console.error('  xp-gate check src/                              # Default: principles + architecture');
  console.error('  xp-gate check 3                                 # Run Gate 3 (Complexity)');
  console.error('  xp-gate check secrets                           # Run Gate 8 via alias');
  console.error('  xp-gate check . --gates version,4,secrets       # Run gates 0, 4, and 8');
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

  console.log('━━━ Gate 4: Principles ━━━');
  codes.push(await principles([target]));

  console.log('━━━ Gate 6: Architecture ━━━');
  codes.push(await arch([]));

  console.log('');
  const tally = tallyGateCodes(codes);
  console.log(`[xp-gate check] ${formatGateTally(tally)}`);
  if (codes.every((c) => c === 0)) celebrateCleanRun(target);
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
function gateCodeToResult(checkId, mode, gateId, code, duration) {
  const base = { check: checkId, mode, duration_ms: duration };
  if (code === GATE_NOT_RUN) return { ...base, status: vocabulary.resultStatusFromExitCode(code), errors: 0, warnings: 0, findings: [], detail: 'gate did not run (not applicable)' };
  if (code === 0) return { ...base, status: vocabulary.resultStatusFromExitCode(code), errors: 0, warnings: 0, findings: [], detail: 'gate passed' };
  if (code === GATE_WARN_EXIT_CODE) return { ...base, status: 'findings', errors: 0, warnings: 1, findings: [{ file: `.xp-gate/result/${gateId}`, severity: 'warning', message: 'gate reported WARN' }], detail: 'gate warned' };
  if (code === GATE_FAIL_EXIT_CODE) return { ...base, status: 'findings', errors: 1, warnings: 0, findings: [{ file: `.xp-gate/result/${gateId}`, severity: 'error', message: 'gate reported failure' }], detail: 'gate failed' };
  if (code === vocabulary.TABLE.NOT_CHECKED.exitCode) {
    return { ...base, status: vocabulary.TABLE.NOT_CHECKED.resultStatus, errors: 0, warnings: 0, findings: [], detail: vocabulary.formatToolMissing(checkId, 'gate reported NOT_CHECKED') };
  }
  return { ...base, status: 'error', errors: 0, warnings: 0, findings: [], detail: `gate exited with code ${code}` };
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
  const { runBashGate, runGate } = require('./gate-runner.js');
  const { validateCheckResult } = require('./check-catalog.js');
  return async ({ check: checkId, mode, sharedResultEnv, options }) => {
    const gate = allGates.find(g => String(g.id) === String(checkId))
      || allGates.find(g => checkIdForGate(g.id) === String(checkId))
      || (CHECK_TO_GATE[checkId] ? allGates.find(g => String(g.id) === CHECK_TO_GATE[checkId]) : undefined);
    if (!gate) throw new Error(`gate-backed check ${checkId} disappeared from the registry`);
    const savedEnv = selectGateEnv(checkId, options, sharedResultEnv);
    const gateInv = gateRunnerLib().describeGateInvocation(gate.id);
    if (gateInv && gateInv.needsHookContext) console.log(`━━━ Gate ${gate.id}: ${gate.name} ━━━`);
    const t0 = Date.now();
    let code;
    try {
      // Bash gate must receive the SAME scope as non-bash, else a clean tree
      // reads as "no changed files" — the SKIP this removes.
      const inv = gateRunnerLib().describeGateInvocation(gate.id);
      if (inv && inv.prePushOnly) {
        code = await runScenarioGate(gate, gateRunnerLib(), target, target, {});
      } else if (inv && inv.needsHookContext) {
        code = await runBashGateWithVerdict(gate.id, target, mode === 'full' ? 'all' : 'diff');
      } else {
        code = await runGate(gate.id, target, { scope: mode === 'full' ? 'all' : 'diff' });
      }
    } finally { restoreGateEnv(savedEnv); }
    const duration = Date.now() - t0;
    // Result's check id MUST be the catalog key (`checkId`) — validateCheckResult
    // enforces equality and a mismatch drops it from the tally.
    const result = gateCodeToResult(checkId, mode, gate.id, code, duration);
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
    const execution = await runCheckScenario({ scenario: 'all', catalog, runner });
    const checkToGate = {};
    for (const checkId of Object.keys(catalog)) {
      checkToGate[checkId] = CHECK_TO_GATE[checkId] ? String(CHECK_TO_GATE[checkId]) : null;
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
async function runGateWithVerdict(gateId, target) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const statusFile = path.join(os.tmpdir(), `xp-gate-status-${process.pid}-${gateId}.txt`);
  const prev = process.env.XP_GATE_STATUS_FILE;
  process.env.XP_GATE_STATUS_FILE = statusFile;
  try {
    const code = await runGate(gateId, target);
    let status;
    try { status = fs.readFileSync(statusFile, 'utf8').trim(); } catch { /* no status written */ }
    try { fs.unlinkSync(statusFile); } catch { /* already gone */ }
    if (status) {
      const fromStatus = verdictFromStatusFile(status);
      // SKIP/WARN/BLOCK from the status file override exit 0; PASS (0) falls
      // through to the process exit code, which remains authoritative.
      if (fromStatus !== 0) return fromStatus;
    }
    return code;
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
    if (status) {
      const fromStatus = verdictFromStatusFile(status);
      // SKIP/WARN/BLOCK from the body's status override exit 0; PASS falls
      // through to the process exit code, which stays authoritative.
      if (fromStatus !== 0) return fromStatus;
    }
    return code;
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

const BRIEF_GATE_NAMES = { '2': 'Duplicates', '3': 'Complexity', '4': 'Principles' };
const COMMIT_TIME_GATES = ['1 lint', '5 tests', '6 Boy Scout', '7 IaC', '8 secrets', '9 sast', '10 build', '11 sprint'];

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
    console.log(`  Gate ${r.id} ${(BRIEF_GATE_NAMES[r.id] || r.id).padEnd(12)} ${verdict}`);
  }
  const rest = sourceFiles.length > 0 ? COMMIT_TIME_GATES.filter((g) => !/^(1 |5 |6 )/.test(g)) : COMMIT_TIME_GATES;
  console.log(`  commit-time (not run here): ${rest.join(', ')}`);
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

function listGates() {
  const { getAllGates } = require('./gate-runner.js');
  const allGates = getAllGates();

  console.log('');
  console.log('XP-Gate Quality Gates:');
  console.log('┌──────┬──────────────────────────────┬──────────────────────────────┬──────────┬──────────────────────────────────────────┐');
  console.log('│ Gate │ Name                         │ Aliases                      │ CLI      │ Description                              │');
  console.log('├──────┼──────────────────────────────┼──────────────────────────────┼──────────┼──────────────────────────────────────────┤');
  for (const gate of allGates) {
    const id = gate.id.padEnd(GATE_ID_COL_WIDTH);
    const name = gate.name.slice(0, GATE_NAME_COL_WIDTH).padEnd(GATE_NAME_COL_WIDTH);
    const aliases = (gate.aliases || []).join(', ').slice(0, GATE_NAME_COL_WIDTH).padEnd(GATE_NAME_COL_WIDTH);
    const inv = require('./gate-runner.js').describeGateInvocation(gate.id);
    const cli = inv && inv.needsHookContext ? 'commit' : (inv && inv.prePushOnly ? 'push' : 'check');
    const desc = gate.description.slice(0, GATE_DESC_COL_WIDTH).padEnd(GATE_DESC_COL_WIDTH);
    console.log(`│ ${id} │ ${name} │ ${aliases} │ ${cli.padEnd(8)} │ ${desc} │`);
  }
  console.log('└──────┴──────────────────────────────┴──────────────────────────────┴──────────┴──────────────────────────────────────────┘');
  console.log('');
  console.log('Legend:');
  console.log('  check   — invokable via xp-gate check <gate-id-or-alias>');
  console.log('  commit  — only runs during git commit (pre-commit hook)');
  console.log('  push    — runs during git push (pre-push hook; via check --scenario pre-push)');
  console.log('');
  console.log('Examples:');
  console.log('  xp-gate check . --gates version,principles,secrets');
  console.log('  xp-gate check . --gates 0,4,8');
  console.log('  xp-gate check secrets');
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
};
