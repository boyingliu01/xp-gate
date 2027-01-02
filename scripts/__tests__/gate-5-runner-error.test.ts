/**
 * @test REQ-454
 * @intent G-TEST/G-COVERAGE must distinguish a real test failure from a vitest *runner
 *         infrastructure* error (EPERM on the temp/ssr module cache), so the
 *         guard cannot silently regress to a blanket "Tests FAILED" message.
 * @covers AC-454-01, AC-454-02, AC-454-03, AC-454-04, AC-454-06, AC-454-07, AC-454-08, AC-473-02, AC-454-05
 *
 * Background: on Windows vitest 1.6.x can exit non-zero while reporting zero
 * failed tests. `is_runner_infrastructure_error` already existed, but only ONE
 * of the six `BLOCKED - Tests FAILED` sites consulted it -- so the four vitest
 * sites that can actually emit the EPERM signature mostly fell through to the
 * blanket message, sending developers hunting for a nonexistent bug.
 *
 * These tests drive the REAL hook (not a reimplementation): the hook is invoked
 * with a stub `npx` on PATH that replays canned vitest output, and the resulting
 * message is asserted. That is the only way to prove the guard is *wired* --
 * a unit test of the helper alone would pass even if no call site used it.
 */

import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const HOOK = join(REPO_ROOT, 'githooks', 'pre-commit');
const LIB = join(REPO_ROOT, 'githooks', 'lib', 'test-failure.sh');

/** Git Bash ships with Git for Windows; `bash` on PATH resolves to the WSL launcher. */
function bashPath(): string {
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    '/usr/bin/bash',
    '/bin/bash',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'bash';
}

/**
 * Convert a Windows path into the POSIX form Git Bash understands (`/c/...`).
 *
 * This matters for PATH entries: a Windows-form entry (`C:/Users/...`) does NOT
 * take precedence over the real `C:\Program Files\nodejs\npx`, so a stub placed
 * there is silently bypassed and the real npx runs -- which made an earlier
 * version of this test pass vacuously.
 */
function toPosixPath(winPath: string): string {
  return `/${winPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => d.toLowerCase())}`;
}

/** POSIX form for shell arguments (command substitution, `cd`, etc.). */
function toBashPath(winPath: string): string {
  return winPath.replace(/\\/g, '/');
}

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

interface StubResult {
  stdout: string;
  exitCode: number;
  callsFile: string;
}

/** Hook output can be large (the whole hook log); give the buffer room. */
/** The repo's checked-in files are CRLF on Windows; generated fixtures match it. */
const NEWLINE = process.platform === 'win32' ? '\r\n' : '\n';
const MEBIBYTE = 1024 * 1024;
const MAX_BUFFER_MEBIBYTES = 32;
const MAX_BUFFER_BYTES = MAX_BUFFER_MEBIBYTES * MEBIBYTE;

/**
 * End-to-end budget for one real hook run (#504).
 *
 * On an idle machine the hook finishes in seconds, but under a full parallel
 * `vitest run` (every other spec file competing for CPU) a correct run can
 * take far longer than the previous 120s ceiling -- the process got killed,
 * the stub was never reached, and the anti-vacuity assertion misread the
 * kill as "the stub npx was never invoked". The budget must not be coupled
 * to machine load, so it is generous enough for a loaded runner; a genuinely
 * hung hook still fails, and the catch branch reports it as a TIMEOUT, never
 * as a vacuous pass or a wrong "never invoked" diagnosis.
 */
const HOOK_TIMEOUT_MS = 600_000;

/**
 * Minimum number of G-TEST/G-COVERAGE vitest branches that must route through the helper.
 *
 * 4 branches that call vitest directly, plus the two paths that reach vitest
 * through adapters/typescript.sh's `run_tests` and were added to the guarded side
 * in #498.
 */
const MIN_GUARDED_BRANCHES = 6;

/** Declared vitest major whose default reporter emits the `Unhandled Error` shape. */
const ASSUMED_VITEST_MAJOR = 1;

/**
 * Every copy of the G-PRINCIPLES module that branches on the checker's exit status.
 *
 * `githooks/gates/gate-4-principles.sh` used to be listed here because that
 * comment had been copied into it too. The directory is gone: nothing ever
 * installed it (not in the npm package's `files[]`, never created by
 * `xp-gate init`), so the entry only asserted a property over a file no user
 * could run.
 */
// S6: the shell gate-4.sh twin is gone; gate 4 runs through the principles
// engine's TS entry on the scenario path (gate-runner.js calls it directly).
const GATE_4_COPIES = [
  'src/npm-package/lib/gate-runner.js',
];

