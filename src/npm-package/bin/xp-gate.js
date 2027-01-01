#!/usr/bin/env node
// allow: SIZE_OK - the CLI command registry is one declarative block; splitting
// it would scatter the command surface across files and break `xp-gate --help`.
const path = require('path');
const { init } = require('../lib/init.js');
const { delphiSetup } = require('../lib/delphi-setup.js');
const { runDelphiReview } = require('../scripts/delphi-review-cli.cjs');
const { installSkill } = require('../lib/install-skill.js');
const { updateSkill } = require('../lib/update-skill.js');
const { uninstallSkill } = require('../lib/uninstall-skill.js');
const { uninstall } = require('../lib/uninstall.js');
const { doctor } = require('../lib/doctor.js');
const { parseSkillFlags, SKILL_FLAGS_BY_COMMAND } = require('../lib/shared-utils.js');
const { checkDeps } = require('../lib/detect-deps.js');
const { migrate } = require('../lib/migrate.js');
const { handleBaseline } = require('../lib/baseline.js');
const { check } = require('../lib/check.js');
const { principles } = require('../lib/principles.js');
const { arch, archGenerate, archCheck } = require('../lib/arch.js');
const { runCoverageCli } = require('../lib/arch-coverage.js');
const { scaffoldArchUnit } = require('../lib/archunit-scaffold.js');
const { upgrade } = require('../lib/upgrade.js');
const { bootstrap } = require('../lib/bootstrap.js');
const { updateHooks } = require('../lib/update-hooks.js');
const { handleRuntimeJournal } = require('../lib/runtime-journal.js');
const { handleSyncMirrors } = require('../lib/mirror-sync.js');
const gateRunner = require('../lib/gate-runner.js');

/** Timeout for the audit tsx subprocess (ms). */
const AUDIT_SUBPROCESS_TIMEOUT_MS = 120000;
/** Audit table column widths. */
const AUDIT_TIMESTAMP_WIDTH = 19;
const AUDIT_GATE_ID_WIDTH = 8;
const AUDIT_GATE_NAME_WIDTH = 19;
const AUDIT_PASS_WIDTH = 6;
const AUDIT_ISSUES_WIDTH = 6;
const AUDIT_DURATION_WIDTH = 9;
const AUDIT_TRIGGER_WIDTH = 8;
const AUDIT_STATS_GATE_ID_WIDTH = 16;
const AUDIT_STATS_PASS_WIDTH = 6;
const AUDIT_STATS_AVG_WIDTH = 6;

