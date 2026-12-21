'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { principles } = require('./principles.js');
const { arch } = require('./arch.js');
const { getGateInfo, runGate, resolveAlias, getAliases, GATE_NOT_RUN } = require('./gate-runner.js');
const checkScenarioModule = require('./check-scenario.js');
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
const CHECK_TO_GATE = {
  // Tool-level checks mapped to the gate that implements them. The explicit
  // table is the contract: resolveScenarioGate falls back to it, not to the
  // registry's semantic-name index (which depends on registry rows and their
  // aliases — review FC-01 found those mismatched).
  'version-consistency': '0',
  'code-quality': '1',
  'duplicate-code': '2',
  'complexity': '3',
  'principles': '4',
  'tests-coverage': '5',
  'architecture': '6',
  'iac-security': '7',
  'secret-scanning': '8',
  'build-integrity': '9',
  'sast': '10',
  'sprint-flow': '11',
  'file-hygiene': '12',
  'mirror-parity': '12b',
  'probe-discipline': '12c',
  'compiler-strictness': '13',
  eslint: '1',
  tsc: '1',
  tests: '5',
  coverage: '5',
  mutation: 'M',
  'code-walkthrough': 'MW',
  'mock-layering': 'ML',
  'ui-sprint': 'UI',
  'prepush-sprint': 'S',
  'mirror-parity-hook': 'MP',
};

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