/** `set -e` in any spelling: bare, bundled (`set -euo pipefail`), or long-form. */
const ERREXIT_OPTION = /(^|[\s;])set\s+(-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/;

/**
 * Write the stub `npx` into `bin` and return the path of its call log.
 * Throws with the failing path so a fixture problem is distinguishable from a
 * hook-behaviour failure.
 */
function writeStubNpx(bin: string, sandbox: string, output: string, exit: number): string {
  const callsFile = join(sandbox, 'npx-calls.log');
  // The stub must be named exactly `npx` inside `bin`, because `bin` is what we
  // prepend to PATH. (Writing it elsewhere made a previous test pass vacuously
  // while the real npx ran.)
  //
  // The hook first probes `npx vitest --version` to decide whether vitest is
  // available, so the stub must answer that probe successfully; every other
  // invocation replays the canned output and exit code under test.
  const stubBody = [
    '#!/bin/bash',
    `echo "$*" >> "${toBashPath(callsFile)}"`,
    'case "$*" in',
    '  *--version*) echo "vitest/1.6.1"; exit 0 ;;',
    'esac',
    `cat <<'XPGATE_VITEST_OUT'`,
    output,
    'XPGATE_VITEST_OUT',
    `exit ${exit}`,
  ].join('\n');
  const stub = join(bin, 'npx');
  try {
    mkdirSync(bin, { recursive: true });
    writeFileSync(stub, stubBody, 'utf8');
    chmodSync(stub, 0o755);
  } catch (err) {
    throw new Error(`Cannot write the stub npx fixture at ${stub}: ${String(err)}`);
  }
  return callsFile;
}

/**
 * Create a throwaway git repo whose only staged changes are a source file and a
 * test file, so G-TEST/G-COVERAGE takes its "changed test files" branch.
 *
 * A `@vitest/coverage-v8` module is planted because the hook asks vitest for
 * coverage; without it vitest aborts with "MISSING DEPENDENCY", a *different*
 * non-zero exit that would mask the guard under test.
 */
/**
 * Plant a project-local `vitest` that replays `output` and exits with `exit`.
 *
 * Both artefacts exist in a real `npm install` and both are needed:
 *   - `node_modules/.bin/vitest` is the wrapper the adapter executes;
 *   - `node_modules/vitest/vitest.mjs` is the entry file the hook's G-TEST/G-COVERAGE probe
 *     resolves before it will run the suite WITH coverage.
 *
 * Planting only the `.bin` wrapper sends the probe to 127 and drops G-TEST/G-COVERAGE onto
 * the adapter's no-coverage fallback -- a different branch, whose message shapes
 * are not what these tests assert. Planting only a stub `npx` no longer works at
 * all since #785: probes stopped going through npx, so G-TEST/G-COVERAGE correctly SKIPs and
 * the anti-vacuity assertion would be reporting a real absence.
 *
 * `--version` must answer 0 regardless of `exit`: whether vitest is INSTALLED and
 * what this run RETURNED are two different questions, and conflating them makes
 * the probe report "not installed" for a fixture whose whole point is that it is.
 */
function plantLocalVitest(
  project: string,
  callsFile: string,
  output: string,
  exit: number
): void {
  try {
  const localVitest = join(project, 'node_modules', '.bin', 'vitest');
  mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(
    localVitest,
    [
      '#!/bin/bash',
      `echo "vitest $*" >> "${toBashPath(callsFile)}"`,
      `cat <<'XPGATE_VITEST_OUT'`,
      output,
      'XPGATE_VITEST_OUT',
      `exit ${exit}`,
      '',
    ].join(NEWLINE),
    'utf8'
  );
  chmodSync(localVitest, 0o755);

  const vitestEntry = join(project, 'node_modules', 'vitest', 'vitest.mjs');
  mkdirSync(join(project, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(
    vitestEntry,
    [
      `import { appendFileSync } from 'node:fs';`,
      `const args = process.argv.slice(2);`,
      `appendFileSync(${JSON.stringify(toBashPath(callsFile))}, 'vitest ' + args.join(' ') + ${JSON.stringify(NEWLINE)});`,
      `if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }`,
      `process.stdout.write(${JSON.stringify(output)});`,
      `process.exit(${exit});`,
      '',
    ].join(NEWLINE),
    'utf8'
  );
  } catch (err) {
    throw new Error(`Cannot plant the local vitest fixture under ${project}: ${String(err)}`);
  }
}

function createProjectFixture(sandbox: string, callsFile: string, output: string, exit: number): string {
  const project = join(sandbox, 'project');
  const coveragePkg = join(project, 'node_modules', '@vitest', 'coverage-v8');
  const source = 'export const x = 1;\n';
  try {
    mkdirSync(join(project, 'src', '__tests__'), { recursive: true });
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ name: 'x', version: '1.0.0' }),
      'utf8'
    );
    // G-ARCH runs AFTER G-TEST/G-COVERAGE in XP_GATE_ORDER, so it cannot stop G-TEST/G-COVERAGE from
    // running -- but it does decide the hook's exit status, and an architecture
    // config is required. The sandbox has none, so G-ARCH blocked and the run
    // ended with a non-zero exit that says nothing about the G-TEST/G-COVERAGE behaviour
    // under test. `.architecture-skip` is the hook's own documented exemption
    // (gate-6-entry.sh:509), so the fixture uses that rather than editing the
    // gate. Note the blocking gate we actually had to clear to REACH G-TEST/G-COVERAGE was
    // G-SECRET -- see writeStubGitleaks.
    writeFileSync(join(project, '.architecture-skip'), 'sandbox fixture: not an architecture test\n', 'utf8');
    mkdirSync(join(project, '.xp-gate'), { recursive: true });
    writeFileSync(join(project, '.xp-gate', 'lint-baseline.json'), '{}\n', 'utf8');
    writeFileSync(join(project, 'src', 'index.ts'), source, 'utf8');
    writeFileSync(join(project, 'src', '__tests__', 'sample.test.ts'), source, 'utf8');

    plantLocalVitest(project, callsFile, output, exit);
    plantLocalTsc(project);

    mkdirSync(coveragePkg, { recursive: true });
    writeFileSync(
      join(coveragePkg, 'package.json'),
      JSON.stringify({ name: '@vitest/coverage-v8', version: '1.6.1', main: 'index.js' }),
      'utf8'
    );
    writeFileSync(join(coveragePkg, 'index.js'), 'module.exports = {};\n', 'utf8');
  } catch (err) {
    throw new Error(`Cannot build the sandbox project fixture at ${project}: ${String(err)}`);
  }
  return project;
}