// #392-#6: a user-supplied path embedded in a shell command string lets cmd.exe
// interpret metacharacters (& | ^ < > % ! " and newline) and execute injected
// commands. On POSIX a bare spawn (shell:false) passes argv as discrete,
// uninterpreted bytes, so nothing is injectable. On win32 a `.cmd` wrapper such
// as npx.cmd cannot be launched without a shell (CreateProcess raises EINVAL),
// so we must shell out through cmd.exe -- and we only do so AFTER rejecting any
// argument that carries a cmd metacharacter. Rejection, not escaping, is the
// safe defense: a path containing a metachar is refused outright rather than
// risk a quoting mistake. This guard must stay in front of every launcher.
// \r joins \n: cmd treats a stray carriage return as a command separator too
// (Delphi walkthrough R1, MN-01).
const CMD_METACHAR_RE = /[&|^<>%!"\n\r]/;

// The ONLY place a child process may be launched with an engaged shell.
// Named so a static grep stays readable, and pinned by check-alignment-cli
// .test.mjs: no other launcher in this file may enable a shell.
const SHELL_ON_WINDOWS_ONLY = process.platform === 'win32';

function firstUnsafeArg(argv) {
  for (const arg of argv) {
    if (typeof arg === 'string' && CMD_METACHAR_RE.test(arg)) return arg;
  }
  return undefined;
}

function quoteForCmdShell(arg) {
  // With an engaged shell node concatenates file+args into one cmd.exe command
  // string WITHOUT quoting (DEP0190), so an argument carrying a space would
  // split into multiple argv elements downstream. Double-quoting is safe here
  // ONLY because every caller has already run firstUnsafeArg: the character "
  // that could break out of the quote is on the rejection list.
  return `"${arg}"`;
}

function spawnNpx(tsxArgs) {
  const { spawnSync } = require('child_process');
  // Reject any user-supplied argument that could be interpreted by cmd.exe.
  // Every element of tsxArgs beyond the fixed tokens (-y tsx <script>) is a
  // user path; a metachar there is refused, not quoted, per #392-#6.
  const unsafe = firstUnsafeArg(tsxArgs);
  if (unsafe) {
    console.error(`check-alignment: refusing path containing a shell metacharacter: ${unsafe}`);
    return { status: 1 };
  }
  const isWin = process.platform === 'win32';
  // The shell engages on win32 only, and is only safe because every user
  // argument above is guaranteed metachar-free; each token additionally gets
  // cmd quoting so spaces survive (see quoteForCmdShell).
  // Guarded IO: a failed spawn must surface as a result, not crash the CLI.
  const argv = ['-y', 'tsx', ...tsxArgs];
  let result;
  try {
    result = spawnSync(isWin ? 'npx.cmd' : 'npx', isWin ? argv.map(quoteForCmdShell) : argv, {
      stdio: 'inherit',
      shell: SHELL_ON_WINDOWS_ONLY,
    });
  } catch (err) {
    return { status: 1, error: err };
  }
  return result || { status: 1 };
}

function handleUIReview(subargs = []) {
  const uiReviewPath = path.join(__dirname, '..', 'lib', 'ui-review.ts');
  const allowed = new Set(['--design-approved', '--browser-qa-approved']);
  const flags = subargs.filter((arg) => allowed.has(arg));
  const result = spawnNpx([uiReviewPath, ...flags]);
  process.exitCode = result.error ? 1 : (result.status === 0 ? 0 : 1);
}

function runAlignmentInProcess(specPath, testDirs, outputPath, jsonMode, runFullAlignment) {
  const { execFileSync } = require('child_process');
  if (!runFullAlignment) {
    // Loaded lazily by the caller inside the tsx guard; kept optional so an
    // in-repo direct call still works.
    ({ runFullAlignment } = require('../lib/test-alignment.ts'));
  }
  let headCommit = 'unknown';
  try {
    headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() || 'unknown';
  } catch (err) {
    headCommit = 'unknown';
  }
  let report;
  try {
    report = runFullAlignment({
      specPath,
      testDirs: testDirs || undefined,
      headCommit,
      outputPath: outputPath || undefined,
    });
  } catch (err) {
    console.error('check-alignment failed:', err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('Status:', report.alignment_status);
    console.log('Score:', report.score);
    console.log('Misaligned:', report.misaligned_tests.length);
  }
  // exitCode-style contract (#392 review): never process.exit() right after a
  // JSON print — buffered stdout must flush. Returning the code and letting the
  // dispatcher end the turn naturally is what keeps --json output complete.
  return report.alignment_status === 'PASS' ? 0 : 1;
}

function runAlignmentViaNpx(runnerPath, specPath, testDirs, outputPath, jsonMode) {
  // User-supplied paths travel as discrete argv elements routed through
  // spawnNpx, which refuses any argument carrying a cmd metacharacter before a
  // shell can see it (#392-#6). The runner script path is a fixed internal path.
  const argv = [runnerPath, '--spec', specPath];
  if (testDirs) argv.push('--tests', testDirs[0]);
  if (outputPath) argv.push('--output', outputPath);
  if (jsonMode) argv.push('--json');
  const result = spawnNpx(argv);
  if (result.error) {
    console.error('check-alignment: unable to load the alignment engine (tsx unavailable).');
    console.error(result.error.message);
    return 1;
  }
  return result.status === 0 ? 0 : 1;
}

/**
 * Parse check-alignment's flags.
 *
 * Extracted from runAlignmentCheck, which measured 63 lines against a 50-line
 * rule. The flags are one independent question; the injection guard and the
 * loader dance are two more.
 *
 * @param {string[]} subargs
 * @returns {{specPath: string, testDirs: string[]|undefined, outputPath: string|undefined, jsonMode: boolean}}
 */
function parseAlignmentArgs(subargs) {
  const pick = (flag) => {
    const i = subargs.indexOf(flag);
    return i >= 0 ? subargs[i + 1] : undefined;
  };
  const testsValue = pick('--tests');
  return {
    specPath: pick('--spec') ?? path.join(process.cwd(), 'specification.yaml'),
    testDirs: testsValue === undefined ? undefined : [testsValue],
    outputPath: pick('--output'),
    jsonMode: subargs.includes('--json'),
  };
}

/**
 * Refuse a path containing a shell metacharacter (#392-#6 / Delphi R1 MJ-02).
 *
 * Runs BEFORE any launcher, including the in-process fast path, so both
 * platforms refuse identically. Behavioural, not shape-only.
 *
 * @param {{specPath: string, testDirs?: string[], outputPath?: string}} args
 * @returns {1|null} exit code when refused
 */
function refuseUnsafeAlignmentPath({ specPath, testDirs, outputPath }) {
  for (const value of [specPath, ...(testDirs || []), outputPath].filter((v) => v !== undefined)) {
    const unsafe = firstUnsafeArg([value]);
    if (unsafe) {
      console.error(`check-alignment: refusing path containing a shell metacharacter: ${unsafe}`);
      return 1;
    }
  }
  return null;
}

async function runAlignmentCheck(subargs) {
  const args = parseAlignmentArgs(subargs);
  const refused = refuseUnsafeAlignmentPath(args);
  if (refused !== null) return refused;

  const runnerPath = path.join(__dirname, '..', 'lib', 'check-alignment-runner.cjs');

  // #894: the runner is referenced by PATH, so a packaging mistake turned this
  // command into a bare ERR_MODULE_NOT_FOUND stack trace, shipped in every
  // version before 0.41.10. A gate that cannot start must say what is missing.
  if (!require('node:fs').existsSync(runnerPath)) {
    console.error('❌ BLOCKED - check-alignment: the alignment runner is missing from this install.');
    console.error(`   Expected: ${runnerPath}`);
    console.error('   This is a packaging fault, not a problem with your project.');
    console.error('   Reinstall with: npm install -g @boyingliu01/xp-gate@latest');
    return 1;
  }

  // Primary: run the engine in-process via tsx/cjs (fast path, works in-repo).
  // Fall back to `npx -y tsx` when tsx is not resolvable, which is the published
  // global install (the package ships zero runtime deps).
  //
  // The try guards ONLY the module-LOAD step. The engine call sits outside it: an
  // engine-level failure is a real bug that must surface, not be misattributed to
  // "tsx unavailable" (Delphi R2 CI-02).
  let runFullAlignment;
  try {
    require('tsx/cjs');
    ({ runFullAlignment } = require('../lib/test-alignment.ts'));
  } catch (err) {
    if (!err || (err.code !== 'MODULE_NOT_FOUND' && !/Cannot find module/.test(String(err && err.message)))) {
      throw err;
    }
    return runAlignmentViaNpx(runnerPath, args.specPath, args.testDirs, args.outputPath, args.jsonMode);
  }
  return runAlignmentInProcess(args.specPath, args.testDirs, args.outputPath, args.jsonMode, runFullAlignment);
}

const COMMANDS = {
  'init': {
    description: 'Initialize xp-gate (use --global for all projects)',
    run: subargs => init(subargs).then(code => process.exit(code)),
    usage: 'xp-gate init [--global] [--yes]'
  },
  'setup-global': {
    description: 'Set up xp-gate globally for all git projects',
    run: () => init(['--global']).then(code => process.exit(code)),
    usage: 'xp-gate setup-global'
  },
  'delphi-setup': {
    description: 'Rebind the three Qoder Delphi expert agents to distinct built-in models (#414)',
    run: subargs => delphiSetup(subargs).then(code => process.exit(code)),
    usage: 'xp-gate delphi-setup --model architecture=<id> --model technical=<id> --model security=<id> [--global|--local --project <dir>]'
  },
  'delphi': {
    description: 'Delphi subcommands (#796): delphi review --subject <file> [--rounds 1-5] [--mode design|code-walkthrough|requirements] [--gate-mw]',
    run: subargs => {
      if (subargs[0] !== 'review') {
        console.error('Usage: xp-gate delphi review --subject <file> [--rounds 1-5] [--mode design|code-walkthrough|requirements] [--gate-mw]');
        process.exit(1);
        return;
      }
      const result = runDelphiReview(subargs.slice(1));
      if (result.error) console.error(`[delphi-review] ERROR: ${result.error}`);
      process.exit(result.exitCode);
    },
    usage: 'xp-gate delphi review --subject <file> [--rounds 1-5] [--mode design|code-walkthrough|requirements] [--gate-mw]'
  },
  'install-skill': {
    description: 'Install a xp-gate skill from the package bundle',
    run: subargs => {
      const name = subargs[0];
      if (!name) {
        console.error('Error: Skill name required');
        console.error('Usage: xp-gate install-skill <name> [--verbose] [--force]');
        process.exit(1);
      }
      const options = parseOptions(subargs.slice(1), 'install-skill');
      installSkill(name, options).then(code => process.exit(code));
    },
    usage: 'xp-gate install-skill <name> [--verbose] [--force]'
  },
  'update-skill': {
    description: 'Update installed skill(s)',
    run: subargs => {
      // Extract the valueless flags BEFORE taking subargs[0] as the name.
      //
      // #347 fixed this for --all only, so `xp-gate update-skill --check` still
      // took `--check` as a skill name and failed with "--check is not
      // installed" (#725). Splitting the flags out once keeps the two cases from
      // drifting apart again.
      // Read the flag list from SKILL_FLAGS_BY_COMMAND so a flag added there is
      // never mistaken for a skill name here -- that drift is what broke #347 and
      // then #725 in the same place.
      const flags = SKILL_FLAGS_BY_COMMAND['update-skill'] || [];
      const present = flags.filter((f) => subargs.includes(f));
      const rest = subargs.filter((s) => !flags.includes(s));

      const options = parseOptions(rest.slice(1), 'update-skill');
      for (const flag of present) {
        options[flag.replace(/^--/, '')] = true;
      }
      // An explicit name wins for the single-skill path; --all/--check ignore it.
      const name = present.length > 0 ? undefined : rest[0];
      updateSkill(name, options).then(code => process.exit(code));
    },
    usage: 'xp-gate update-skill [<name>] [--all] [--check]'
  },
  'uninstall-skill': {
    description: 'Uninstall a xp-gate skill',
    run: subargs => {
      const name = subargs[0];
      if (!name) {
        console.error('Error: Skill name required');
        console.error('Usage: xp-gate uninstall-skill <name>');
        process.exit(1);
      }
      const options = parseOptions(subargs.slice(1), 'uninstall-skill');
      uninstallSkill(name, options).then(code => process.exit(code));
    },
    usage: 'xp-gate uninstall-skill <name> [--force]'
  },
  'uninstall': {
    description: 'Uninstall xp-gate (reverse of init)',
    run: subargs => uninstall(subargs).then(code => process.exit(code)),
    usage: 'xp-gate uninstall [--dry-run] [--force] [--local|--global]'
  },
  'migrate': {
    description: 'Migrate from v0.4.x (GitHub Packages) to v0.5.x (public npm)',
    run: subargs => migrate(subargs).then(code => process.exit(code)),
    usage: 'xp-gate migrate [--dry-run]'
  },
  'star-notice': {
    description: 'Control the star invitation shown on --version / init / check',
    run: subargs => process.exit(require('../lib/star-notice.js').cli(subargs)),
    usage: 'xp-gate star-notice [--off | --status]'
  },
  'doctor': {
    description: 'Diagnose xp-gate installation health',
    run: subargs => {
      // `xp-gate doctor delphi` is a dedicated chain diagnosis (#414 REQ-3),
      // not a flag of the generic doctor run.
      if (subargs[0] === 'delphi') {
        const { doctorDelphi } = require('../lib/doctor.js');
        return doctorDelphi({}).then(code => process.exit(code));
      }
      // #915: report sprint staleness alongside the doctor run. Done HERE, not
      // inside doctor.js, because that module is 4 437 lines with a baselined
      // large-file warning, and Boy Scout requires <=5-warning files be cleared
      // -- measured, it BLOCKs on any touch at all. Wrapping at the CLI keeps
      // the user-visible behaviour the design promises without forcing a
      // 4 000-line refactor into a sprint about the guard.
      //
      // Machine-readable modes (--json / --format json) are skipped: injecting a
      // human line into a JSON document would corrupt it, and the same check is
      // available to a script through the module directly.
      const machineReadable = subargs.includes('--json')
        || subargs.includes('--format')
        || subargs.includes('--brief');
      if (!machineReadable) {
        try {
          const { checkSprintStaleness } = require('../lib/sprint-staleness.js');
          const check = checkSprintStaleness();
          if (check.status === 'WARN') {
            console.log(`\n   ⚠ ${check.name}: ${check.detail}`);
          }
        } catch (err) {
          // A diagnostic add-on must never break doctor itself -- but it must
          // not hide its own failure either. A silent `catch {}` here would make
          // "the staleness check crashed" and "the sprint is fine" print the
          // same nothing, which is the shape this whole issue is about.
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`\n   ⚠ Sprint state: check could not run (${msg}) -- NOT a pass`);
        }
      }
      return doctor(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate doctor [--fix [--install-tools] | --sync-hooks [--force] | --refresh-env | --brief] | --json | --format json  (--brief is a read-only one-shot fact dump and refuses --fix/--sync-hooks/--install-tools/--force; the two machine-readable modes print one JSON document and refuse --fix/--sync-hooks; --refresh-env is read-only so it combines with them)'
  },
  'ui-review': {
    description: 'Run UI review for non-sprint developers (generates .ui-gate-result.json; default PENDING)',
    run: subargs => handleUIReview(subargs),
    usage: 'xp-gate ui-review [--design-approved] [--browser-qa-approved]'
  },
  'audit': {
    description: 'Gate audit logging (record, --tail, --stats)',
    run: subargs => handleAudit(subargs),
    usage: 'xp-gate audit [--tail [N]|--stats|record --gate-id X --gate-name Y ...]'
  },
  'baseline': {
    description: 'Manage lint baselines (create, show, reset, diff)',
    run: subargs => handleBaseline(subargs).then(code => process.exit(code)),
    usage: 'xp-gate baseline <create|show|reset|diff>'
  },
  'check': {
    description: 'Run quality gates (--list, --all, --gates <ids>, --changed --brief, or <gate-id>)',
    run: subargs => check(subargs).then(code => process.exit(code)),
    usage: 'xp-gate check <file_or_directory|gate_number> [--gates gates] [--all] [--changed --brief] [--list]'
  },
  'principles': {
    description: 'Run Clean Code + SOLID principles checker (Gate 4 standalone)',
    run: subargs => principles(subargs).then(code => process.exit(code)),
    usage: 'xp-gate principles <file_or_directory> [--format console|json|sarif]'
  },
  'arch': {
    description: 'Run architecture validation (Gate 6 standalone; built-in rules, baseline ratchet). Subcommands: arch generate [--check] generates native tool configs from .layer-contract.yaml (#690)',
    run: subargs => {
      if (subargs[0] === 'generate') {
        const code = archGenerate(subargs.slice(1));
        process.exitCode = code;
        return Promise.resolve();
      }
      if (subargs[0] === 'check') {
        return archCheck(subargs.slice(1)).then(code => process.exit(code));
      }
      if (subargs[0] === 'coverage') {
        const code = runCoverageCli(subargs.slice(1));
        process.exitCode = code;
        return Promise.resolve();
      }
      if (subargs[0] === 'scaffold') {
        const rest = subargs.slice(1);
        const tFlag = rest.indexOf('--template');
        const template = tFlag >= 0 ? (rest[tFlag + 1] || 'both') : 'both';
        const pFlag = rest.indexOf('--package');
        const packageName = pFlag >= 0 ? rest[pFlag + 1] : undefined;
        const root = rest.find((a) => !a.startsWith('--') && a !== template && a !== packageName) || '.';
        try {
          const res = scaffoldArchUnit({ root, template, packageName, force: rest.includes('--force') });
          console.log(`[xp-gate arch scaffold] package ${res.packageName}: wrote ${res.written.length} test class(es)` + (res.skipped.length ? `, skipped ${res.skipped.length} existing` : ''));
          for (const f of res.written) console.log(`  ${f}`);
          return Promise.resolve();
        } catch (err) {
          console.error(err.message);
          process.exitCode = 1;
          return Promise.resolve();
        }
      }
      return arch(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate arch [--use-config <path>] | xp-gate arch generate [--check] [--contract <file>] [root] | xp-gate arch check [--contract <file>] [--write-baseline] [root] | xp-gate arch coverage [--json] [root] | xp-gate arch scaffold [--template layered|ddd|both] [--package <pkg>] [--force] [root]'
  },
  'check-alignment': {
    description: 'Run test-specification alignment check (deterministic, no LLM)',
    run: subargs => runAlignmentCheck(subargs).then(code => {
      // exitCode, not process.exit(): the in-process --json document must flush
      // its buffered stdout before the process ends (#392 review, MJ-01).
      process.exitCode = code;
    }).catch(err => {
      // A quality gate must fail with a deterministic exit code and a real
      // message — never an unhandled rejection whose code depends on Node's
      // default mode (Delphi walkthrough R2, MJ-02).
      console.error('check-alignment: unexpected failure:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }),
    usage: 'xp-gate check-alignment [--spec <path>] [--tests <dir>] [--json] [--output <path>]'
  },
  'upgrade': {
    description: 'Check for xp-gate updates (--preview for JSON, --apply to upgrade)',
    run: subargs => upgrade(subargs).then(code => process.exit(code)),
    usage: 'xp-gate upgrade [--preview] [--apply]'
  },
  'bootstrap': {
    description: 'Install CLI tools required by quality gates. Also invoked by "xp-gate init --yes"',
    run: subargs => process.exit(bootstrap(subargs)),
    usage: 'xp-gate bootstrap [--dry-run] [--verbose]'
  },
  'sprint-status': {
    description: 'Show Sprint Flow progress (reads .sprint-state/sprint-state.json)',
    run: subargs => {
      const { handleSprintStatus } = require('../lib/sprint-status.js');
      handleSprintStatus(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate sprint-status [--json] [--watch] [--dir <path>] [--rework-check] [--window-days N]'
  },
  'retro': {
    description: 'Generate sprint engineering retrospective (#369)',
    run: subargs => {
      const { handleRetro } = require('../lib/retro.js');
      handleRetro(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate retro [--days N] [--all] [--json] [--sprint <id>]'
  },
  'runtime-journal': {
    description: 'Measure the AGENTS.md runtime rules (blocking waits, sleep/polling, call batching) from agent session journals (#712)',
    run: subargs => process.exit(handleRuntimeJournal(subargs)),
    usage: 'xp-gate runtime-journal [--days N] [--json] [--sessions-dir <path>]'
  },
  'cognition': {
    description: 'Advisory CCN × CogC divergence report: where CCN cannot see reading difficulty (#748)',
    run: subargs => {
      const { handleCognition } = require('../lib/cognition.js');
      process.exit(handleCognition(subargs));
    },
    usage: 'xp-gate cognition [--top N] [--json] [--paths <p...>] [--include-mirrors] [--lang <ext>]'
  },
  'exceptions': {
    description: 'Report the structured exception registry: expired / expiring / invalid entries (#608)',
    run: subargs => {
      const { handleExceptions } = require('../lib/exceptions.js');
      process.exit(handleExceptions(subargs));
    },
    usage: 'xp-gate exceptions [--json] [--dir <path>]'
  },
  'sync-mirrors': {
    description: 'Report or repair drift between canonical trees and their npm-package mirrors; dry-run unless --write (#713)',
    run: subargs => process.exit(handleSyncMirrors(subargs)),
    usage: 'xp-gate sync-mirrors [--write] [--json]'
  },
  'gate-coverage': {
    description: 'One view of compliance against every gate: PASS / DEBT / SKIP / FAIL, with debt and evidence (#636)',
    run: subargs => {
      const { main } = require('../lib/gate-coverage.js');
      const { execFileSync } = require('node:child_process');
      let headCommit;
      try {
        headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      } catch {
        headCommit = undefined;
      }
      process.exit(main(subargs, { headCommit }));
    },
    usage: 'xp-gate gate-coverage [--json] [--debt] [--strict] [--branch <name>]'
  },
  'gate-capability': {
    description: 'Publish which execution path can run which gate, derived from the registry (REQ-D2)',
    run: subargs => {
      const { capabilityMatrix } = require('../lib/gate-capability.js');
      const matrix = capabilityMatrix();

      if (subargs.includes('--json')) {
        process.stdout.write(`${JSON.stringify(matrix, null, 2)}\n`);
        return;
      }

      // Rendered as a table with the reason spelled out. The point of this
      // command is that "cannot run here" stops being a footnote: a reader sees
      // WHY each gate is unavailable instead of inferring it from silence.
      const displayId = (gate) => gate.gateId || String(gate.gate);
      const width = Math.max(...matrix.gates.map(gate => displayId(gate).length));

      // Drift first. If the two sources disagree the labels below are not
      // trustworthy, so saying that comes before showing them.
      if (matrix.drift.length > 0) {
        process.stdout.write('\n⚠️  SOURCE DRIFT — these labels are not trustworthy:\n');
        for (const problem of matrix.drift) {
          process.stdout.write(`  gate ${problem.gate} (${problem.slug}): ${problem.problem}\n`);
        }
      }

      process.stdout.write('\n━━━ GATE CAPABILITY ━━━\n\n');
      process.stdout.write(`  ${matrix.summary.runnable} runnable / ${matrix.summary.commitOnly} commit-only`);
      process.stdout.write(` / ${matrix.summary.pushOnly} push-only / ${matrix.summary.unreachable} unreachable`);
      process.stdout.write(` of ${matrix.summary.total}\n\n`);
      process.stdout.write('  commit-only = needs the git-staged set, which exists only during git commit\n');
      process.stdout.write('  push-only   = runs on git push; no xp-gate subcommand is registered\n\n');
      for (const gate of matrix.gates) {
        const id = displayId(gate).padStart(width);
        process.stdout.write(`  ${id}  ${gate.capability.padEnd(12)}  ${gate.slug}\n`);
        if (gate.reason) process.stdout.write(`  ${' '.repeat(width)}  ${' '.repeat(12)}  └─ ${gate.reason}\n`);
      }
      process.stdout.write(`\n  registry:    ${matrix.registry}\n`);
      process.stdout.write('  runnability: gate-runner GATE_REGISTRY.preCommitOnly\n\n');
    },
    usage: 'xp-gate gate-capability [--json]'
  },
  'gate-rules': {
    description: 'Print the gate limits that can block a commit, generated from the files that define them (#652)',
    run: subargs => {
      const { collectGateRules, renderGateRules, renderGateRulesCard } = require('../lib/gate-rules.js');
      const rules = collectGateRules({ cwd: process.cwd() });
      if (subargs.includes('--card') && subargs.includes('--json')) {
        process.stderr.write('xp-gate gate-rules: --card and --json are mutually exclusive\n');
        process.exit(1);
      }
      if (subargs.includes('--card')) {
        process.stdout.write(renderGateRulesCard(rules));
        return;
      }
      if (subargs.includes('--json')) {
        process.stdout.write(`${JSON.stringify(rules, null, 2)}\n`);
        return;
      }
      // Generated, never hand-copied: a checklist that drifts from the config it
      // describes teaches the wrong rule and then contradicts it at commit time.
      process.stdout.write(`${renderGateRules(rules)}\n`);
    },
    usage: 'xp-gate gate-rules [--json | --card]'
  },
  'rework': {
    description: 'Report rework: first-pass rate, rounds before landing, top blocking reasons (#651)',
    run: subargs => {
      const { main } = require('../lib/rework.js');
      process.exit(main(subargs));
    },
    usage: 'xp-gate rework [--top N] [--dir <path>] [--json]'
  },
  'crap': {
    description: 'Rank functions by CRAP score (complexity x weak coverage) — advisory, never blocks (#404)',
    run: subargs => {
      const { handleCrap } = require('../lib/crap-cli.js');
      handleCrap(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate crap [--top N] [--threshold N] [--json] [--paths <p...>] [--include-mirrors]'
  },
  'sprint-init': {
    description: 'Initialize sprint state (single entry point for sprint creation, resolves #366)',
    run: subargs => {
      const { handleSprintInit } = require('../lib/sprint-init.js');
      handleSprintInit(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate sprint-init "<task_description>" [--issues "<#123>"] [--force] [--dry-run] [--dir <path>]'
  },
  'next-sprint': {
    description: 'Analyze remaining open issues and plan next iteration',
    run: subargs => {
      const { handleNextSprint } = require('../lib/next-sprint.js');
      handleNextSprint(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate next-sprint [--json] [--plan] [--dir <path>]'
  },
  'update-hooks': {
    description: 'Sync latest hooks from xp-gate package to project',
    run: subargs => {
      const scopeArg = subargs.find(a => a.startsWith('--scope='));
      const scopeVal = scopeArg ? scopeArg.split('=')[1] : 'all';
      const options = {
        global: subargs.includes('--global'),
        force: subargs.includes('--force'),
        dryRun: subargs.includes('--dry-run'),
        noBackup: subargs.includes('--no-backup'),
        scope: scopeVal,
      };
      try {
        process.exit(updateHooks(options));
      } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    },
    usage: 'xp-gate update-hooks [--global] [--force] [--dry-run] [--no-backup] [--scope hooks|adapters|all]'
  },
  'install': {
    description: 'One-step install (init + baseline + bootstrap + doctor --fix)',
    run: subargs => {
      const { install } = require('../lib/install-cmd');
      install(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate install [--global]'
  },
  'gate-list': {
    description: 'List all quality gates and their availability',
    run: subargs => check(['--list']).then(code => process.exit(code)),
    usage: 'xp-gate gate-list'
  },
  'gate-all': {
    description: 'Run all invokable quality gates',
    run: subargs => check(['--all', ...subargs]).then(code => process.exit(code)),
    usage: 'xp-gate gate-all [<path>]'
  },
  'phase-transition': {
    description: 'Transition sprint phase + auto-render dashboard (resolves #338)',
    run: subargs => {
      const { handlePhaseTransition } = require('../lib/phase-transition.js');
      handlePhaseTransition(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate phase-transition <phase> <status> [--render] [--outputs <json>]'
  },
  'sprint-audit': {
    description: 'Final sprint completeness audit (Phase 6 CLOSE)',
    run: subargs => {
      const { handleSprintAudit } = require('../lib/sprint-audit.js');
      handleSprintAudit(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate sprint-audit [--dir <path>] [--json]'
  },
  'language-capability': {
    description: 'Report which gate surfaces actually wire each language, derived from the code (REQ-LANG-CAPABILITY)',
    run: subargs => {
      const { handleLanguageCapability } = require('../lib/language-capability.js');
      // Exit 1 when any surface is NOT WIRED: this command exists to gate
      // language onboarding, and a report that cannot fail is a report nobody
      // reads. A declared "not implemented" surface does not fail it -- a
      // declared gap is a decision, a missing wire is a bug.
      process.exit(handleLanguageCapability(subargs));
    },
    usage: 'xp-gate language-capability [<language>...] [--json]'
  },
  'detect-languages': {
    description: 'Detect project languages and generate .xp-gate-config.json',
    run: subargs => {
      const { handleDetectLanguages } = require('../lib/language-tools.js');
      handleDetectLanguages(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate detect-languages [--json] [--write]'
  },
  'check-tools': {
    description: 'Check quality gate tool availability per language',
    run: subargs => {
      const { handleCheckTools } = require('../lib/language-tools.js');
      handleCheckTools(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate check-tools [--languages <langs>] [--json]'
  },
  'install-tools': {
    description: 'Install missing quality gate tools for detected languages',
    run: subargs => {
      const { handleInstallTools } = require('../lib/language-tools.js');
      handleInstallTools(subargs).then(code => process.exit(code));
    },
    usage: 'xp-gate install-tools [--languages <langs>] [--dry-run] [--yes]'
  }
};

// Numbered gate subcommands are DERIVED from gateRunner.GATE_REGISTRY, which
// builds its metadata from githooks/gate-registry.sh. This loop used to be
// `for (let i = 0; i <= 11; i++)`, a hardcoded ceiling that silently excluded
// gate-12 (file hygiene) and gate-13 (compiler strictness) — both had scripts
// and hook coverage but no way to run them from the CLI (#783). Adding a row to
// the registry now yields a subcommand; nothing here needs editing.
for (const { id: gateId } of gateRunner.getAllGates().filter((gate) => /^\d+$/.test(gate.id))) {
  const gateInfo = gateRunner.GATE_REGISTRY[gateId];
  COMMANDS[`gate-${gateId}`] = {
    description: `Run Gate ${gateId}: ${gateInfo?.name || 'Unknown'}`,
    // #618: a gate that ran nothing yields GATE_NOT_RUN. process.exit() would
    // coerce that string to 0 (a pass), so map it to 2 -- "did not run" must not
    // exit the same way as "ran clean".
    run: subargs => gateRunner.runGate(gateId, subargs[0])
      .then(code => process.exit(code === gateRunner.GATE_NOT_RUN ? 2 : code)),
    usage: `xp-gate gate-${gateId} [<path>]`
  };
}

// Named utility gates (analytics/report tools)
function parseTestLayersBlockArgs(args) {
  const allowed = new Set(['--gate', '--block', '--cwd', '--base', '--artifacts', '--e2e']);
  const seen = new Set();
  let cwd;
  let base;
  let artifacts;
  let e2e = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!allowed.has(arg)) return { error: `unknown or positional argument: ${arg}` };
    if (seen.has(arg)) return { error: `duplicate ${arg}` };
    seen.add(arg);
    if (arg === '--e2e') e2e = true;
    if (arg === '--cwd' || arg === '--base' || arg === '--artifacts') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} requires a value` };
      if (arg === '--cwd') cwd = value;
      if (arg === '--base') base = value;
      if (arg === '--artifacts') artifacts = value;
      i += 1;
    }
  }
  if (!seen.has('--gate')) return { error: '--block requires --gate' };
  if (e2e && !seen.has('--block')) return { error: '--e2e requires --block' };
  return { cwd, base, artifacts, e2e };
}

function runTestLayersBlockCommand(args) {
  const parsed = parseTestLayersBlockArgs(args);
  if (parsed.error) {
    console.error(`test-layers --gate --block: ${parsed.error}`);
    process.exit(2);
    return;
  }
  const code = gateRunner.runTestLayersBlockGate(parsed.cwd, {
    base: parsed.base,
    artifactsDir: parsed.artifacts,
    e2e: parsed.e2e,
  });
  process.exit(code === gateRunner.GATE_NOT_RUN ? 2 : code);
}

function parseTestLayersReportArgs(args) {
  let target;
  let cwd;
  let gate = false;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--gate') { gate = true; continue; }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--cwd') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--cwd requires a value' };
      cwd = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) return { error: `unknown option: ${arg}` };
    if (target !== undefined) return { error: `unexpected argument: ${arg}` };
    target = arg;
  }
  if (!gate && !json) return { error: 'report mode requires --gate or --json' };
  return { target: cwd || target || process.cwd(), gate, json };
}

function runTestLayersReportCommand(args) {
  const parsed = parseTestLayersReportArgs(args);
  if (parsed.error) {
    console.error(`test-layers: ${parsed.error}`);
    process.exit(2);
    return;
  }
  const code = gateRunner.runTestLayersReportGate(parsed.target, { gate: parsed.gate, json: parsed.json });
  process.exit(code === gateRunner.GATE_NOT_RUN ? 2 : code);
}

for (const gateId of ['python-health', 'test-layers', 'pbt', 'archstd']) {
  const gateInfo = gateRunner.GATE_REGISTRY[gateId];
  if (gateInfo) {
    const isTestLayers = gateId === 'test-layers';
    COMMANDS[gateId] = {
      description: gateInfo.description,
      // #618: same coercion guard as the numbered gates above.
      run: subargs => {
        if (isTestLayers && subargs.includes('--block')) {
          runTestLayersBlockCommand(subargs);
          return;
        }
        if (isTestLayers && (subargs.includes('--gate') || subargs.includes('--json'))) {
          runTestLayersReportCommand(subargs);
          return;
        }
        return gateRunner.runGate(gateId, subargs[0])
          .then(code => process.exit(code === gateRunner.GATE_NOT_RUN ? 2 : code));
      },
      usage: isTestLayers
        ? 'xp-gate test-layers [<path>] | xp-gate test-layers --gate [--json] [--cwd <dir>] | xp-gate test-layers --gate --block [--cwd <dir>] [--base <ref> --artifacts <abs-dir>] [--e2e]'
        : `xp-gate ${gateId} [<path>]`
    };
  }
}

function printHelp() {
  console.log('xp-gate - AI development workflow tool');
  console.log('');
  console.log('Usage: xp-gate <command> [options]');
  console.log('');
  console.log('Commands:');
  for (const [name, cmd] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(16)} ${cmd.description}`);
  }
  console.log('');
  console.log('Options:');
  console.log('  --version    Show version');
  console.log('  --help       Show this help');
}

function main() {
  const args = process.argv.slice(2);

  // XP_GATE_POLICY_MODE is an INTERNAL orchestration signal, not an operator
  // opt-out. A user-exported `off` must not silently disable gated checks;
  // `check --all` sets `off` inside checkAllGates and restores this value.
  process.env.XP_GATE_POLICY_MODE = 'on';

  if (args.includes('--version')) {
    const pkg = require('../package.json');
    console.log(`xp-gate v${pkg.version}`);
    // `--version` is the highest-frequency call site: it is where a user who
    // already trusts the tool is most likely to be looking (#871). Wrapped
    // because printing a version must never fail.
    try {
      require('../lib/star-notice.js').maybeShowStarNotice();
    } catch { /* best-effort */ }
    return;
  }

  if (args.includes('--help') || args.length === 0) {
    printHelp();
    return;
  }

  const command = args[0];
  const subargs = args.slice(1);
  const cmd = COMMANDS[command];

  if (!cmd) {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
    return;
  }

  cmd.run(subargs);
}

function handleAuditTail(args, auditPath) {
  const tailIdx = args.indexOf('--tail');
  const count = parseInt(args[tailIdx + 1] || '20', 10);
  try {
    // gate-audit.ts is TypeScript; `require()` cannot load it (the message is
    // "require is not defined in ES module scope", Node having parsed the .ts as
    // ESM). This path kept its require() after evalGateAuditModule() was added for
    // --check, so --tail and --stats stayed broken while the comment above that
    // helper described all four entry points as fixed.
    const entries = evalGateAuditModule(`m.readTailEntries(${Math.trunc(count)})`);
    if (entries.length === 0) {
      console.log('No audit entries found.');
      return;
    }
    printAuditTable(entries);
  } catch (err) {
    console.error('Error reading audit entries:', err.message);
    process.exit(1);
  }
}

function handleAuditStats(auditPath) {
  try {
    const stats = evalGateAuditModule('m.computeStats()');
    if (stats.length === 0) {
      console.log('No audit data found.');
      return;
    }
    printStatsTable(stats);
    printAnomalies(evalGateAuditModule('m.computeAnomalies()'));
    printSkipReasons(evalGateAuditModule('m.computeSkipReasons()'));
    printSkipOnlyGates(stats);
    printSkipPassedViolations(evalGateAuditModule('m.replaySkipPassedViolations()'));
  } catch (err) {
    console.error('Error computing stats:', err.message);
    process.exit(1);
  }
}

/**
 * Print rows that recorded "SKIP" and "passed" together (#866).
 *
 * The three tables above answer "how often did each gate run" and "why did it
 * skip". Neither can show that a row CONTRADICTS ITSELF, because `passed` counts a
 * skip as a pass by design -- the retry streak reads it. So the contradiction had
 * no place to surface, and 4529 of them sat in this repository's journal.
 *
 * Reported as a count per gate, not per row: the useful question is which gates
 * produce them, and a 4529-line listing buries that.
 */
function printSkipPassedViolations(result) {
  const found = result && Array.isArray(result.violations) ? result.violations.length : 0;
  console.log('\nSelf-contradictory rows (gate_status=SKIP with passed=true):');
  if (found === 0) {
    console.log('  none — every SKIP row that recorded a verdict recorded it as not-passed.');
    return;
  }
  console.log(`  ${found} of ${result.total} row(s). These say "nothing was checked" and`);
  console.log('  "this passed" at once; `passed` counts both, so no pass rate shows it.');
  for (const g of result.byGate) {
    console.log(`  ${String(g.count).padStart(6)}  ${g.gate_id}`);
  }
}

/**
 * Print WHY gates skipped, grouped by reason.
 *
 * The per-gate table above shows an execution rate; it cannot show whether a
 * gate that never ran was healthy ("nothing to check"), misconfigured
 * ("checker_missing") or broken. Those call for different actions and used to
 * look identical. Reasons come from the `detail` field the gates already write.
 */
function printSkipReasons(buckets) {
  console.log('');
  if (!buckets || buckets.length === 0) {
    console.log('Skip reasons       : none recorded (no SKIP rows)');
    return;
  }
  const total = buckets.reduce((n, b) => n + b.count, 0);
  console.log(`Skip reasons (${total} SKIP row(s)):`);
  for (const b of buckets) {
    const gates = b.gates.map((g) => `${g.gate_id}×${g.count}`).join(', ');
    console.log(`  ${String(b.count).padStart(4)}  ${b.reason}`);
    if (gates) console.log(`        ${gates}`);
  }
  const unexplained = buckets.filter((b) => b.unexplained);
  if (unexplained.length > 0) {
    const rows = unexplained.reduce((n, b) => n + b.count, 0);
    console.log(`  ⚠️  ${rows} SKIP row(s) recorded no reason — an unexplained SKIP is a gate defect, not a pass.`);
  }
}

/**
 * Print gates whose rows are ALL unverified (SKIP/NOT_CHECKED) over the journal
 * (design §4.5 layer 4). A gate with many rows and zero verified rows is either
 * not applicable here or silently disabled; both deserve a look.
 */
function printSkipOnlyGates(stats) {
  console.log('');
  console.log('Gates that only ever skipped (no verified row):');
  // AC-AUDIT-SKIP-04: every gate with rows and zero verified verdicts is listed.
  // A minimum-row threshold hid short-lived gates whose every row was a SKIP.
  const rows = (stats || []).filter((s) => s.total > 0 && s.verified === 0);
  if (rows.length === 0) {
    console.log('  none — every gate with rows has at least one verified verdict.');
    return;
  }
  for (const r of rows) {
    console.log(`  ${String(r.total).padStart(6)}  ${r.gate_id}`);
  }
}

/**
 * Print the audit-health summary. `total` is the ledger-integrity number CI
 * gates on (xp-gate audit --check); the components explain where it comes from.
 */
function printAnomalies(a, since) {
  console.log('');
  console.log('Audit health (anomalies):');
  if (since) console.log(`  scope                : entries since ${since}`);
  console.log(`  entries scanned      : ${a.scanned}`);
  console.log(`  implausible duration : ${a.implausible_duration}  (epoch/negative — the REQ-B bug)`);
  console.log(`  missing commit       : ${a.missing_commit}  (blank/unknown attribution — the off-by-one bug)`);
  console.log(`  duration_anomaly flag: ${a.flagged}`);
  console.log(`  null + reason        : ${a.null_with_reason}  (honest unmeasurable, NOT counted as anomaly)`);
  console.log(`  ── total anomalies   : ${a.total}`);
}

/**
 * CI gate: exit 1 when the audit ledger carries anomalies (implausible
 * durations or unattributed commits). This turns both telemetry bugs into a
 * build failure instead of something a human has to notice in a chart.
 *
 * `--ledger <path>` grades that file instead of `<cwd>/.xp-gate/audit.jsonl`.
 * CI needs it: the BATS suites run before this check and execute the real hook
 * from the repo root, so the live ledger contains fixture rows that were never
 * given a commit hash. Grading them as "unattributed commits" reports a
 * test-isolation problem as a telemetry bug -- and the CI step's job is the
 * committed ledger, not the scratch one the tests left behind.
 */
function handleAuditCheck(args = []) {
  try {
    const ledgerIdx = args.indexOf('--ledger');
    let repoRoot = process.cwd();
    if (ledgerIdx !== -1 && args[ledgerIdx + 1]) {
      // computeAnomalies() reads <repoRoot>/.xp-gate/audit.jsonl, so point it at
      // a directory whose .xp-gate/audit.jsonl is the file we were asked about.
      // A temp dir keeps the caller's tree untouched.
      const ledgerPath = path.resolve(args[ledgerIdx + 1]);
      if (!require('node:fs').existsSync(ledgerPath)) {
        console.error(`Error: --ledger file not found: ${ledgerPath}`);
        process.exit(1);
      }
      repoRoot = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'xpg-ledger-'));
      require('node:fs').mkdirSync(path.join(repoRoot, '.xp-gate'), { recursive: true });
      require('node:fs').copyFileSync(ledgerPath, path.join(repoRoot, '.xp-gate', 'audit.jsonl'));
    }
    // Scope to entries after the fix: historical anomalies are grandfathered
    // (they cannot be re-measured). A future epoch/blank row fails the build.
    const since = evalGateAuditModule('m.AUDIT_ANOMALY_SINCE');
    const a = evalGateAuditModule(`m.computeAnomalies(${JSON.stringify(repoRoot)}, ${JSON.stringify(since)})`);
    printAnomalies(a, since);
    if (a.total > 0) {
      console.error(`FAIL: ${a.total} audit anomal${a.total === 1 ? 'y' : 'ies'} found since ${since} (must be 0).`);
      process.exit(1);
    }
    console.log('OK: no new audit anomalies.');
  } catch (err) {
    console.error('Error checking audit health:', err.message);
    process.exit(1);
  }
}

function handleAuditRecord(args, auditPath) {
  try {
    const rest = args.slice(1);
    const opts = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].startsWith('--') && i + 1 < rest.length) {
        opts[rest[i].slice(2)] = rest[i + 1];
        i++;
      }
    }
    const entry = {
      timestamp: new Date().toISOString(),
      gate_id: opts['gate-id'] || 'unknown',
      gate_name: opts['gate-name'] || 'unknown',
      passed: opts['passed'] === 'true',
      issues_found: parseInt(opts['issues-found'] || '0', 10),
      duration_ms: parseInt(opts['duration-ms'] || '0', 10),
      trigger: opts['trigger'] || 'manual',
      repo_path: process.cwd(),
      commit_hash: opts['commit-hash'] || 'HEAD',
    };
    // Same reason as --tail/--stats: require() cannot load the .ts module. The
    // entry travels as JSON so nothing is interpolated into the evaluated code.
    evalGateAuditModule(`m.appendAuditEntry(${JSON.stringify(entry)})`);
  } catch (err) {
    console.error('Error recording audit entry:', err.message);
    process.exit(1);
  }
}

/**
 * Evaluate `lib/gate-audit.ts` under tsx and return whatever the little script
 * writes to stdout, JSON-decoded.
 *
 * `gate-audit.ts` is TypeScript, and Node cannot `require()` a `.ts` file -- so
 * every `xp-gate audit` subcommand used to die on
 *
 *     Error checking audit health: require is not defined in ES module scope
 *
 * (that message is Node trying to interpret the .ts file as ESM). `--tail`,
 * `--stats`, `--check` and `record` were ALL unusable, and it stayed invisible
 * because nothing automated called them: CI's Gate 5c runs
 * `xp-gate audit --check || npx tsx ... audit --check`, so the npx fallback is
 * what actually ran and the broken path was never exercised.
 *
 * Per this package's own convention (AGENTS.md: these `.ts` lib files are
 * "loaded via npx tsx on demand", never compiled at install time), evaluate the
 * module in a child process under tsx. The caller supplies the expression, and
 * all values travel as JSON so nothing is ever interpolated into code.
 *
 * @param {string} expr an expression evaluated with `m` bound to the module
 * @returns {*} the JSON-decoded result
 */
function evalGateAuditModule(expr) {
  const { execFileSync } = require('node:child_process');
  const modulePath = path.join(__dirname, '..', 'lib', 'gate-audit.ts');
  // Resolve tsx by searching upward instead of counting `..` segments (#817).
  //
  // Three `..` from `bin/` already reaches `<global>/node_modules`, so the old
  // `path.join(__dirname, '..', '..', '..', 'node_modules', 'tsx', ...)` produced
  // `<global>/node_modules/node_modules/tsx/dist/cli.mjs` -- a path that can never
  // exist. `audit --check` then died with MODULE_NOT_FOUND on every global install,
  // and it happens to be the command doctor recommends when audit evidence is
  // missing, so the documented recovery path was the broken one.
  const tsxCli = require('../lib/tsx-resolve').findTsxCliFrom(__dirname);
  if (!tsxCli) {
    // An install hint beats a MODULE_NOT_FOUND stack: the file is fine, the
    // dependency is absent, and those need different actions from the user.
    throw new Error(
      'xp-gate: cannot locate tsx, which this command needs to load its TypeScript module. '
      + 'Install it with `npm i -g tsx`, or reinstall xp-gate (`npm i -g @boyingliu01/xp-gate`).',
    );
  }
  const script = [
    `import * as m from ${JSON.stringify(modulePath)};`,
    `process.stdout.write(JSON.stringify(${expr}));`,
  ].join('\n');
  const raw = execFileSync(process.execPath, [tsxCli, '--eval', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: AUDIT_SUBPROCESS_TIMEOUT_MS,
  });
  return JSON.parse(raw);
}

function handleAudit(args) {
  const auditPath = path.join(__dirname, '..', 'lib', 'gate-audit.ts');

  if (args.includes('--tail')) {
    handleAuditTail(args, auditPath);
    return;
  }

  if (args.includes('--stats')) {
    handleAuditStats(auditPath);
    return;
  }

  if (args.includes('--check')) {
    handleAuditCheck(args);
    return;
  }

  if (args[0] === 'record') {
    handleAuditRecord(args, auditPath);
    return;
  }

  // #668: pre-existing assertion debt, so it can be cleared in batches instead of
  // being discovered one unrelated commit at a time.
  if (args[0] === 'assertions') {
    handleAuditAssertions(args);
    return;
  }

  console.error('Error: Unknown audit subcommand or missing flag');
  console.error('Usage:');
  console.error('  xp-gate audit record --gate-id X --gate-name Y --passed true/false --issues-found N --duration-ms N --trigger commit');
  console.error('  xp-gate audit --tail [N]     (default: 20)');
  console.error('  xp-gate audit --stats        (per-gate stats + anomaly summary)');
  console.error('  xp-gate audit --check        (exit 1 if the ledger has anomalies)');
  console.error('  xp-gate audit assertions     (list pre-existing assertion debt across the repo; --json)');
  process.exit(1);
}

/**
 * `xp-gate audit assertions` (#668) — list pre-existing vacuous assertions.
 *
 * Gate 5d only inspects files in the diff, so standing debt surfaces during
 * unrelated commits and reads as if that change introduced it. This makes the debt
 * a work queue instead of a series of false accusations.
 *
 * Advisory: always exits 0. A debt list that fails builds becomes a number people
 * learn to ignore.
 */
function handleAuditAssertions(args) {
  const { scanForAssertionDebt, summarizeDebt } = require(path.join(__dirname, '..', 'lib', 'assertion-debt.js'));
  const results = scanForAssertionDebt({ cwd: process.cwd() });
  const summary = summarizeDebt(results);
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ summary, files: results }, null, 2)}\n`);
    return;
  }
  if (summary.total === 0) {
    console.log('✅ No pre-existing assertion debt found.');
    return;
  }
  console.log(`Found ${summary.total} pre-existing assertion issue(s) in ${summary.files} file(s):`);
  console.log(`  tautological   ${summary.byKind.tautological}`);
  console.log(`  swallowed-error ${summary.byKind['swallowed-error']}`);
  console.log('');
  for (const entry of results) {
    console.log(`${entry.file}  (${entry.findings.length})`);
    for (const finding of entry.findings) {
      console.log(`  ${finding.line}: [${finding.kind}] ${finding.text}`);
    }
  }
  console.log('');
  console.log('These predate the current diff and would be reported as "introduced by this change"');
  console.log('if the file is touched. See skills/test-driven-development/testing-anti-patterns.md');
}

function printAuditTable(entries) {
  console.log('');
  console.log('Recent Audit Entries:');
  console.log('┌─────────────────────┬──────────┬─────────────────────┬────────┬────────┬───────────┬──────────┐');
  console.log('│ Timestamp           │ Gate     │ Name                │ Passed │ Issues │ Duration  │ Trigger  │');
  console.log('├─────────────────────┼──────────┼─────────────────────┼────────┼────────┼───────────┼──────────┤');
  for (const e of entries) {
    const ts = e.timestamp ? e.timestamp.slice(0, AUDIT_TIMESTAMP_WIDTH) : 'N/A';
    const gid = (e.gate_id || '').padEnd(AUDIT_GATE_ID_WIDTH);
    const gname = (e.gate_name || '').slice(0, AUDIT_GATE_NAME_WIDTH).padEnd(AUDIT_GATE_NAME_WIDTH);
    const pass = (e.passed ? 'Y' : 'N').padEnd(AUDIT_PASS_WIDTH);
    const issues = String(e.issues_found ?? 0).padEnd(AUDIT_ISSUES_WIDTH);
    const dur = String(e.duration_ms ?? 0).padEnd(AUDIT_DURATION_WIDTH);
    const trig = (e.trigger || 'manual').padEnd(AUDIT_TRIGGER_WIDTH);
    console.log(`│ ${ts} │ ${gid} │ ${gname} │ ${pass} │ ${issues} │ ${dur} │ ${trig} │`);
  }
  console.log('└─────────────────────┴──────────┴─────────────────────┴────────┴────────┴───────────┴──────────┘');
  console.log(`Total: ${entries.length} entries`);
}

function printStatsTable(stats) {
  console.log('');
  console.log('Gate Statistics:');
  console.log('┌──────────────────┬────────┬────────┬────────────┐');
  console.log('│ Gate             │ Pass%  │ Avg ms │ Issues Avg │');
  console.log('├──────────────────┼────────┼────────┼────────────┤');
  for (const s of stats) {
    const gid = (s.gate_id || '').slice(0, AUDIT_STATS_GATE_ID_WIDTH).padEnd(AUDIT_STATS_GATE_ID_WIDTH);
    const pp = (s.pass_pct || 'N/A').padEnd(AUDIT_STATS_PASS_WIDTH);
    const avg = String(s.avg_ms ?? 0).padEnd(AUDIT_STATS_AVG_WIDTH);
    const iss = String(s.avg_issues ?? 0).padEnd(10);
    console.log(`│ ${gid} │ ${pp} │ ${avg} │ ${iss} │`);
  }
  console.log('└──────────────────┴────────┴────────┴────────────┘');
}

function parseOptions(args, command) {
  const { options, unknown } = parseSkillFlags(args, command);
  if (unknown.length > 0) {
    console.error(`Unknown argument(s) for ${command}: ${unknown.join(', ')}`);
    console.error(`Supported flags: ${(SKILL_FLAGS_BY_COMMAND[command] || []).join(', ') || '(none)'}`);
    process.exit(1);
  }
  return options;
}

main();