async function runScenario(scenario, target) {
  const { runGateAsCheck } = require('./check-runner.js');
  const gateRunner = require('./gate-runner.js');
  const pathArg = target || process.cwd();
  // Boy Scout policy needs the changed-file set. Stage diff first; fall back to
  // worktree-vs-HEAD so a local `check --scenario` outside a commit still works.
  const { spawnSync: spRun } = require('node:child_process');
  const gitRun = (args) => {
    const r = spRun('git', args, { cwd: pathArg, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  };
  // Single source for the pre-push range: base-branch merge-base, else upstream,
  // else HEAD~1, else the root commit's tree (review arch CI-02: changedFiles
  // and the status-split lists must use the SAME range).
  // Lazy: only a pre-push run needs the pushed range (review MC-04: pre-commit
  // and --all must not pay up to six git spawns for an unused range).
  let prePushRangeCache = null;
  const prePushRange = () => {
    if (prePushRangeCache) return prePushRangeCache;
    for (const base of ['origin/main', 'origin/master', 'main', 'master']) {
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
  const changedFiles = (() => {
    if (scenario === 'pre-push') return diffNames('ACM');
    const staged = gitRun(['diff', '--cached', '--name-only', '--diff-filter=ACM']);
    if (staged.length > 0) return staged;
    // Worktree-vs-HEAD so a local `check --scenario` outside a commit still works.
    return gitRun(['diff', 'HEAD', '--name-only', '--diff-filter=ACM']);
  })();
  // The bash gate bodies build CHANGED_FILES from git diff --cached unless
  // XP_STAGED_ACM is set. In the pre-push scenario the staged index is the
  // WRONG set (the pushed commits are), so hand the scenario's own change set
  // through that documented env for every gate body call (review CI-02).
  const previousStagedAcm = process.env.XP_STAGED_ACM;
  const prevStagedList = {};
  for (const letter of ['A', 'D', 'M']) prevStagedList[letter] = process.env[`XP_GATE_STAGED_${letter}`];
  let result;
  try {
  if (scenario !== 'pre-push') {
    // Non-pre-push scenarios judge the staged index; an ambient XP_STAGED_ACM
    // from the caller's shell must not leak into the gate bodies (restored in
    // the finally block) (review MC-03).
    delete process.env.XP_STAGED_ACM;
    for (const letter of ['A', 'D', 'M']) delete process.env[`XP_GATE_STAGED_${letter}`];
  }
  if (scenario === 'pre-push') {
    // #809: one env var is capped at 32767 chars (Windows hard limit; gate-0's
    // export_staged_acm_cache applies the same cap on every platform so the
    // handoff cannot be silently dropped midway). Over the cap we drop the
    // handoff and warn (review FC-02).
    const stagedList = changedFiles.join('\n');
    const tooLong = stagedList.length > 32767;
    if (tooLong) {
      // Over the env cap: degrade as a whole (status lists below are dropped
      // too), and say so.
      delete process.env.XP_STAGED_ACM;
      console.error('[xp-gate check --scenario pre-push] change list exceeds the Windows 32767-char env limit; gate bodies fall back to the staged index (degraded)');
    } else {
      // Includes the empty list: set-but-empty means "explicitly no pushed
      // changes" — NOT a fallback to the staged index (review FC-03).
      process.env.XP_STAGED_ACM = stagedList;
    }
    // status-split lists for gates that filter by A/D/M (gate-5, gate-6):
    // derived from the same pushed range as `changedFiles` (review FC-01).
    // When the ACM handoff was dropped (degraded), the status lists are dropped
    // too: gate bodies must judge ONE set — the staged fallback — not a mix of
    // pushed A/D/M lists and staged ACM (review MA-03).
    // One-set invariant (review MA-03/CI-01): if ANY status list overflows the
    // env cap, the WHOLE handoff is withdrawn — never a mix of pushed A/M and
    // staged D inside one gate-5 run.
    let anyListTooLong = false;
    for (const letter of ['A', 'D', 'M']) {
      if (diffNames(letter).join('\n').length > 32767) anyListTooLong = true;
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
  result = await runCheckScenario({
    scenario,
    repoRoot: pathArg,
    changedFiles,
    runner: async ({ check: checkId, mode, sharedResultEnv, options }) => {
      const gate = resolveScenarioGate(gateRunner, checkId);
      if (!gate) {
        return { check: checkId, mode, status: 'error', errors: 0, warnings: 0, findings: [], duration_ms: 0, detail: `no gate for check ${checkId}` };
      }
      // consumes options (e.g. coverage -> tests {coverage:true}) must reach the
      // gate body, otherwise the coverage arm has no report to read (review CI-01).
      const previousCoverageOpt = process.env.XP_GATE_GATE5_COVERAGE;
      if (checkId === 'tests' && options && options.coverage === true) process.env.XP_GATE_GATE5_COVERAGE = '1';
      else delete process.env.XP_GATE_GATE5_COVERAGE;
      const previous = sharedResultEnv && sharedResultEnv.name ? process.env[sharedResultEnv.name] : undefined;
      if (sharedResultEnv && sharedResultEnv.name) process.env[sharedResultEnv.name] = sharedResultEnv.file;
      // Generic shared-result map for every declared dependency (not only tsc).
      const previousSharedMap = process.env.XP_GATE_SHARED_RESULTS;
      if (sharedResultEnv && sharedResultEnv.map && Object.keys(sharedResultEnv.map).length > 0) {
        process.env.XP_GATE_SHARED_RESULTS = JSON.stringify(sharedResultEnv.map);
      } else {
        delete process.env.XP_GATE_SHARED_RESULTS;
      }
      // Scenario mode must reach hook-context gate bodies too: GATE_SCOPE is the
      // documented env of the bash gates (buildPreamble sets it), so export it
      // for incremental/full calls instead of dropping the mode (FIX FC-05).
      const previousGateScope = process.env.GATE_SCOPE;
      process.env.GATE_SCOPE = mode === 'full' ? 'all' : 'diff';
      // Tool-level selector: gate-1 packs eslint + tsc; a scenario entry names
      // one of them, so the gate runs only that sub-check for this call.
      const previousSelector = process.env.XP_GATE_GATE1_CHECK;
      if (checkId === 'eslint' || checkId === 'tsc') process.env.XP_GATE_GATE1_CHECK = checkId;
      else delete process.env.XP_GATE_GATE1_CHECK;
      // gate-5 packs tests + coverage; a scenario entry names one of them.
      const previousG5Selector = process.env.XP_GATE_GATE5_CHECK;
      if (checkId === 'tests' || checkId === 'coverage') process.env.XP_GATE_GATE5_CHECK = checkId;
      else delete process.env.XP_GATE_GATE5_CHECK;
      // Gate may export real file-level findings to this file (e.g. eslint JSON);
      // the adapter reads it so Boy Scout compares real changed-file warnings.
      const findingsFile = path.join(os.tmpdir(), `xp-gate-findings-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      const previousFindings = process.env.XP_GATE_FINDINGS_FILE;
      process.env.XP_GATE_FINDINGS_FILE = findingsFile;
      try {
        return await runGateAsCheck({
          check: checkId,
          mode,
          target: pathArg,
          findingsFile,
          run: (t, opts) => {
            if (gate.prePushOnly) {
              // Push-only gates have no standalone subcommand; their body is the
              // pre-push hook, which runs one selected gate when
              // XP_GATE_PREPUSH_GATE is set (three-layer model scenario runner).
              const { spawnSync } = require('node:child_process');
              const hook = path.join(pathArg, 'githooks', 'pre-push');
              // Give the hook a real ref line: with empty stdin PUSHED_FILES stays
              // empty and context-bound gates stand down (exit 0), which the
              // adapter would read as clean (review CI-02). A new-branch line
              // (remote sha zero) makes the hook compare HEAD against the base
              // branch, the same set a real push of this branch computes.
              const { execFileSync } = require('node:child_process');
              const headSha = (() => {
                try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pathArg, encoding: 'utf8' }).trim(); } catch { return ''; }
              })();
              const refLine = headSha
                ? `refs/heads/${(() => { try { return execFileSync('git', ['branch', '--show-current'], { cwd: pathArg, encoding: 'utf8' }).trim() || 'sprint'; } catch { return 'sprint'; } })()} ${headSha} refs/heads/${(() => { try { return execFileSync('git', ['branch', '--show-current'], { cwd: pathArg, encoding: 'utf8' }).trim() || 'sprint'; } catch { return 'sprint'; } })()} ${'0'.repeat(40)}\n`
                : '';
              const ret = spawnSync('bash', [hook], {
                cwd: pathArg,
                stdio: 'inherit',
                env: (() => {
                  const e = { ...process.env, XP_GATE_PREPUSH_GATE: String(gate.id) };
                  delete e.XP_STAGED_ACM;
                  delete e.XP_GATE_STAGED_A; delete e.XP_GATE_STAGED_D; delete e.XP_GATE_STAGED_M;
                  return e;
                })(),
                input: refLine,
              });
              return ret.status === null ? 2 : ret.status;
            }
            const inv = gateRunner.describeGateInvocation(gate.id);
            return inv && inv.needsHookContext
              ? gateRunner.runBashGate(gate.id, t)
              : gateRunner.runGate(gate.id, t, opts || {});
          },
        });
      } finally {
        if (previousSelector === undefined) delete process.env.XP_GATE_GATE1_CHECK;
        else process.env.XP_GATE_GATE1_CHECK = previousSelector;
        if (previousG5Selector === undefined) delete process.env.XP_GATE_GATE5_CHECK;
        else process.env.XP_GATE_GATE5_CHECK = previousG5Selector;
        if (previousFindings === undefined) delete process.env.XP_GATE_FINDINGS_FILE;
        else process.env.XP_GATE_FINDINGS_FILE = previousFindings;
        if (previousSharedMap === undefined) delete process.env.XP_GATE_SHARED_RESULTS;
        else process.env.XP_GATE_SHARED_RESULTS = previousSharedMap;
        if (previousGateScope === undefined) delete process.env.GATE_SCOPE;
        else process.env.GATE_SCOPE = previousGateScope;
        if (previousCoverageOpt === undefined) delete process.env.XP_GATE_GATE5_COVERAGE;
        else process.env.XP_GATE_GATE5_COVERAGE = previousCoverageOpt;
        try { fs.unlinkSync(findingsFile); } catch { /* absent is fine */ }
        if (sharedResultEnv) {
          if (previous === undefined) delete process.env[sharedResultEnv.name];
          else process.env[sharedResultEnv.name] = previous;
        }
      }
    },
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
  try {
    const { loadRegistry, parseRegistry } = require('./gate-identity.js');
    // Derive "gates belonging to this scenario" from the registry's hook column:
    // pre-commit scenario covers hook=pre-commit rows, pre-push covers hook=pre-push.
    // Avoids the GATE_SCOPES side block here (S6: scope table → config-derived).
    const rows = parseRegistry(loadRegistry().text);
    const scenarioHook = scenario === 'pre-push' ? 'pre-push' : 'pre-commit';
    const plannedGates = new Set();
    for (const key of Object.keys(result.results || {})) {
      const checkId = key.split('/')[0];
      const g = resolveScenarioGate(gateRunner, checkId);
      if (g) plannedGates.add(String(g.id));
    }
    const missing = [];
    for (const row of rows) {
      if (row.hook !== scenarioHook) continue;
      if (row.hook === 'cli') continue;
      if (plannedGates.has(String(row.number))) continue;
      missing.push(String(row.number));
    }
    if (missing.length > 0) {
      console.log(`[xp-gate check --scenario ${scenario}] not-in-scenario (not run, not a pass): ${missing.join(', ')}`);
    }
  } catch {
    /* gate identity unavailable: the scenario run itself already decided */
  }
  return result.exitCode;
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
  // #970 S4: five gates EXECUTE the project's code (test suite, build, toolchain
  // probes). `--all` scans the whole tree; running a repository's suite is a larger
  // commitment, so it needs this explicit opt-in.
  '--allow-exec': 'allowExec',
};

const VALUE_FLAGS = {
  '--scenario': 'scenario',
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
function parseCheckArgs(args) {
  const flags = { all: false, list: false, gateIds: null, changed: false, brief: false, allowExec: false, scenario: null };
  const posArgs = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    const boolField = BOOLEAN_FLAGS[arg];
    if (boolField) {
      flags[boolField] = true;
      i += 1;
    } else if (VALUE_FLAGS[arg] && i + 1 < args.length) {
      flags[VALUE_FLAGS[arg]] = args[i + 1];
      i += 2;
    } else if (arg.startsWith('--scenario=')) {
      flags.scenario = arg.slice('--scenario='.length);
      i += 1;
    } else if (arg === '--gates' && i + 1 < args.length) {
      flags.gateIds = splitGateIds(args[i + 1]);
      i += 2;
    } else if (arg.startsWith('--gates=')) {
      flags.gateIds = splitGateIds(arg.slice('--gates='.length));
      i += 1;
    } else {
      posArgs.push(arg);
      i += 1;
    }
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
 * Coerce a runGate() verdict into a valid process exit code (#657). The only
 * non-numeric verdict is GATE_NOT_RUN (a string sentinel meaning "did not run");
 * it must become 0, because a gate that honestly reported nothing to analyse is
 * not a failure — and passing the string to process.exit() crashes Node.
 * @param {number|string} verdict
 * @returns {number}
 */
function normalizeGateExit(verdict) {
  return typeof verdict === 'number' ? verdict : 0;
}

/** Print the `xp-gate check` usage block. */
function printCheckUsage() {
  console.error('Usage: xp-gate check <file_or_directory|gate-or-alias> [options]');
  console.error('');
  console.error('Options:');
  console.error('  --gates <ids>    Run specific gates (comma-separated IDs or aliases, e.g. "version,4,secrets")');
  console.error('  --all             Run all invokable gates (full checks, report-only, exit 0)');
  console.error('  --scenario <name> Run a configured scenario (pre-commit | pre-push) through the gate-policy layer');
  console.error('  --changed --brief Fast: run only the gates the current diff can trip, one-screen summary');
  console.error('  --list            List all available gates');
  console.error('');
  console.error('Available Gates:');
  console.error('  0/version    1/lint         2/duplicates   3/complexity');
  console.error('  4/principles 5/tests        6/architecture 7/iac');
  console.error('  8/secrets    9/sast         10/build       11/sprint');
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

async function check(args) {
  const opts = parseCheckArgs(args);

  if (opts.list) return listGates();
  if (opts.changed) return runChangedBrief();
  if (opts.scenario) {
    try {
      return await runScenario(opts.scenario, opts.pathArg);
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
  if (opts.all) return checkAllGates(opts.pathArg, { allowExec: opts.allowExec });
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
function formatGateTally(tally) {
  const parts = [`${tally.passed} passed`];
  if (tally.failed > 0) parts.push(`${tally.failed} failed`);
  if (tally.warned > 0) parts.push(`${tally.warned} warned`);
  // Rendered separately from `skipped` on purpose. A gate that could not look
  // is a different claim from one that had nothing to look at, and folding the
  // two together is how #830's "no adapter, assuming none to run" read as a
  // complete run.
  if (tally.notChecked > 0) parts.push(`${tally.notChecked} not-checked`);
  if (tally.skipped > 0) parts.push(`${tally.skipped} skipped`);
  // #970 S4: "this scenario cannot express it" is not the same fact as "it was
  // skipped", and telling a reader to run it differently is the wrong remedy for a
  // gate that needs a staged diff a full-tree scan does not have.
  if (tally.notApplicable > 0) parts.push(`${tally.notApplicable} not-applicable`);
  parts.push(`${tally.total} total`);
  // #778: seven of seventeen surfaces are structurally absent from the CLI path, and a line
  // reading `9 passed / 1 failed / 7 skipped / 17 total` still reads as a verdict. A skill
  // running this in VERIFY had no way to tell that Code Quality, Tests, Build Integrity,
  // Sprint Flow, File Hygiene and Compiler Strictness were never consulted. The skip COUNT is
  // not enough -- it reads as an ordinary tally; the line has to say it measured a subset.
  // Either gap makes the line a subset: skipped and not-checked both mean some
  // gate said nothing about the project.
  if (tally.skipped > 0 || tally.notChecked > 0) parts.push('partial — not a full-gate verdict');
  return parts.join(' / ');
}

/**
 * The exit code a shell gate returns for a WARN verdict.
 *
 * `githooks/lib/gate-status.sh` documents a FOUR-state machine —
 * `BLOCK > WARN > SKIP > PASS` — and `gate-1-entry.sh` escalates to WARN in
 * several places. This constant is the CLI's half of that contract; #908 is what
 * happens when only one side knows about it.
 */
const GATE_WARN_EXIT = 3;

/**
 * The exit code a shell gate returns when it could not check the project.
 *
 * NOT the same claim as SKIP: a skip is "by design this does not apply", while
 * NOT_CHECKED is "this should have been checked and was not" (no adapter, no
 * tool, the run never happened). #830 reported exactly that case as
 * `✅ PASSED -- assuming none to run`.
 *
 * It gets its own exit code so the tally can count it in its own bucket. Sharing
 * GATE_WARN_EXIT would let an unverified gate hide inside the warning count, and
 * sharing the PASS code is the bug #830 fixed.
 */
const GATE_NOT_CHECKED_EXIT = 4;

/**
 * Count gate exit codes into the four verdicts the shell layer recognises.
 *
 * Split out of `checkAllGates` so the arithmetic is testable without a project
 * that happens to make a real gate warn. #908 is exactly the defect that an
 * untestable seam hides: `tally.warned` was initialised, rendered by
 * `formatGateTally`, and never incremented, so every WARN silently landed in
 * `failed` — and a run with 149 warnings and 0 failures printed neither.
 *
 * @param {Array<number|string>} codes exit code or GATE_NOT_RUN sentinel, per gate
 * @param {number} [preSkipped] gates not invokable from the CLI, counted as skipped
 * @returns {{passed: number, failed: number, warned: number, skipped: number, total: number}}
 */
/**
 * Which bucket a gate exit code belongs in.
 *
 * A table rather than an if-chain: the chain grew an arm per verdict until it
 * nested past the clean-code limit, and a table makes the mapping readable as
 * the protocol it is -- the same reason `RANKS` and `EXIT_CODES` in
 * `src/gates/verdict.ts` are tables.
 *
 * Two of these used to be the SAME answer (#908: WARN fell through to `failed`;
 * #830: a missing adapter fell through to `passed`). Naming every arm is what
 * makes a new verdict impossible to add without deciding where it goes.
 */
const CODE_BUCKETS = [
  [GATE_NOT_RUN, 'skipped'],
  [GATE_WARN_EXIT, 'warned'],
  [GATE_NOT_CHECKED_EXIT, 'notChecked'],
  [0, 'passed'],
];

/** @returns {string} the tally field this exit code increments. */
function bucketFor(code) {
  const hit = CODE_BUCKETS.find(([value]) => value === code);
  return hit ? hit[1] : 'failed';
}

function tallyGateCodes(codes, preSkipped = 0) {
  // Every bucket is initialised here, in one place. That is the whole point:
  // #908 was a field that existed in this object and was never incremented,
  // and nothing could see the difference.
  const tally = {
    passed: 0, failed: 0, warned: 0, notChecked: 0,
    skipped: preSkipped, total: codes.length + preSkipped,
  };
  for (const code of codes) tally[bucketFor(code)] += 1;
  return tally;
}

/**
 * #1053: not-applicable gates were pasted on as a field AFTER tallyGateCodes,
 * so the rendered line read "8 passed / 2 failed / 3 not-applicable / 10 total"
 * — the buckets sum to 13 but total says 10. `total` is the whole population
 * this run considered; not-applicable is a bucket in it, so include it.
 */
function tallyWithNotApplicable(codes, preSkipped = 0, notApplicableCount = 0) {
  const tally = tallyGateCodes(codes, preSkipped);
  return {
    ...tally,
    notApplicable: notApplicableCount,
    total: tally.total + notApplicableCount,
  };
}

/**
 * #1051: TS gates report SKIP/WARN with exit code 0 (same as PASS) in
 * `src/gates/verdict.ts`. A status file lets the checker recover the verdict
 * the gate actually reached instead of reading a clean exit as a pass.
 * `@param {string|undefined} status` the gate's written status, if any.
 * @returns {number|string} an exit code or GATE_NOT_RUN sentinel.
 */
function verdictFromStatusFile(status) {
  if (status === 'SKIP' || status === 'NOT_CHECKED') return GATE_NOT_RUN;
  if (status === 'WARN') return GATE_WARN_EXIT;
  if (status === 'BLOCK') return 1;
  return 0; // PASS or no status file → fall back to the process exit code
}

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
  // does not block. The legacy loop that returned 1 on any failure (plus its
  // --allow-exec skips) was the old model.
  return checkAllGatesViaOrchestrator(target, opts);
}

/**
 * Report-only entry point that routes through the shared scenario service.
 *
 * The plan is `all` = every check in the gate-backed catalogue x `full` mode;
 * the orchestrator dedupes by `(check, mode)`, so a shared check (e.g. `tsc`)
 * runs once per run. Gate scopes decide which gates participate in the `full`
 * scenario (`none`, `n/a`, `all *` without `--allow-exec`); the orchestrator
 * applies no gate policy, so the exit code is always 0 and the output lists
 * every check's outcome.
 */
async function checkAllGatesViaOrchestrator(target, opts = {}) {
  const { getAllGates, runBashGate, runGate, GATE_NOT_RUN } = require('./gate-runner.js');
  const { loadGateScopes, loadRegistry } = require('./gate-identity.js');
  const { validateCheckResult } = require('./check-catalog.js');

  const allGates = getAllGates();
  let scopes = new Map();
  try {
    scopes = loadGateScopes(loadRegistry().text);
  } catch {
    scopes = new Map();
  }

  const executed = [];
  const notApplicable = [];
  const skipped = [];

  for (const gate of allGates) {
    const entry = scopes.get(String(gate.id));
    const full = entry ? entry.full : 'all';
    // Push-only gates have no standalone body (pre-push hook only); they cannot
    // run in the CLI full scenario and must not appear as "not applicable".
    if (gate.prePushOnly) { skipped.push({ gate, why: 'push-only gate; runs on git push (pre-push hook)' }); continue; }
    if (full === 'none') { skipped.push({ gate, why: 'does not run in the full scenario' }); continue; }
    if (full === 'n/a') {
      notApplicable.push({ gate, why: 'the full scenario has no staged diff for it to read' });
      continue;
    }
    if (full === 'all *' && !opts.allowExec) {
      skipped.push({ gate, why: 'executes project code; requires --allow-exec' });
      continue;
    }
    executed.push(gate);
  }

  // Gate-backed check catalogue for the orchestrator: one check per executing
  // gate. A gate that implements a shared tool-level check under the scenario
  // vocabulary (gate 1 = eslint + tsc, gate 5 = tests/coverage, M = mutation)
  // is listed under that check id so the shared-result env (XP_GATE_TSC_RESULT)
  // applies to --all too: otherwise --all would key tsc by gate id "1"/"9"/"13"
  // and every consumer would compile again (FIX FC-07).
  // ONE id vocabulary for --all: every catalog key is the tool-level check id.
  // Gates that are not a named check keep their gate id as the check id.
  const PRIMARY_CHECK_FOR_GATE = {
    '0': 'version-consistency', '1': 'tsc', '2': 'duplicate-code', '3': 'complexity',
    '4': 'principles', '5': 'tests', '6': 'architecture', '7': 'iac-security',
    '8': 'secret-scanning', '9': 'build-integrity', '10': 'sast', '11': 'sprint-flow',
    '12': 'file-hygiene', '12b': 'mirror-parity', '12c': 'probe-discipline',
    '13': 'compiler-strictness', 'M': 'mutation', 'ML': 'mock-layering', 'UI': 'ui-sprint',
    'MW': 'code-walkthrough', 'S': 'prepush-sprint', 'MP': 'mirror-parity-hook',
  };
  // consumes edges mirror the scenario catalogue so the orchestrator passes the
  // shared result (XP_GATE_TSC_RESULT) to the consumers in --all too, compiling
  // tsc once (review FC-01 / design AC-10 for --all).
  const CATALOG_CONSUMES = {
    'build-integrity': [{ check: 'tsc', mode: 'same' }],
    'compiler-strictness': [{ check: 'tsc', mode: 'same' }],
  };
  const catalog = {};
  const checkIdForGate = (gateId) => PRIMARY_CHECK_FOR_GATE[String(gateId)] || String(gateId);
  for (const gate of executed) {
    const checkId = checkIdForGate(gate.id);
    const meta = { modes: ['incremental', 'full'] };
    if (CATALOG_CONSUMES[checkId]) meta.consumes = CATALOG_CONSUMES[checkId];
    catalog[checkId] = meta;
  }
  // gate-1 implements TWO tool-level checks (eslint + tsc) and gate-5 two
  // (tests + coverage). In --all each must appear as its own check with the
  // corresponding selector, or mapping gate 1 to tsc loses the eslint arm
  // (review CI-01). They run through the same gate body with the selector env.
  if (executed.some((g) => String(g.id) === '1')) {
    catalog.eslint = { modes: ['incremental', 'full'] };
  }
  if (executed.some((g) => String(g.id) === '5')) {
    catalog.coverage = { modes: ['incremental', 'full'] };
    catalog.coverage.consumes = [{ check: 'tests', mode: 'same', options: { coverage: true } }];
  }

  const EXTRA_CHECK_GATE = { eslint: '1', coverage: '5' };
  const runner = async ({ check: checkId, mode, sharedResultEnv, options }) => {
    const gate = allGates.find((g) => String(g.id) === String(checkId))
      || allGates.find((g) => checkIdForGate(g.id) === String(checkId))
      || (EXTRA_CHECK_GATE[checkId] ? allGates.find((g) => String(g.id) === EXTRA_CHECK_GATE[checkId]) : undefined);
    if (!gate) {
      throw new Error(`gate-backed check ${checkId} disappeared from the registry`);
    }
    // selector env so the shared gate body runs only this sub-check
    const prevG1Sel = process.env.XP_GATE_GATE1_CHECK;
    if (checkId === 'eslint' || checkId === 'tsc') process.env.XP_GATE_GATE1_CHECK = checkId;
    else delete process.env.XP_GATE_GATE1_CHECK;
    const prevG5Sel = process.env.XP_GATE_GATE5_CHECK;
    if (checkId === 'tests' || checkId === 'coverage') process.env.XP_GATE_GATE5_CHECK = checkId;
    else delete process.env.XP_GATE_GATE5_CHECK;
    const prevCov = process.env.XP_GATE_GATE5_COVERAGE;
    if (checkId === 'tests' && options && options.coverage === true) process.env.XP_GATE_GATE5_COVERAGE = '1';
    else delete process.env.XP_GATE_GATE5_COVERAGE;
    const gateInv = gateRunnerLib().describeGateInvocation(gate.id);
    if (gateInv && gateInv.needsHookContext) console.log(`━━━ Gate ${gate.id}: ${gate.name} ━━━`);
    const envName = sharedResultEnv && sharedResultEnv.name ? sharedResultEnv.name : null;
    const previous = envName ? process.env[envName] : undefined;
    if (envName) process.env[envName] = sharedResultEnv.file;
    const previousSharedMap = process.env.XP_GATE_SHARED_RESULTS;
    if (sharedResultEnv && sharedResultEnv.map && Object.keys(sharedResultEnv.map).length > 0) {
      process.env.XP_GATE_SHARED_RESULTS = JSON.stringify(sharedResultEnv.map);
    }
    const t0 = Date.now();
    let code;
    try {
      const inv = gateRunnerLib().describeGateInvocation(gate.id);
      // The bash gate path must receive the SAME scope as the non-bash one.
      // Without it the gate body builds its change set from `git diff --cached`
      // (gate-context.sh) and a clean tree reads as "no changed code files in
      // this run (scope: diff)" — the very SKIP this issue family exists to remove.
      code = inv && inv.needsHookContext
        ? runBashGate(gate.id, target, { scope: mode === 'full' ? 'all' : 'diff' })
        : await runGate(gate.id, target, { scope: mode === 'full' ? 'all' : 'diff' });
    } finally {
      if (envName) {
        if (previous === undefined) delete process.env[envName];
        else process.env[envName] = previous;
      }
      if (previousSharedMap === undefined) delete process.env.XP_GATE_SHARED_RESULTS;
      else process.env.XP_GATE_SHARED_RESULTS = previousSharedMap;
      if (prevG1Sel === undefined) delete process.env.XP_GATE_GATE1_CHECK;
      else process.env.XP_GATE_GATE1_CHECK = prevG1Sel;
      if (prevG5Sel === undefined) delete process.env.XP_GATE_GATE5_CHECK;
      else process.env.XP_GATE_GATE5_CHECK = prevG5Sel;
      if (prevCov === undefined) delete process.env.XP_GATE_GATE5_COVERAGE;
      else process.env.XP_GATE_GATE5_COVERAGE = prevCov;
    }
    const duration = Date.now() - t0;
    // The result's check id MUST be the catalog key the orchestrator planned
    // (`checkId`), not the gate id: validateCheckResult enforces equality and a
    // mismatch silently drops the gate from the tally (review CI-01).
    let result;
    if (code === GATE_NOT_RUN) {
      result = { check: checkId, mode, status: 'not_applicable', errors: 0, warnings: 0, findings: [], duration_ms: duration, detail: 'gate returned NOT_RUN' };
    } else if (code === 0) {
      result = { check: checkId, mode, status: 'clean', errors: 0, warnings: 0, findings: [], duration_ms: duration, detail: 'gate passed' };
    } else if (code === 3) {
      result = { check: checkId, mode, status: 'findings', errors: 0, warnings: 1, findings: [{ file: `.xp-gate/result/${gate.id}`, severity: 'warning', message: 'gate reported WARN (exit 3)' }], duration_ms: duration, detail: 'gate warned' };
    } else if (code === 1) {
      result = { check: checkId, mode, status: 'findings', errors: 1, warnings: 0, findings: [{ file: `.xp-gate/result/${gate.id}`, severity: 'error', message: 'gate reported failure (exit 1)' }], duration_ms: duration, detail: 'gate failed' };
    } else {
      result = { check: checkId, mode, status: 'error', errors: 0, warnings: 0, findings: [], duration_ms: duration, detail: `gate exited with code ${code}` };
    }
    validateCheckResult(result);
    return result;
  };

  const execution = await runCheckScenario({ scenario: 'all', catalog, runner });

  const codes = [];
  const missingResults = [];
  // Every executed gate's PRIMARY check AND the extra sub-checks added above
  // are counted; a missing result is an explicit error row, never skipped
  // silently (review CI-02).
  // Every catalog key the plan contains is a check to tally: deriving from the
  // catalog (not a second hardcoded list) keeps sub-checks like eslint/coverage
  // in step with what the runner actually executed (review MC-01).
  const countedKeys = Object.keys(catalog);
  for (const key of countedKeys) {
    const result = execution.results[`${key}/full`];
    if (!result) { missingResults.push(key); codes.push(2); continue; }
    if (result.status === 'clean') codes.push(0);
    else if (result.status === 'not_applicable') codes.push(GATE_NOT_RUN);
    else if (result.status === 'findings') codes.push(result.errors > 0 ? 1 : 3);
    else codes.push(2);
  }
  if (missingResults.length > 0) {
    console.log(`[xp-gate check --all] no result recorded for: ${missingResults.join(', ')} (counted as errors)`);
  }
  const tallyWithNA = tallyWithNotApplicable(codes, 0, notApplicable.length);

  console.log(`[xp-gate check --all] ${formatGateTally(tallyWithNA)}`);
  if (notApplicable.length > 0) {
    console.log(
      `[xp-gate check --all] not applicable here: ${notApplicable.map(n => `${n.gate.id}`).join(', ')} ` +
        '(no staged diff in the full scenario)'
    );
  }
  if (tallyWithNA.skipped > 0) {
    console.log(
      `[xp-gate check --all] did not run: ${skipped.map(x => `${x.gate.id}`).join(', ') || tallyWithNA.skipped} ` +
        '(see the reasons above)'
    );
  }
  // Report-only: no gate policy, exit 0 regardless of findings.
  return 0;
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
  if (code === 0) return 'PASS';
  if (code === GATE_NOT_RUN) return 'SKIP';
  if (code === GATE_WARN_EXIT) return 'WARN';
  return 'BLOCK';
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
    if (verdict === 'BLOCK') failures += 1;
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

function listGates() {
  const { getAllGates } = require('./gate-runner.js');
  const allGates = getAllGates();

  console.log('');
  console.log('XP-Gate Quality Gates:');
  console.log('┌──────┬──────────────────────────────┬──────────────────────────────┬──────────┬──────────────────────────────────────────┐');
  console.log('│ Gate │ Name                         │ Aliases                      │ CLI      │ Description                              │');
  console.log('├──────┼──────────────────────────────┼──────────────────────────────┼──────────┼──────────────────────────────────────────┤');
  for (const gate of allGates) {
    const id = gate.id.padEnd(4);
    const name = gate.name.slice(0, 28).padEnd(28);
    const aliases = (gate.aliases || []).join(', ').slice(0, 28).padEnd(28);
    const inv = require('./gate-runner.js').describeGateInvocation(gate.id);
    const cli = inv && inv.needsHookContext ? 'commit' : (inv && inv.prePushOnly ? 'push' : 'check');
    const desc = gate.description.slice(0, 40).padEnd(40);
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
  runScenario, resolveGateToken, resolveScenarioGate, parseCheckArgs, gitChangedNames, readChangedFiles,
  check, checkAllGates, formatGateTally, runChangedBrief, fileExtension,
  printBriefSummary, normalizeGateExit, celebrateCleanRun,
  tallyGateCodes, tallyWithNotApplicable, verdictFromStatusFile, verdictLabel,
  runDefaultChecks,
};