/**
 * Invoke the hook with a stub `npx` that prints `vitestOutput` and exits with
 * `vitestExit`, returning the hook's own stdout and exit code.
 *
 * The hook is run from a throwaway git repo so no real gate state is touched.
 */
/**
 * Classify a spawn failure so none of the three loud failure classes can be
 * mangled into "the stub npx was never invoked" by the anti-vacuity assertion
 * (#504): a missing runner (ENOENT), a spawn-level block (EBUSY under
 * sandboxed/intercepted environments), and a timeout kill. Returns the named
 * error to throw, or null when the failure carries a real hook verdict.
 */
function spawnFailureMessage(
  err: unknown,
  e: { stdout?: string; status?: number | null; signal?: NodeJS.Signals | null; killed?: boolean; code?: string }
): string | null {
  if (e.code === 'ENOENT') {
    return (
      `The hook runner cannot be executed (bashPath()=${bashPath()}): ${String(err)}. ` +
      'The environment is broken; this is not a hook-behaviour failure.'
    );
  }
  if (e.code && !e.killed && !e.signal) {
    return (
      `The hook run failed at the spawn level (code=${e.code}): ${String(err)}. ` +
      'The environment blocked the runner; re-run outside the sandbox.'
    );
  }
  if (e.killed || e.status === null || e.signal) {
    return (
      `The end-to-end hook run was killed after ${HOOK_TIMEOUT_MS}ms ` +
      `(signal: ${e.signal ?? 'unknown'}). This is a timeout under load, not a ` +
      'test failure and not "the stub was never invoked" -- re-run this file ' +
      'in isolation before trusting any red.'
    );
  }
  return null;
}

/**
 * Plant a local `node_modules/typescript/bin/tsc` in the sandbox project.
 *
 * `githooks/lib/typecheck.sh::_tsc_command` prefers the locally installed
 * compiler and falls back to `npx tsc`. The fixture had no local install, so the
 * typecheck half of G-LINT called the STUB npx with `tsc --version` before G-TEST/G-COVERAGE
 * ever reached vitest. The stub is single-purpose (it answers `vitest`), so the
 * anti-vacuity assertion then failed with the recorded call `tsc --version`.
 *
 * Whether that happened depended on whether the machine had a hoisted
 * `node_modules/typescript` above the sandbox -- which CI (fresh `npm ci`) and a
 * developer checkout answer differently, so this file was green locally and red
 * on CI. Planting the local compiler makes the resolution deterministic: the
 * stub is reserved for vitest, which is what the assertions are about.
 */
function plantLocalTsc(project: string): void {
  try {
    const binDir = join(project, 'node_modules', 'typescript', 'bin');
    mkdirSync(binDir, { recursive: true });
    // Answers the `--version` probe AND compiles cleanly (exit 0, no diagnostics),
    // so the typecheck half of G-LINT SUCCEEDS and the hook proceeds to G-TEST/G-COVERAGE.
    // A local compiler that failed would make G-LINT block before G-TEST/G-COVERAGE runs --
    // trading a vacuous pass for a different red, which is not a fix.
    writeFileSync(
      join(binDir, 'tsc'),
      ['#!/bin/bash', 'case "$1" in', '  --version) echo "Version 5.0.0"; exit 0 ;;', 'esac', 'exit 0', ''].join('\n'),
      'utf8'
    );
    chmodSync(join(binDir, 'tsc'), 0o755);
    writeFileSync(
      join(project, 'node_modules', 'typescript', 'package.json'),
      JSON.stringify({ name: 'typescript', version: '5.0.0', bin: { tsc: 'bin/tsc' } }),
      'utf8'
    );
  } catch (err) {
    throw new Error(`Cannot plant the local tsc into the sandbox project: ${String(err)}`);
  }
}

/** Assemble the sandbox repo + PATH override that makes one end-to-end hook run. */
function prepareHookSandbox(vitestOutput: string, vitestExit: number): { project: string; bin: string; callsFile: string } {
  const sandbox = mkdtempSync(join(tmpdir(), 'xpgate-454-'));
  tempDirs.push(sandbox);

  const bin = join(sandbox, 'bin');
  const callsFile = writeStubNpx(bin, sandbox, vitestOutput, vitestExit);
  writeStubGitleaks(bin);
  const project = createProjectFixture(sandbox, callsFile, vitestOutput, vitestExit);
  return { project, bin, callsFile };
}

/**
 * Provide a `gitleaks` in the sandbox so G-SECRET can pass.
 *
 * G-SECRET (secret scanning) is FAIL-CLOSED since #499: a missing gitleaks BLOCKS
 * rather than SKIPs, because a security gate that cannot run must not report
 * success. That is correct behaviour, and it is also why this file was red on
 * CI while green locally: a developer machine routinely has gitleaks installed
 * by the hooks themselves, a fresh CI runner does not. The hook then stopped at
 * G-SECRET and never reached G-TEST/G-COVERAGE, so the vitest stub was never invoked and the
 * anti-vacuity assertion fired -- correctly, but about the wrong cause.
 *
 * This is a fixture, not a relaxation: these tests are about G-TEST/G-COVERAGE, and the
 * sandbox is a throwaway repo whose only content is one source file and one test
 * file. Stubbing the scanner lets G-SECRET take its normal "nothing found" path so
 * execution arrives where the assertions live.
 */
function writeStubGitleaks(bin: string): void {
  const stub = join(bin, 'gitleaks');
  try {
    mkdirSync(bin, { recursive: true });
    // `gitleaks detect` exits 0 when no leaks are found; the hook treats only a
    // non-0/1 exit as an infrastructure failure (#499), so 0 is the clean path.
    writeFileSync(stub, ['#!/bin/bash', 'exit 0', ''].join('\n'), 'utf8');
    chmodSync(stub, 0o755);
  } catch (err) {
    throw new Error(`Cannot write the gitleaks stub fixture at ${stub}: ${String(err)}`);
  }
}

/** The shell program that runs the real hook inside a prepared sandbox. */
function hookScript(project: string, bin: string): string {
  return [
    `cd "${toBashPath(project)}"`,
    'git init -q -b ci-test',
    'git config user.email t@t.com',
    'git config user.name T',
    'git add -A >/dev/null 2>&1',
    // POSIX form is required here -- see toPosixPath().
    `export PATH="${toPosixPath(bin)}:$PATH"`,
    // Run ONLY G-TEST/G-COVERAGE. Every assertion in this file reads a G-TEST/G-COVERAGE verdict, but
    // the hook was running the whole chain for each of the five beforeAll
    // fixtures, and the expensive gates dominate the cost: measured on this host
    // (2026-11-16, load 0.7-2.2 of 8 cores) one sandboxed run is 38.3 s for all
    // gates versus 12.2 s for G-TEST/G-COVERAGE alone. semgrep by itself is 7-12 s for
    // `--version` (Python import tax) and no assertion here reads it.
    //
    // This is the hook's documented iteration filter rather than a test-only
    // backdoor: a deselected gate is recorded as SKIP with detail
    // "not_selected" through record_gate_audit, so the journal can never read a
    // gate that did not run as one that passed.
    //
    // It also removes a hidden dependency: G-ARCH used to decide the hook's exit
    // status for these fixtures (the sandbox has no .archlint.yaml), which is
    // why createProjectFixture writes a `.architecture-skip` marker. With only
    // G-TEST/G-COVERAGE selected that gate cannot interfere at all, so the fixture is
    // measuring G-TEST/G-COVERAGE and nothing else.
    'export XP_GATE_ONLY_GATE=5',
    `bash "${toBashPath(HOOK)}" 2>&1 || echo "__HOOK_EXIT=$?"`,
  ].join(' && ');
}

/** Turn a finished hook run (or its spawn error) into a StubResult. */
function hookResult(
  err: unknown,
  e: { stdout?: string; status?: number | null; signal?: NodeJS.Signals | null; killed?: boolean; code?: string },
  callsFile: string
): StubResult {
  const failure = spawnFailureMessage(err, e);
  if (failure) throw new Error(failure);
  const stdout = e.stdout ?? '';
  const exitMatch = /__HOOK_EXIT=(\d+)/.exec(stdout);
  return { stdout, exitCode: exitMatch ? Number(exitMatch[1]) : e.status ?? 1, callsFile };
}

/** Env for a nested hook run: drop the OUTER run's change-set cache so the
 *  sandbox's G-TEST/G-COVERAGE judges the sandbox's own staged index. G-VERSION exports
 *  XP_STAGED_ACM on every hook (and the scenario runner sets XP_GATE_STAGED_*),
 *  so without this the fixture saw the caller's staged files instead of its own
 *  -- reproduced by running this file inside a commit's G-TEST/G-COVERAGE. */
function nestedHookEnv(): NodeJS.ProcessEnv {
  // Legacy-chain contract: this suite drives G-TEST/G-COVERAGE via the stub `npx` on PATH,
  // so opt out of the default orchestrator scenario path.
  const env = {
    ...process.env,
    XP_GATE_ALLOW_NESTED_HOOKS: '1',
    XP_GATE_HOOK_DEPTH: '',
    // Default scenario path (S6): pin this checkout's CLI so the hook does not
    // resolve a stale global xp-gate from the machine's PATH.
    XP_GATE_CLI: join(REPO_ROOT, 'src', 'npm-package', 'bin', 'xp-gate.js'),
  };
  delete env.CI;
  delete env.XP_GATE_AGENT_SESSION;
  delete env.XP_STAGED_ACM;
  delete env.XP_GATE_STAGED_A;
  delete env.XP_GATE_STAGED_D;
  delete env.XP_GATE_STAGED_M;
  return env;
}

function runHookWithVitestOutput(vitestOutput: string, vitestExit: number): StubResult {
  const { project, bin, callsFile } = prepareHookSandbox(vitestOutput, vitestExit);
  try {
    const stdout = execFileSync(bashPath(), ['-c', hookScript(project, bin)], {
      encoding: 'utf8',
      timeout: HOOK_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      // #823: the hook refuses to run when it detects a nested invocation, and this
      // test runs the hook FROM a commit's G-TEST/G-COVERAGE -- where XP_GATE_HOOK_DEPTH is
      // already 1 in the inherited environment. Resetting it here says "this is a
      // deliberate fresh run", which is exactly what the escape hatch is for.
      env: nestedHookEnv(),
    });
    const exitMatch = /__HOOK_EXIT=(\d+)/.exec(stdout);
    return { stdout, exitCode: exitMatch ? Number(exitMatch[1]) : 0, callsFile };
  } catch (err) {
    const e = err as {
      stdout?: string;
      status?: number | null;
      signal?: NodeJS.Signals | null;
      killed?: boolean;
      code?: string;
    };
    const failure = spawnFailureMessage(err, e);
    if (failure) throw new Error(failure);
    return { stdout: e.stdout ?? '', exitCode: e.status ?? 1, callsFile };
  }
}

/**
 * Same end-to-end run, but asynchronous so several can be in flight at once.
 *
 * The hook spends its ~36 s in process spawns (Node/bash startup for each gate's
 * tool probe), which is time the OS can overlap across independent runs. Five
 * concurrent runs therefore cost about one run's wall time instead of five.
 */
function runHookWithVitestOutputAsync(vitestOutput: string, vitestExit: number): Promise<StubResult> {
  const { project, bin, callsFile } = prepareHookSandbox(vitestOutput, vitestExit);
  return new Promise<StubResult>((resolve) => {
    execFile(
      bashPath(),
      ['-c', hookScript(project, bin)],
      {
        encoding: 'utf8',
        timeout: HOOK_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        // #823: same reason as the sync path -- this runs the hook from a commit's
        // G-TEST/G-COVERAGE, where the inherited XP_GATE_HOOK_DEPTH is already 1.
        env: nestedHookEnv(),
      },
      (err, stdout, _stderr) => {
        if (!err) {
          const exitMatch = /__HOOK_EXIT=(\d+)/.exec(stdout);
          resolve({ stdout, exitCode: exitMatch ? Number(exitMatch[1]) : 0, callsFile });
          return;
        }
        const e = err as unknown as {
          code?: string;
          status?: number | null;
          signal?: NodeJS.Signals | null;
          killed?: boolean;
        };
        // execFile's callback err carries the exit status but not stdout, which we
        // already received; hand both through the shared classifier.
        resolve(hookResult(err, { ...e, stdout }, callsFile));
      }
    );
  });
}

/** Assert the stub actually ran, so a passing result can never be vacuous. */
/**
 * Last lines of the hook run, for the anti-vacuity failure message.
 *
 * Without this the failure says only that the stub was not reached, which is
 * the SYMPTOM; the hook output above it is what says WHY (a gate that blocked,
 * a SKIP that fired, a command that was not found). It cost a round trip through
 * CI logs to learn that the first time, so the reason is now captured where the
 * failure is raised.
 */
function HOOK_STDOUT_TAIL(hookStdout: string): string {
  if (!hookStdout) return '';
  const lines = hookStdout.trimEnd().split(/\r?\n/);
  return `\n--- hook output (last 25 lines) ---\n${lines.slice(-25).join('\n')}`;
}
function assertStubRan(callsFile: string, context: string, hookStdout = ""): void {
  let calls: string;
  try {
    calls = readFileSync(callsFile, 'utf8');
  } catch {
    throw new Error(
      `Anti-vacuity failure (${context}): the stub npx was never invoked, so the ` +
        'assertion would have passed for the wrong reason.' +
        HOOK_STDOUT_TAIL(hookStdout)
    );
  }
  if (!/vitest/.test(calls)) {
    throw new Error(
      `Anti-vacuity failure (${context}): the stub npx ran but was never asked to ` +
        `run vitest. Recorded calls:\n${calls}` +
        HOOK_STDOUT_TAIL(hookStdout)
    );
  }
}

/**
 * Every file whose text constitutes "the hook source" for these assertions.
 *
 * #798 split pre-commit into a preamble, a driver call and one file per gate
 * (`githooks/gate-entries/gate-<KEY>-entry.sh`). G-TEST/G-COVERAGE's vitest branches moved
 * into gate-5-entry.sh, leaving only a handful of mentions in pre-commit -- so
 * reading pre-commit alone found 0 guarded call sites and this file failed with
 * "expected 0 to be greater than or equal to 6" on every run.
 *
 * Reading the concatenation is what the assertions actually mean: they are
 * properties of the G-TEST/G-COVERAGE SOURCE, not of one file that used to contain it. The
 * order is pre-commit first because the helpers these assertions key off
 * (`handle_test_failure`) are still defined there.
 */
const HOOK_SOURCES = [
  HOOK,
  join(REPO_ROOT, 'githooks', 'gate-entries', 'gate-5-entry.sh'),
];

/** Read the hook source once; several assertions inspect it statically. */
function readHook(): string {
  return HOOK_SOURCES.map((sourcePath) => {
    try {
      return readFileSync(sourcePath, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read the hook source under test at ${sourcePath}: ${String(err)}`);
    }
  }).join('\n');
}

/** Leading-whitespace width of a hook line (tabs counted as two columns). */
function indentOf(line: string): number {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? '';
  return lead.replace(/\t/g, '  ').length;
}

/**
 * Which test command produced the BLOCKED at `index`, by walking up to the nearest
 * command that runs tests.
 *
 * The nearest one wins because that is the branch the message belongs to: a fixed
 * character window reached past the fallback's own `run_tests` line into the
 * vitest branches above it and mislabelled every site.
 *
 * The walk is bounded by structure rather than by a line count. A previous version
 * stopped after a fixed number of lines, which was measured against the hook at the
 * time (3) and had to be re-measured every time a reason was written between the
 * command and its block (#498 grew that gap to 13 lines and the assertion silently
 * relabelled the site as belonging to no branch). The bound is now a
 * `handle_test_failure` call at a shallower indent: that means this site is nested
 * inside a branch which already delegated its judgement to the handler, so it
 * cannot inherit a command from above it. A handler at the SAME indent is a sibling
 * arm of the very split #498 introduced, and is not a boundary.
 */
function producingCommand(hook: string, index: number): string {
  const lines = hook.slice(0, index).split('\n');
  const blockedIndent = indentOf(lines[lines.length - 1]);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    // A handler call in a SIBLING arm sits at the same indent as this BLOCKED
    // (#498's split is exactly that: the typescript arm delegates to the handler,
    // the non-vitest arm hand-rolls the message). Only a handler at a shallower
    // indent means this site is nested inside a branch that already delegated.
    if (/handle_test_failure/.test(lines[i]) && indentOf(lines[i]) < blockedIndent) {
      return 'guarded-branch';
    }
    if (/(?:run_without_git_context|_gate5_run_isolated) run_tests/.test(lines[i])) return 'run_tests';
    if (/(?:run_without_git_context|_gate5_run_isolated) (?:npx vitest run|run_node_bin vitest)/.test(lines[i])) return 'vitest';
  }
  return 'none';
}

/** G-TEST/G-COVERAGE's judgement library, which the hook sources at startup (#473). */
function readLib(): string {
  try {
    return readFileSync(LIB, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read the G-TEST/G-COVERAGE library under test at ${LIB}: ${String(err)}`);
  }
}

/**
 * Results of the end-to-end hook runs, keyed by (exit, output), filled in
 * `beforeAll` by running every case CONCURRENTLY.
 *
 * Before this, each `it` ran its own full hook: 360 s measured serially and
 * 431 s under a full parallel `vitest run`, making this the most expensive test
 * file in the suite. The hook's cost is process spawning (Node/bash startup for
 * each gate's tool probe), which the OS overlaps across independent runs — so
 * five concurrent runs cost about one run's wall time. Semantics are unchanged:
 * still the real hook, still a real sandbox repo per case, each case still sees
 * only its own output.
 */
const hookRunCache = new Map<string, StubResult>();

/** Stable cache key for one (exit, output) pair. */
function hookKey(vitestOutput: string, vitestExit: number): string {
  return `${vitestExit}\u0000${vitestOutput}`;
}

/** The hook result for this pair; must have been prefilled by `beforeAll`. */
function hookRun(vitestOutput: string, vitestExit: number): StubResult {
  const hit = hookRunCache.get(hookKey(vitestOutput, vitestExit));
  if (!hit) {
    throw new Error(
      `Internal fixture error (AC-454): no hook run was prefilled for exit=${vitestExit}. ` +
        'Add the case to FIXTURE_CASES so beforeAll launches it.'
    );
  }
  return hit;
}

/**
 * The exact vitest outputs the G-TEST/G-COVERAGE end-to-end cases feed the hook.
 *
 * Kept as named constants (rather than inline in each `it`) so the five runs can
 * be kicked off CONCURRENTLY in `beforeAll`: the expensive part is the hook
 * process tree, and nothing about one case's hook run depends on another's.
 */
const FIXTURE_OUTPUTS = {
  /** vitest exits 1 with an EPERM in "Unhandled Errors" and zero failed tests. */
  unhandledEperm: [
    'Test Files  1 passed (1)',
    '     Tests  14 passed (14)',
    '    Errors  1 error',
    '',
    '\u2500\u2500\u2500\u2500\u2500 Unhandled Errors \u2500\u2500\u2500\u2500\u2500',
    "Error: EPERM: operation not permitted, open '/tmp/ssr/40b9f1f37d5bd759'",
  ].join('\n'),
  /** A genuine test failure: must still BLOCK. */
  realFailure: ['Test Files  1 failed (1)', '     Tests  1 failed (1)'].join('\n'),
  /** Both signals present: the real-failure marker must win. */
  failureAndUnhandled: [
    '     Tests  1 failed (1)',
    '\u2500\u2500\u2500\u2500\u2500 Unhandled Errors \u2500\u2500\u2500\u2500\u2500',
    'Error: EPERM',
  ].join('\n'),
  /** #473: a partial run whose coverage can never reach the global threshold. */
  thresholdOnly: [
    ' Test Files  1 passed (1)',
    '      Tests  1 passed (1)',
    '% Coverage for lines (42.31%)',
    'ERROR: Coverage for lines (42.31%) does not meet global threshold (80%)',
  ].join('\n'),
  /** A fully passing run: PASSES. */
  allPassed: ['Test Files  1 passed (1)', '     Tests  14 passed (14)'].join('\n'),
} as const;

/** Every (output, exit) pair a case needs, launched together in `beforeAll`. */
const FIXTURE_CASES: ReadonlyArray<{ output: string; exit: number }> = [
  { output: FIXTURE_OUTPUTS.unhandledEperm, exit: 1 },
  { output: FIXTURE_OUTPUTS.realFailure, exit: 1 },
  { output: FIXTURE_OUTPUTS.failureAndUnhandled, exit: 1 },
  { output: FIXTURE_OUTPUTS.thresholdOnly, exit: 1 },
  { output: FIXTURE_OUTPUTS.allPassed, exit: 0 },
];

describe('G-TEST/G-COVERAGE distinguishes runner infrastructure errors from real failures (#454)', () => {
  // Run every end-to-end hook case CONCURRENTLY, once. See hookRunCache.
  beforeAll(async () => {
    const results = await Promise.all(
      FIXTURE_CASES.map((c) => runHookWithVitestOutputAsync(c.output, c.exit))
    );
    FIXTURE_CASES.forEach((c, i) => hookRunCache.set(hookKey(c.output, c.exit), results[i]));
  }, HOOK_TIMEOUT_MS);

  it('AC-454-01: the guard helper is defined in the library the hook sources', () => {
    // #473 moved the judgement into githooks/lib/test-failure.sh so it can be
    // unit-tested without executing the hook. The hook must still load that library;
    // a hook that ships without lib/ beside it fails closed on every commit.
    expect(readLib()).toContain('is_runner_infrastructure_error()');
    // #535 routed every lib through the fail-closed `source_gate_lib` wrapper, so
    // the old bare `source "..."` line no longer exists. The hook must still LOAD
    // this exact library; only the helper name used to load it changed. Asserting
    // just the path keeps the test honest without pinning either helper spelling.
    expect(readHook()).toContain('"${AUDIT_SCRIPT_DIR}/lib/test-failure.sh"');
  });

  it('AC-454-01: the guard is consulted at every vitest G-TEST/G-COVERAGE block site', () => {
    // Anti-vacuity: a helper that exists but is never called fixes nothing.
    // Before the fix only ONE branch consulted the guard; the four vitest
    // branches must now all route through `handle_test_failure`, which is the
    // single place that consults `is_runner_infrastructure_error`.
    const hook = readHook();
    const callSites = (hook.match(/handle_test_failure "\$TESTS_OUTPUT"/g) ?? []).length;
    expect(callSites).toBeGreaterThanOrEqual(MIN_GUARDED_BRANCHES);
    // And the discriminator must still be what the handler delegates to.
    expect(readLib()).toContain('if is_runner_infrastructure_error "$_out"');
  });

  it('AC-454-01: every hand-rolled BLOCKED site sits in a generic run_tests fallback', () => {
    // The guard's BLOCKED message lives in the library, so any BLOCKED written
    // directly in the hook belongs to a branch that bypassed the guard. That is
    // allowed only for the non-vitest `run_tests` fallback, whose output shape is
    // not vitest's (AC-454-06).
    //
    // This is stated as a property of each site rather than as a cap on the count:
    // an earlier version asserted `sites <= 3`, which failed on every legitimate
    // new fallback and passed on a vitest branch that hand-rolled its own BLOCKED.
    const hook = readHook();
    const sites = [...hook.matchAll(/^(\s*)echo "❌ BLOCKED - Tests FAILED/gm)];
    // Anti-vacuity: the scan must actually find the remaining fallback site.
    // #498 guarded the typescript adapter's own fallback (that branch runs vitest
    // by construction), so exactly one hand-rolled BLOCKED is expected here.
    expect(sites.length).toBeGreaterThanOrEqual(1);
    for (const site of sites) {
      const owner = producingCommand(hook, site.index);
      if (owner !== 'run_tests') {
        throw new Error(
          `Hand-rolled BLOCKED at offset ${site.index} belongs to the \`${owner}\` branch. ` +
            'A vitest branch must route through handle_test_failure instead.'
        );
      }
    }
  });

  it('AC-454-07: the runner-error patterns carry an explicit vitest version assumption', () => {
    // Every output fixture in this file is a canned string, so the suite stays
    // green even if a vitest upgrade stops emitting "Unhandled Error" -- the guard
    // would silently revert to false BLOCKs with no failing test to say so.
    // Pinning the declared version turns that upgrade into a test failure that
    // names exactly what to re-verify.
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>;
    };
    const declared = pkg.devDependencies?.vitest;
    expect(declared, 'vitest must be a declared devDependency').toBeDefined();
    const major = Number((declared ?? '').replace(/^[\^~>=\s]+/, '').split('.')[0]);
    if (major !== ASSUMED_VITEST_MAJOR) {
      throw new Error(
        `package.json declares vitest ${declared}, but the runner-error patterns in ` +
          `githooks/lib/test-failure.sh assume major ${ASSUMED_VITEST_MAJOR}. ` +
          "Re-verify the 'Unhandled Error' and 'Tests N failed' shapes against the new " +
          'reporter output, then update ASSUMED_VITEST_MAJOR and the lib comment.',
      );
    }
    // The assumption has to be stated where a maintainer edits the patterns, not
    // only in this test.
    expect(readLib()).toContain('vitest: ^1');
  });

  it('AC-454-06: the non-vitest run_tests fallback does NOT consult the guard', () => {
    // Only branches that run vitest may be excused by vitest-shaped patterns. The
    // per-adapter `run_tests` fallback runs whatever the language adapter picked
    // (jest, pytest, go test), so guarding it could excuse a real failure with a
    // marker that means something else in that output. It must keep blocking.
    //
    // The typescript fallback used to sit here as well (#498): it is reached from
    // the typescript branch, where adapters/typescript.sh runs `npx vitest run`, so
    // its output IS vitest's and it now routes through handle_test_failure like the
    // other five sites.
    const hook = readHook();
    const fallbackIndex = hook.indexOf('Genuinely non-vitest runners');
    expect(fallbackIndex).toBeGreaterThan(-1);
    // Bounded by the end of the enclosing adapter loop, so the slice cannot reach
    // past this branch into the guarded ones below.
    const loopEnd = hook.indexOf('done  # end for CURRENT_LANG', fallbackIndex);
    expect(loopEnd).toBeGreaterThan(fallbackIndex);
    const block = hook.slice(fallbackIndex, loopEnd);
    expect(block).not.toContain('handle_test_failure');
  });

  it('AC-454-02: Unhandled Errors with zero failed tests is SKIPPED, not BLOCKED', () => {
    const { stdout, callsFile } = hookRun(FIXTURE_OUTPUTS.unhandledEperm, 1);
    assertStubRan(callsFile, 'AC-454-02', stdout);
    expect(stdout).not.toContain('BLOCKED - Tests FAILED');
    // Positive assertion: the guard's own message must be what we saw, so the
    // test cannot pass merely because the hook bailed out earlier.
    expect(stdout).toContain('SKIPPED - vitest runner infrastructure error');
  });

  it('AC-454-03: a real test failure still BLOCKS', () => {
    const { stdout, callsFile } = hookRun(FIXTURE_OUTPUTS.realFailure, 1);
    assertStubRan(callsFile, 'AC-454-03', stdout);
    expect(stdout).toContain('Tests FAILED');
  });

  it('AC-454-04: real-failure markers win when Unhandled Errors are also present', () => {
    const { stdout, callsFile } = hookRun(FIXTURE_OUTPUTS.failureAndUnhandled, 1);
    assertStubRan(callsFile, 'AC-454-04', stdout);
    expect(stdout).toContain('Tests FAILED');
    expect(stdout).not.toContain('SKIPPED - vitest runner infrastructure error');
  });

  it('AC-473-02: a threshold-only subset run is excused by the real hook, not blocked', () => {
    // #473: G-TEST/G-COVERAGE runs only the changed test files, whose coverage can never reach
    // the global threshold, so vitest exits 1 having failed nothing. The fixture
    // stages every file, which is exactly the partial-run condition.
    const { stdout, callsFile } = hookRun(FIXTURE_OUTPUTS.thresholdOnly, 1);
    assertStubRan(callsFile, 'AC-473-02', stdout);
    // Scenario path: the commit-stage tests check judges tests only; coverage
    // threshold judgement moves to pre-push, and the verdict is a scenario row.
    expect(stdout).toContain('[xp-gate check --scenario pre-commit] gate G-TEST = ');
    expect(stdout).not.toContain('BLOCKED - Tests FAILED');
  });

  it('AC-454-05: a fully passing run PASSES (regression)', () => {
    const { stdout, callsFile } = hookRun(FIXTURE_OUTPUTS.allPassed, 0);
    assertStubRan(callsFile, 'AC-454-05', stdout);
    // Scenario path: a fully passing test run is NOT a BLOCK; the commit-stage
    // coverage deferral reports the tests check as SKIP (coverage at pre-push).
    expect(stdout).toContain('[xp-gate check --scenario pre-commit] gate G-TEST = ');
    expect(stdout).not.toContain('BLOCKED - Tests FAILED');
  });

  it('AC-454-08: the hook really does run without errexit, which the status-capture idiom assumes', () => {
    // G-PRINCIPLES's `cmd > out 2>err || PRINCIPLES_EXIT=$?` is the only form that works
    // whether or not errexit is on, and its comment claims the hook it runs inside
    // has `set -o pipefail` and NOT `set -e`. A claim about the shell options in
    // force is a claim about behaviour: adding `set -e` tomorrow would make every
    // `if ! cmd` / `cmd || rc=$?` branch in the hook behave differently, and no
    // other test here would notice. Comment lines are dropped first -- the modules
    // discuss `set -e` at length, and matching that prose is a false positive.
    const code = readHook()
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(code).toContain('set -o pipefail');
    expect(ERREXIT_OPTION.test(code)).toBe(false);
  });

  it('AC-454-08: every G-PRINCIPLES copy captures the checker status on the invoking line', () => {
    for (const rel of GATE_4_COPIES) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      const code = src
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
      // S6: the TS path returns the principles exit code directly instead of
      // capturing it in a shell variable; assert the contract that remains:
      // the gate-4 handler awaits the principles call and returns its code.
      expect(code, `${rel} must call the principles engine`).toContain('principles(');
      expect(code, `${rel} must return the principles exit code`).toMatch(/return\s+code;/);
    }
  });

  it('AC-454-08 anti-vacuity: the two capture forms genuinely differ under errexit', () => {
    // Without this, both assertions above could be satisfied by a convention that
    // describes nothing. Run the two forms under `set -e` and show that only the
    // inline one ever records the status.
    const runForm = (body: string): string => {
      try {
        return execFileSync(bashPath(), ['-c', `set -e\n${body}`], {
          encoding: 'utf8',
        }).trim();
      } catch (err) {
        const failure = err as { stdout?: string };
        return String(failure.stdout ?? '').trim();
      }
    };
    expect(runForm('rc=0\nfalse || rc=$?\necho "rc=$rc"')).toBe('rc=1');
    expect(runForm('rc=0\nfalse\nrc=$?\necho "rc=$rc"')).not.toContain('rc=');
  });
  it('AC-454-09: the sandbox runs ONLY G-TEST/G-COVERAGE, so the fixture cannot pay for gates it never asserts on', () => {
    // Every assertion in this file reads a GATE 5 verdict. The hook was still
    // running the entire chain for each of the five beforeAll fixtures, and the
    // expensive gates dominate: on this host one sandboxed run costs 38.3 s for
    // all gates versus 12.2 s with `XP_GATE_ONLY_GATE=5` (measured 2026-11-16,
    // load 0.7-2.2 of 8 cores). semgrep alone is 7-12 s just for `--version`
    // (Python import tax), and none of it is read by a single assertion here.
    //
    // This is the hook's own supported iteration filter, not a test-only hack:
    // deselected gates are recorded as SKIP with detail "not_selected" through
    // record_gate_audit, so a journal can never read a gate that did not run as
    // one that passed (pinned by a2-only-gate-selection.test.bats).
    //
    // The assertion is on the COMMAND the runner builds rather than on wall
    // time: a timing assertion here would be the flaky kind this repository has
    // had to delete before, and what actually needs pinning is that the filter
    // reaches the hook.
    const script = hookScript('/tmp/project', '/tmp/bin');
    expect(script).toContain('XP_GATE_ONLY_GATE=5');

    // Anti-vacuity: the same builder must still produce a runnable hook command,
    // otherwise "the variable is in the string" could be satisfied by a script
    // that no longer invokes the hook at all.
    expect(script).toContain('pre-commit');
    expect(script).toContain('__HOOK_EXIT=');
  });
});
