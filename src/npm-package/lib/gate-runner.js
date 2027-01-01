// allow: SIZE_OK - the bulk is the declarative gate registry and its per-gate
// handlers; splitting it is a refactor of its own, not a prerequisite for every
// unrelated change to this file (#923).
const { execSync, execFileSync, spawnSync } = require('node:child_process');
const { enumerateTracked } = require('./enumerate-tracked.cjs');
const { contextualError } = require('./io-error');
const { gateSpawnStdio, gateReplayStdout } = require('./gate-stdio.js');
const { buildGateAliasMap, GATE_MANIFEST } = require('./gate-manifest.js');
const { BASELINE_FILES } = require('./gate-baselines.js');

/**
 * jscpd can emit a large report: the previous inline limit was 64 MB, and it was
 * raised rather than removed because an unbounded buffer on a pathological repo
 * is a crash waiting to happen.
 */
const BYTES_PER_MEGABYTE = 1024 * 1024;
const JSCPD_MAX_OUTPUT_MEGABYTES = 64;
const JSCPD_MAX_OUTPUT_BYTES = JSCPD_MAX_OUTPUT_MEGABYTES * BYTES_PER_MEGABYTE;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Source-file extensions the gate fragments know how to analyse.
 *
 * Shared by the `--all` scope resolver so a full-tree check and the adapters agree
 * on what a "source file" is. Data and documentation formats are deliberately
 * absent: handing a markdown file to lizard is not a check, it is noise.
 */
/** Gate id -> reason recorded by a JS gate handler as it declines to pass. */
const gateSkipDetails = new Map();

/** Record why a JS gate handler skipped, so the caller can print the reason. */
function setGateSkipDetail(gateId, detail) {
  gateSkipDetails.set(String(gateId), String(detail));
}

/** Reason a JS gate handler recorded for this gate, or the empty string. */
function getGateSkipDetail(gateId) {
  return gateSkipDetails.get(String(gateId)) || '';
}

const LANGUAGE_EXTENSIONS = require('./language-extensions.json');
const SOURCE_FILE_EXTENSIONS = LANGUAGE_EXTENSIONS.source;

/**
 * Extensions the scenario gate-2 handler hands to jscpd.
 *
 * jscpd only tokenizes these formats; handing it an unsupported extension would
 * be analysed as nothing and read like a clean scan. The language-capability
 * report reads THIS list as its per-language evidence for gate 2 instead of
 * assuming every language is covered.
 */
const JSCPD_SCAN_EXTENSIONS = LANGUAGE_EXTENSIONS.jscpd;

/**
 * Every tracked file in the repository, one per line.
 *
 * This is what `--all` hands the gates that read CHANGED_FILES. It is NOT
 * narrowed to source extensions (#926): the gates filter for themselves, and a
 * list without IaC or configuration files made Gate 7/8/10 report a clean scan
 * of a population they never saw.
 *
 * #589: `check --all` was documented as a full-tree check but still built
 * CHANGED_FILES from `git diff`, so on a clean tree — the normal state after a
 * commit, and the state CI runs in — Gate 3 received an empty list and printed
 *
 *     ⏭️  SKIPPED - Complexity (no source files to check)
 *
 * `--all` therefore checked LESS than an ordinary commit, while reading like a
 * pass. Gate 4 does not depend on CHANGED_FILES and worked fine under the same
 * preamble, which is what proves the file SOURCE was the defect.
 *
 * @param {string} [cwd] repository directory
 * @returns {string} newline-separated repo-relative paths, empty on any failure
 */
/** Changed files for an incremental run: staged first, then diff vs HEAD. */
function resolveDiffChangedFiles(cwd = process.cwd()) {
  try {
    const { spawnSync } = require('node:child_process');
    const staged = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], { cwd, encoding: 'utf8' });
    let files = staged.status === 0 ? staged.stdout.split('\n').filter(Boolean) : [];
    if (files.length === 0) {
      const vsHead = spawnSync('git', ['diff', 'HEAD', '--name-only', '--diff-filter=ACM'], { cwd, encoding: 'utf8' });
      files = vsHead.status === 0 ? vsHead.stdout.split('\n').filter(Boolean) : [];
    }
    return files;
  } catch {
    return [];
  }
}

function resolveAllModeChangedFiles(cwd = process.cwd()) {
  // #937: the listing comes from `lib/enumerate-tracked.cjs`, the only place that
  // knows the buffer, the timeout and the NUL separator. This function used to run
  // its own `git ls-files` and had drifted from its twin in gate-scope.ts -- each
  // carrying exactly the option the other lacked.
  //
  // An unreadable tree returns '' because the caller's message distinguishes
  // "empty diff" from "empty tree"; `enumerateTracked` returns null so a future
  // caller can tell them apart.
  const paths = enumerateTracked(cwd);
  return paths === null ? '' : paths.join('\n');
}


/**
 * Explain an empty CHANGED_FILES honestly, given which scope produced it.
 *
 * The old wording ("no source files to check") described an empty PROJECT when
 * the actual cause was an empty DIFF — and the natural reading of the old message
 * is "this gate passed". #589's reporter worked around it by running lizard by
 * hand, which is the cost of an ambiguous skip.
 *
 * @param {'diff'|'all'} scope which scope was used
 * @param {number} count number of files in the list
 * @returns {string} one line, no trailing newline
 */
function describeEmptyChangedFiles(scope, count) {
  if (count > 0) {
    return scope === 'all'
      ? `${count} tracked source file(s) in scope (--all: whole tree)`
      : `${count} changed source file(s) in scope`;
  }
  if (scope === 'all') {
    return 'no tracked source files in this repository (--all already scanned the whole tree)';
  }
  // Name the real cause and the action that fixes it. Deliberately does NOT say
  // "no source files": that describes the project, which is not what happened.
  return 'no changed files in this run (0 staged, 0 vs HEAD) — run with `--all` to scan the whole tree';
}

/**
 * Report which scope a gate actually used.
 *
 * A silent switch between diff and tree is the same defect one level up: the
 * reader cannot tell what was inspected. Printed once per standalone run so
 * "full check" cannot quietly mean "diff check".
 *
 * @param {'diff'|'all'} scope
 * @param {number} count
 * @returns {string}
 */
function describeChangedFilesScope(scope, count) {
  const label = scope === 'all' ? 'all' : 'diff';
  return `scope: ${label} (${count} file(s))`;
}

/**
 * Which bash can run the gate fragments.
 *
 * On Windows, PATH may lead with the WSL System32 stub, which cannot run these
 * hooks (Linux filesystem view, and `-c` scripts receive an empty $1 through it).
 * checkBash probes for an MSYS/MINGW bash that round-trips argv correctly.
 *
 * @returns {string|null} the bash command, or null when only an unusable one exists
 */
function resolveBashForGates() {
  if (process.platform !== 'win32') return 'bash';
  const { checkBash } = require('./detect-deps.js');
  const bash = checkBash();
  return bash.ok ? bash.path : null;
}

/**
 * The first candidate that exists on disk, or the empty string.
 *
 * The empty string (not a throw) is deliberate: the preamble tolerates a missing
 * helper script and the fragment then fails the same way it does in the commit
 * hook.
 *
 * @param {string[]} candidates paths to try in order
 * @returns {string}
 */
function firstExisting(candidates) {
  try {
    return candidates.find(candidate => fs.existsSync(candidate)) || '';
  } catch {
    // existsSync only throws on a malformed path; treat that as "none".
    return '';
  }
}

/**
 * Write the `--all` file list to a temporary file and return its path.
 *
 * The list is one line per tracked file (thousands on a real repository), so it
 * cannot travel as a `bash -c` argument: on Windows the whole script is a single
 * command-line string capped at 32,767 characters, and exceeding it surfaced as
 * `spawnSync bash ENAMETOOLONG` — Gate 3 could not run at all under `--all`.
 *
 * Inlining was also semantically broken: `JSON.stringify` escapes the separators
 * to a literal `\n`, and bash does not interpret escape sequences inside double
 * quotes, so the gates received one long non-existent path instead of a list.
 *
 * @param {string} contents newline-separated file list
 * @returns {string} path to the temp file
 */
/** Distinguishes two lists written within the same millisecond. */
let allFileListSequence = 0;

function writeAllModeFileList(contents) {
  // pid + timestamp is NOT unique: two calls in the same millisecond produce the same
  // name, and the second silently overwrites the file the first gate is about to
  // read. A counter makes the name unique within the process as well.
  allFileListSequence += 1;
  const listFile = path.join(
    os.tmpdir(),
    `xp-gate-all-files-${process.pid}-${Date.now()}-${allFileListSequence}.txt`,
  );
  try {
    fs.writeFileSync(listFile, contents, 'utf8');
  } catch (err) {
    throw new Error(`xp-gate: cannot write the --all file list to ${listFile}: ${err.message}`);
  }
  return listFile;
}

/**
 * Remove the temporary file list, if one was written.
 *
 * Best effort: a leftover file in the temp directory is not worth failing a gate
 * over, but a failure other than ENOENT is named so it does not go unnoticed.
 *
 * @param {string} listFile path to remove, or the empty string
 */
function removeFileList(listFile) {
  if (!listFile) return;
  try {
    fs.unlinkSync(listFile);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[xp-gate] could not remove ${listFile}: ${err.message}`);
    }
  }
}

/**
 * The shell lines that populate CHANGED_FILES, chosen by scan scope.
 *
 * Extracted so `runGateAdapter` stays readable: the diff form is three lines of
 * git plumbing and the tree form is a single read, and mixing them inline made
 * the wrapper harder to follow than the thing it wraps.
 *
 * @param {boolean} allMode true for `--all` (whole tree)
 * @returns {string[]} shell lines
 */
function buildFileSourceLines(allMode) {
  if (allMode) {
    return ['#589: --all scans the tracked tree, not the diff ($5 = file list)', 'CHANGED_FILES="$(cat "$5" 2>/dev/null || true)"'];
  }
  // The historical diff form, unchanged: staged first, then anything vs HEAD.
  // Interpolating the literal `${CHANGED_FILES}` brace-by-brace would be torn apart
  // by this file's own template literals, hence the split below.
  const changedFilesParameter = ['$', '{CHANGED_FILES}'].join('');
  return [
    'CHANGED_FILES="$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null || true)"',
    `if [ -z "${changedFilesParameter}" ] && [ -n "$(git rev-parse HEAD 2>/dev/null)" ]; then`,
    '  CHANGED_FILES="$(git diff HEAD --name-only --diff-filter=ACM 2>/dev/null || true)"',
    'fi',
  ];
}

/**
 * Run a gate adapter fragment standalone.
 *
 * The gate fragments in githooks/adapters/gate-*.sh are designed to be *sourced*
 * into the pre-commit hook, which pre-defines the context they rely on:
 *   - PROJECT_LANG (from detect_project_lang)
 *   - CHANGED_FILES (from git)
 *   - gate_start_ms() / record_gate_audit() / now_ms() audit & timing helpers
 *
 * When `xp-gate check` invokes a gate standalone, that context is missing and
 * the fragments fail with "command not found". This wrapper reconstructs the
 * same preamble the pre-commit hook sets up, then *sources* the fragment so it
 * behaves exactly as it does inside the commit hook.
 *
 * @param {string} scriptPath gate fragment to source
 * @param {string} [cwd] project directory
 * @param {{scope?: 'diff'|'all'}} [opts] `all` resolves CHANGED_FILES from the
 *   tracked tree instead of the diff (#589)
 */
function runGateAdapter(scriptPath, cwd = process.cwd(), opts = {}) {
  const bashCommand = resolveBashForGates();
  if (!bashCommand) {
    console.log('⚠️  This gate requires bash to run shell scripts.');
    // No WSL suggestion: these hooks need Git Bash specifically — the WSL bash is
    // rejected by the probe (Linux filesystem view, dropped $1).
    console.log('   On Windows, install Git for Windows (https://git-scm.com/download/win).');
    console.log('   Alternatively, install the required tool directly and run the gate again.');
    return;
  }
  const scriptDir = path.dirname(scriptPath);
  const commonScript = firstExisting([
    path.join(scriptDir, 'adapter-common.sh'),
    path.join(scriptDir, '..', 'adapter-common.sh'),
    path.join(cwd, 'githooks', 'adapter-common.sh'),
  ]);
  const nowMsScript = firstExisting([
    path.join(scriptDir, 'lib', 'now-ms.sh'),
    path.join(scriptDir, '..', 'lib', 'now-ms.sh'),
    path.resolve(__dirname, '..', 'hooks', 'lib', 'now-ms.sh'),
  ]);
  // #589: the scope determines the file SOURCE. Under `--all` the gates that read
  // CHANGED_FILES must see the whole tree, not the diff — otherwise a full check
  // scans less than an ordinary commit and reads like a pass.
  const allMode = opts.scope === 'all';
  const listFile = allMode ? writeAllModeFileList(resolveAllModeChangedFiles(cwd)) : '';
  try {
    const wrap = buildPreamble(allMode, buildFileSourceLines(allMode));

    // execFileSync avoids an extra /bin/sh layer, so bash receives the script as a
    // single argv arg (no shell-metacharacter injection through the path).
    execFileSync(
      bashCommand,
      ['--noprofile', '--norc', '-c', wrap, 'xp-gate', commonScript, nowMsScript, scriptPath, process.execPath, listFile],
      // #660: the pre-commit hook exports GATE_DIR before sourcing a fragment, but
      // the CLI path never did, so gate-3.sh looked for $GATE_DIR/lib/ccn-ratchet.sh
      // (empty), fell back to <repo>/githooks/lib, and falsely BLOCKED on any
      // project without vendored gates. The fragment lives beside its lib/, so
      // point GATE_DIR at its own directory.
      { stdio: gateSpawnStdio(), cwd, env: { ...process.env, GATE_DIR: scriptDir } }
    );
  } finally {
    removeFileList(listFile);
  }
}

/**
 * The shell preamble the pre-commit hook would otherwise inject before sourcing a
 * gate fragment.
 *
 * Deliberately NOT `set -u` (the pre-commit hook does not use it), so fragments
 * that reference a not-yet-defined variable fail the same way inside the commit
 * hook.
 *
 * @param {boolean} allMode whether the run scope is the whole tree
 * @param {string[]} fileSourceLines lines that populate CHANGED_FILES
 * @returns {string} the script to hand bash with -c
 */
function buildPreamble(allMode, fileSourceLines) {
  return [
    'if [ -n "$1" ] && [ -f "$1" ]; then source "$1"; fi',
    'if [ -n "$2" ] && [ -f "$2" ]; then source "$2"; fi',
    'if ! command -v now_ms >/dev/null 2>&1; then now_ms() { "$4" -e "console.log(Date.now())"; }; fi',
    'gate_start_ms() { now_ms; }',
    'record_gate_audit() { :; }',
    'PROJECT_LANG="$(detect_project_lang 2>/dev/null || echo unknown)"',
    // #589: fragments need to know which scope produced the file list, so an empty
    // list can say "empty diff" instead of "empty project".
    `GATE_SCOPE=${JSON.stringify(allMode ? 'all' : 'diff')}`,
    ...fileSourceLines,
    'source "$3"',
  ].join('\n');
}

// Gate metadata registry — maps gate IDs to names, descriptions, and how to run them.
// Standalone gates (<gate-id>: { run }) are invokable via xp-gate gate-<id>.
// Pre-commit-only gates (<gate-id>: { preCommitOnly: true }) run only in git commit context.

/**
 * Wall-clock budget for one TypeScript gate run.
 *
 * Generous on purpose: `gate-5-runner-error.test.ts` alone takes ~400s on CI, and a
 * gate killed for being slow must be reported as "did not report a verdict", never
 * silently counted as a pass.
 */
const TS_GATE_TIMEOUT_MS = resolveTsGateTimeoutMs();

/**
 * The wall-clock budget a TypeScript gate gets, in milliseconds.
 *
 * #952: this was a bare 120000 with no override, and once #937 let the gates see
 * the REAL tree instead of an empty list they began to exceed it. Measured across
 * 46 repositories: 15 timed out -- Gate 10 on 12 of them, Gate 3 on 5 -- and on one
 * repository Gate 10 alone took 98 s of a 120 s budget. The same command under the
 * three-way concurrency used for batch audits timed out where it had succeeded
 * when idle, so the verdict depended on how busy the machine was.
 *
 * Default raised to five minutes, which is 3x the slowest measurement in that
 * issue, and overridable:
 *
 *   XP_GATE_TS_TIMEOUT_MS=600000 xp-gate check . --all
 *
 * A value that is not a positive number is ignored rather than honoured: a NaN
 * budget makes the timer fire immediately, which would turn every gate into an
 * instant timeout while looking like it was configured.
 *
 * @returns the timeout in milliseconds
 */
function resolveTsGateTimeoutMs() {
  const DEFAULT_MS = 300000;
  const raw = process.env.XP_GATE_TS_TIMEOUT_MS;
  if (!raw) return DEFAULT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    process.stderr.write(
      `[gate-runner] ignoring XP_GATE_TS_TIMEOUT_MS=${raw}: not a positive number of milliseconds; using ${DEFAULT_MS}\n`,
    );
    return DEFAULT_MS;
  }
  return parsed;
}

/**
 * #618: sentinel for "this gate ran nothing at all" -- no TypeScript module and
 * no bash fallback. It must never be conflated with 0 ("ran, found nothing").
 * Returned up through runGate() so the --all summary counts it as skipped
 * rather than passed: three advertised gates were analysing nothing and sitting
 * inside the passed count, which is the same defect class as a vacuous pass
 * elsewhere -- a dimension nobody measured, scored as if measured.
 */
const GATE_NOT_RUN = require('./gate-exit-codes.js').GATE_NOT_RUN;

/**
 * Exit code meaning "ran, but reached no verdict" (#928).
 *
 * The number is a contract between the runner and the tally, so it lives in the
 * neutral `gate-exit-codes.js` (imported here, in check-tally and in arch) rather
 * than being duplicated beside each consumer.
 */
const { GATE_NOT_CHECKED_EXIT, GATE_ERROR_EXIT } = require('./gate-exit-codes.js');

/**
 * Run a TypeScript gate module via npx tsx.
 * Finds the .ts entry point, spawns tsx with --run flag.
 * Falls back to bash script if TypeScript module not found.
 */
/**
 * Resolve the working directory for a gate run.
 *
 * `targetPath` is documented as "file or directory" (that is what
 * `xp-gate check <file>` passes), but spawnSync's `cwd` must be a directory.
 * Resolving a FILE path into cwd made spawnSync fail with a bare ENOENT that read
 * as "Gate 3 failed to run npx tsx" — a tool failure reported under the label of a
 * code verdict. The file's own directory is the meaningful cwd in that case.
 */
function resolveGateCwd(targetPath) {
  if (!targetPath) return process.cwd();
  const resolved = path.resolve(targetPath);
  try {
    if (fs.statSync(resolved).isFile()) return path.dirname(resolved);
  } catch {
    // Nonexistent path: leave it for the gate itself to report.
  }
  return resolved;
}

/**
 * Resolve how to invoke npx without a shell.
 *
 * `shell: true` on Windows looked like the right fix for resolving npx.cmd, but
 * node passes the argv to CreateProcess as one concatenated string without
 * escaping (DEP0190) — so any entry path with a backslash or space produced a
 * malformed command line and spawnSync failed with a bare ENOENT. The gate then
 * reported FAIL while nothing had actually run: a tool failure wearing the verdict
 * "your code is broken".
 *
 * Calling npx.cmd directly is not the fix either: since the CVE-2024-27980
 * hardening, node refuses .cmd/.bat from spawnSync without a shell and returns
 * EINVAL. Running npx's own cli.js with the current node binary sidesteps both —
 * plain argv, no shell, no batch wrapper.
 */
function resolveNpxInvocation(args) {
  const npxCli = findNpxCli();
  if (npxCli) return [process.execPath, [npxCli, ...args]];
  return ['npx', args];
}

/**
 * npm's own shell-free entry point (`npx-cli.js`), or null.
 *
 * The previous form looked only in `dirname(process.execPath)/node_modules/npm`,
 * which is the layout of a Node installed from the Windows MSI or the official
 * tarball. GitHub's `actions/setup-node` on Linux runs node from
 * `/opt/hostedtoolcache/node/<version>/x64/bin/node`, where npm's library lives
 * under `lib/node_modules/npm` instead — so the probe missed, the fallback became
 * a bare `npx`, and that is unresolvable without a shell on Windows and a PATH hop
 * everywhere else. CI caught it as two red assertions; the same install shape
 * would have made the gate spawn the wrong thing on a developer's Linux box.
 *
 * Searches the same way `findTsxCli` does — one directory at a time, both the
 * plain and the `lib/` npm layout — because "npm sits next to node" is an
 * assumption about how Node was packaged, not a guarantee.
 */
function findNpxCli() {
  let dir = path.dirname(process.execPath);
  for (let depth = 0; depth < TSX_SEARCH_DEPTH; depth += 1) {
    for (const npmRoot of ['node_modules', path.join('lib', 'node_modules')]) {
      const candidate = path.join(dir, npmRoot, 'npm', 'bin', 'npx-cli.js');
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * How deep to look for a hoisted `node_modules/tsx` before giving up.
 *
 * Four is enough for the layouts that actually occur — `<repo>/node_modules`,
 * `<repo>/src/npm-package/node_modules`, a git worktree's shared parent, and one
 * level of monorepo nesting — without turning a miss into an unbounded walk up to
 * the filesystem root.
 */
const TSX_SEARCH_DEPTH = 4;

/**
 * The nearest installed `tsx` CLI entry, or null.
 *
 * #779: every TypeScript gate used to be launched as `npx -y tsx <entry> --run`, and
 * `npx -y` re-resolves where the package lives on EVERY call. Measured on this
 * machine: `npx -y tsx --version` takes 4547-5811 ms while `node <tsx-cli> --version`
 * takes 787-821 ms. That is ~4 s of pure package-resolution paid once per TS gate,
 * and `xp-gate check --all` runs several — which is how a one-file project reached
 * 117 s (the /tmp measurement in the governance review).
 *
 * Searching upward matters because the CLI is normally invoked from a CONSUMER
 * project whose `node_modules` lives at the project root, while the gate module is
 * resolved from the xp-gate install.
 *
 * @param {string} [cwd] directory to start from; defaults to process.cwd()
 * @returns {string|null}
 */
function findTsxCli(cwd = process.cwd(), ignoreOwnInstall = false) {
  // The PROJECT's copy wins: a consumer may pin a different tsx, and silently using ours
  // would be a different bug in the opposite direction.
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < TSX_SEARCH_DEPTH; depth += 1) {
    const candidate = path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // #782: then OUR copy. This package depends on tsx, so one is always beside this
  // file -- and running it needs no npm cache at all.
  //
  // Without this the search fell through to `npx`, which writes a temp file under
  // $npm_config_cache on every run, even when tsx is fully unpacked under `_npx/`. In a
  // workspace-write sandbox where the cache lives outside the workspace that is EPERM,
  // and the EPERM was reported as GATE FAILED -- a verdict on code that was fine.
  if (ignoreOwnInstall) return null;
  const own = path.join(__dirname, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return fs.existsSync(own) ? own : null;
}

/**
 * The executable + argv for running one TypeScript gate module.
 *
 * Prefers `node <tsx-cli> <args>`: no shim, no shell, no network, and no repeated
 * package resolution. Falls back to npm's own `npx-cli.js` (still under the current
 * node binary, still shell-free) only when no tsx is installed — the shape
 * `resolveNpxInvocation` already guarantees.
 *
 * A `tsx/` directory with no `dist/cli.mjs` is treated as "not installed": a
 * half-written install would otherwise be spawned and fail with a message about
 * missing files, which reads like a gate defect rather than an install one.
 *
 * @param {string[]} args tsx argv (entry path, then the gate's own flags)
 * @param {{cwd?: string}} [opts]
 * @returns {{command: string, args: string[], viaNpx: boolean}}
 */
function resolveTsxInvocation(args, opts = {}) {
  const tsxCli = findTsxCli(opts.cwd, opts.ignoreOwnInstall === true);
  if (tsxCli) return { command: process.execPath, args: [tsxCli, ...args], viaNpx: false };
  const [command, argv] = resolveNpxInvocation(['-y', 'tsx', ...args]);
  return { command, args: argv, viaNpx: true };
}

/**
 * A project-local gate variant, if the project declares one.
 *
 * `<consumer cwd>/githooks/gates/gate-<n>-<name>.sh` is where a PROJECT puts its
 * own variant of a gate: the hyphenated name is the point, because it lets one
 * project keep several variants where a flat `gate-<n>.sh` cannot express the
 * choice (#672, restored by 7b43666a). `xp-gate init` never creates that
 * directory, so a stock project simply falls through to the built-in
 * implementation and nothing changes for it.
 *
 * This is deliberately NOT the same as `<project>/src/gates/<gate>.ts`, which
 * `findTsGateEntry` refuses to read (#672): that path let the party being
 * checked supply the implementation, so `process.exit(0)` passed every gate.
 * Declaring a variant under `githooks/gates/` is an explicit, named opt-in;
 * dropping a file into `src/gates/` is not.
 *
 * @param {string} gateModule e.g. 'gate-9'
 * @param {string} cwd project root to search
 * @returns {string|null}
 */
function findConsumerGateVariant(gateModule, cwd) {
  const gateNum = gateModule.replace('gate-', '');
  // Strictly the project's own declaration. `resolveGateScript` additionally
  // probes the flat `githooks/gate-<n>.sh` and the global install
  // (~/.config/xp-gate/adapters/); treating either as "the project declared a
  // variant" would hand every gate to whichever bash copy happens to be
  // installed -- on a machine with a global install that is *always*. A variant
  // is a file the project deliberately named, so only `githooks/gates/` counts.
  const gatesDir = path.join(cwd, 'githooks', 'gates');
  const declared = matchGateFileIn(gatesDir, gateNum);
  return declared ? path.join(gatesDir, declared) : null;
}

/**
 * Which implementation runs this gate: a project-declared variant, the built-in
 * TypeScript module, or a bash fallback.
 *
 * Split out of `runTsGate` so that function stays about running the gate. The
 * precedence is a contract with two sides -- `githooks/gates/` is the project's
 * opt-in, and the built-in module must remain reachable when nobody opted in --
 * so it is named here rather than inlined in the runner.
 *
 * @returns {{kind: 'variant', script: string} | {kind: 'module', entry: string} | {kind: 'fallback', script: string} | {kind: 'none'}}
 */
function resolveGateImplementation(gateModule, targetCwd, options = {}) {
  // The three lookups touch the filesystem and the package tree. Injectable so
  // the PRECEDENCE order -- which is the contract, not the lookups -- can be
  // driven directly.
  const findVariant = options.findVariant || findConsumerGateVariant;
  const findEntry = options.findEntry || findTsGateEntry;
  const findScript = options.findScript || resolveGateScript;

  const variant = findVariant(gateModule, targetCwd);
  if (variant) return { kind: 'variant', script: variant };

  const entry = findEntry(gateModule);
  if (entry) return { kind: 'module', entry };

  const script = findScript(gateModule.replace('gate-', ''), targetCwd);
  return script ? { kind: 'fallback', script } : { kind: 'none' };
}

/**
 * The environment a TypeScript gate module is spawned with (#820).
 *
 * Gate 3/7/8/9 are TS modules whose file list comes from `git diff --cached`.
 * That is correct for a commit and wrong for `--all`, where the index is empty
 * and the scan therefore had nothing to look at. The bash fragments solved the
 * same question with GATE_SCOPE (see buildPreamble); the TS path spawned the
 * module with no environment at all, so a TS gate could not tell the two apart
 * even if it wanted to.
 *
 * Built here rather than at each call site because there are several, and the
 * one that forgot would be the one that silently scanned nothing -- the failure
 * mode this issue is about.
 *
 * @param {{all?: boolean, scope?: string}} opts the gate options
 * @param {Record<string, string|undefined>} baseEnv the caller environment
 * @returns {Record<string, string|undefined>} environment for the child process
 */
function buildTsGateEnv(opts = {}, baseEnv = process.env) {
  // The caller env is PRESERVED, not replaced: the modules read PATH, HOME and
  // their own XP_* switches, and stripping those would turn a scope fix into a
  // tool-resolution defect.
  //
  // The value is normalised to a CLOSED SET. Delphi round-1 (feasibility seat)
  // measured `buildTsGateEnv({scope: ''}).GATE_SCOPE === ''`: a truthiness-blind
  // `typeof === 'string'` forwarded an empty string as if it were a decision, and
  // a gate comparing against 'all' or 'diff' matches neither -- silently keeping
  // its default, which is the "nothing was scanned" shape this issue closes. A
  // typo ('ALL', 'all ') is refused for the same reason.
  const scope = opts && typeof opts.scope === 'string' ? opts.scope : '';
  const resolved = scope === 'all' || scope === 'diff'
    ? scope
    : (opts && opts.all === true ? 'all' : 'diff');
  return { ...baseEnv, GATE_SCOPE: resolved };
}

function runTsGate(gateModule, targetPath, opts = {}) {
  const targetCwd = resolveGateCwd(targetPath);
  const impl = resolveGateImplementation(gateModule, targetCwd);

  if (impl.kind === 'variant' || impl.kind === 'fallback') {
    return runGateAdapter(impl.script, targetCwd, opts);
  }
  if (impl.kind === 'none') {
    // #618: nothing ran. Before this, the function fell through to `return 0`
    // and the --all summary counted the gate as passed.
    console.log(`Gate ${gateModule}: TypeScript module not found and no bash fallback available.`);
    console.log(`⏭️  SKIPPED - Gate ${gateModule} did not run (no module, no bash fallback)`);
    return GATE_NOT_RUN;
  }

  const args = [impl.entry, '--run'];
  if (targetPath) args.push('--cwd', targetPath);

  // spawnSync reports a spawn failure (npx missing) on `error`, throws only on a
  // malformed argv, and reports a killed child (timeout, signal) as a null status.
  // All three mean "the gate did not report a verdict", which must not be read as
  // success: a gate that never ran is not a gate that passed.
  //
  // spawnSync reports a spawn failure (npx missing) on `error`, throws only on a
  // malformed argv, and reports a killed child (timeout, signal) as a null status.
  // All three mean "the gate did not report a verdict", which must not be read as
  // success: a gate that never ran is not a gate that passed.
  // #779: node + tsx's own CLI, not `npx -y tsx`. Same no-shell guarantee, no
  // per-gate package re-resolution (~4 s saved per TS gate).
  const { command, args: commandArgs, viaNpx } = resolveTsxInvocation(args, { cwd: targetCwd });
  try {
    const result = spawnSync(command, commandArgs, {
      stdio: gateSpawnStdio(), cwd: targetCwd, timeout: TS_GATE_TIMEOUT_MS,
      // #820: without this the module cannot distinguish --all from a commit.
      env: buildTsGateEnv(opts, process.env),
    });
    return interpretTsGateResult(result, gateModule, viaNpx);
  } catch (err) {
    console.error(`Gate ${gateModule}: could not spawn tsx (${viaNpx ? 'npx fallback' : 'local cli'}): ${err.message}`);
    return GATE_ERROR_EXIT;
  }
}

/** Map a tsx spawn result to an exit code (TIMEOUT → NOT CHECKED, not FAIL). */
function interpretTsGateResult(result, gateModule, viaNpx) {
  if (result.error) {
    // #952: a TIMEOUT is not a failure — no verdict was reached.
    if (result.error.code === 'ETIMEDOUT') {
      console.error(`Gate ${gateModule}: TIMED OUT after ${TS_GATE_TIMEOUT_MS}ms (${viaNpx ? 'npx fallback' : 'local cli'}). No verdict was reached — this is NOT a failure and NOT a pass.`);
      console.error('  Raise the budget for a large tree: XP_GATE_TS_TIMEOUT_MS=600000');
      return GATE_NOT_CHECKED_EXIT;
    }
    console.error(`Gate ${gateModule}: failed to run tsx (${viaNpx ? 'npx fallback' : 'local cli'}): ${result.error.message}`);
    return GATE_ERROR_EXIT;
  }
  return result.status === null ? GATE_ERROR_EXIT : result.status;
}

/** Remove a stale blocking report without following a symlinked .xp-gate dir/file. */
function removeStaleTestLayersBlockReport(cwd) {
  try {
    const dir = path.join(cwd, '.xp-gate');
    if (!fs.existsSync(dir)) return;
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    const file = path.join(dir, 'test-layers-block-report.json');
    if (!fs.existsSync(file)) return;
    const fileStat = fs.lstatSync(file);
    if (fileStat.isSymbolicLink() || fileStat.isFile()) fs.unlinkSync(file);
  } catch {
    // Best-effort cleanup; the caller still returns the failure code.
  }
}

/**
 * Run the minimal opt-in blocking mode (`test-layers --gate --block`) only.
 *
 * Other TS gates keep using runTsGate unchanged. Child exit 0/1/2 is propagated
 * verbatim; spawn failure/timeout/null status/missing module/other code -> 2.
 */
function runTestLayersBlockGate(targetPath, opts = {}) {
  const targetCwd = resolveGateCwd(targetPath);
  const impl = resolveGateImplementation('test-layers', targetCwd);
  if (impl.kind === 'variant' || impl.kind === 'fallback') {
    return runGateAdapter(impl.script, targetCwd, opts);
  }
  if (impl.kind === 'none') {
    removeStaleTestLayersBlockReport(targetCwd);
    console.error('test-layers --gate --block: TypeScript module not found and no fallback available');
    return 2;
  }
  const args = [impl.entry, '--run', '--cwd', targetCwd, '--gate', '--block'];
  if (opts.base) args.push('--base', opts.base);
  if (opts.artifactsDir) args.push('--artifacts', opts.artifactsDir);
  if (opts.e2e) args.push('--e2e');
  const { command, args: commandArgs } = resolveTsxInvocation(args, { cwd: targetCwd });
  try {
    const result = spawnSync(command, commandArgs, {
      stdio: gateSpawnStdio(), cwd: targetCwd, timeout: TS_GATE_TIMEOUT_MS,
      env: buildTsGateEnv(opts, process.env),
    });
    if (result.error || result.status === null || ![0, 1, 2].includes(result.status)) {
      removeStaleTestLayersBlockReport(targetCwd);
      const reason = result.error
        ? (result.error.code === 'ETIMEDOUT' ? 'timeout' : String(result.error.message).slice(0, 160))
        : `status ${String(result.status)}`;
      console.error(`test-layers --gate --block: forwarding failure (${reason})`);
      return 2;
    }
    return result.status;
  } catch (err) {
    removeStaleTestLayersBlockReport(targetCwd);
    console.error(`test-layers --gate --block: could not spawn tsx (${String(err.message).slice(0, 120)})`);
    return 2;
  }
}

/**
 * Run the test-layers measurement/report path (`--gate`, `--json`) through the
 * shipped TypeScript module. Mirrors runTestLayersBlockGate's spawn contract but
 * without blocking flags.
 */
function runTestLayersReportGate(targetPath, opts = {}) {
  const targetCwd = resolveGateCwd(targetPath);
  const impl = resolveGateImplementation('test-layers', targetCwd);
  if (impl.kind === 'variant' || impl.kind === 'fallback') {
    return runGateAdapter(impl.script, targetCwd, opts);
  }
  if (impl.kind === 'none') {
    console.error('test-layers report: TypeScript module not found and no fallback available');
    return 2;
  }
  const args = [impl.entry, '--run', '--cwd', targetCwd];
  if (opts.gate) args.push('--gate');
  if (opts.json) args.push('--json');
  const { command, args: commandArgs } = resolveTsxInvocation(args, { cwd: targetCwd });
  try {
    const result = spawnSync(command, commandArgs, {
      stdio: gateSpawnStdio(), cwd: targetCwd, timeout: TS_GATE_TIMEOUT_MS,
      env: buildTsGateEnv(opts, process.env),
    });
    return interpretTsGateResult(result, 'test-layers', false);
  } catch (err) {
    console.error(`test-layers report: could not spawn tsx: ${String(err.message).slice(0, 120)}`);
    return 2;
  }
}

function findTsGateEntry(gateModule) {
  const candidates = [
    // Development layout
    path.resolve(__dirname, '..', '..', '..', 'src', 'gates', `${gateModule}.ts`),
    // npm package bundled layout
    path.resolve(__dirname, '..', 'gates', `${gateModule}.ts`),
    // node_modules install
    path.resolve(__dirname, '..', '..', 'src', 'gates', `${gateModule}.ts`),
  ];
  // #672: there used to be a fourth candidate, `process.cwd()/src/gates/<gate>.ts`.
  // It never won in this repo -- the developer layouts above always matched first --
  // so every test here stayed green while the candidate was live. In an npm INSTALL
  // the first three do not exist, and it became the gate implementation: a project
  // that happened to have `src/gates/gate-9.ts` could ship `process.exit(0)` and
  // pass every gate, security ones included. A gate whose implementation is chosen
  // by the party being checked is not a gate.
  //
  // The implementation travels with the package. When none of the three are present
  // the gate falls back to the bash adapter (or SKIPs), which is the designed path.
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}
// allow: SIZE_OK - this module's bulk is the declarative gate registry below.
/**
 * Run the layer boundary checker (githooks/gate-6-layers.sh) against a project
 * root, mirroring gate-6-entry.sh's verdict mapping.
 *
 * Returns null when no layer config is declared (nothing to check), otherwise
 * the checker's exit code: 0 PASS, 1 FAIL, 2 BLOCK (config unusable), 3 WARN.
 * A declared config without a reachable checker fails closed (1): "not checked"
 * must never read as a pass.
 *
 * @param {string} root project directory
 * @returns {number|null}
 */
function buildLayerChildEnv(root, layerCfg) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'USERPROFILE', 'COMSPEC', 'PATHEXT', 'OS']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('XP_GATE_LAYER_')) env[k] = process.env[k];
  }
  if (process.env.XP_GATE_POLICY_MODE !== undefined) env.XP_GATE_POLICY_MODE = process.env.XP_GATE_POLICY_MODE;
  env.XP_GATE_REPO_ROOT = root;
  env.XP_GATE_LAYER_CONFIG = layerCfg;
  return env;
}

/**
 * Layer config in force: undefined when none is declared, null when the
 * explicit config is missing (fail closed), otherwise the config name.
 */
function resolveLayerConfig(root) {
  const envCfg = process.env.XP_GATE_LAYER_CONFIG;
  if (envCfg) {
    if (!fs.existsSync(path.resolve(root, envCfg))) {
      // An explicit operator config that is missing must fail closed, never be
      // downgraded to the no-config skip path (walkthrough AR-01/TC-01).
      console.error(`[gate-6] BLOCK: XP_GATE_LAYER_CONFIG points to a missing config: ${envCfg}`);
      console.error('[gate-6] reason: layer_config_missing');
      return null;
    }
    return envCfg;
  }
  if (fs.existsSync(path.join(root, 'architecture.yaml'))) return 'architecture.yaml';
  if (fs.existsSync(path.join(root, '.architecturerc'))) return '.architecturerc';
  return undefined;
}

/**
 * The layer baseline is manifest-owned. An override that resolves elsewhere is
 * rejected (fail-closed) rather than silently ignored, so a gate run can never
 * quietly judge the project against an unintended baseline.
 */
function layerBaselineOverrideError(root) {
  const override = process.env.XP_GATE_LAYER_BASELINE;
  if (!override) return '';
  const resolved = path.resolve(root, override);
  const manifest = path.resolve(root, BASELINE_FILES.layer);
  return resolved === manifest
    ? ''
    : `XP_GATE_LAYER_BASELINE=${override} does not match the manifest baseline ${BASELINE_FILES.layer}`;
}

function runLayerChecker(root) {
  // S6: the layer checker is a JS module shipped beside this runner — the shell
  // gate-6-layers.sh was deleted with the other shell twins. It is run in a
  // child process so its env knobs (XP_GATE_LAYER_CONFIG etc.) and exit code
  // mapping are identical to the shell checker's contract.
  //
  // The checker is trusted toolchain code: never resolve it from the project
  // being checked (root/githooks/...), or a repo could ship a checker that
  // overrides the shipped implementation (walkthrough SC-01/SEC-1/AR-02).
  const layerCfg = resolveLayerConfig(root);
  if (layerCfg === undefined) return null;
  if (layerCfg === null) return 2;
  const overrideError = layerBaselineOverrideError(root);
  if (overrideError) {
    console.error(`[gate-6] BLOCK: ${overrideError}`);
    console.error('[gate-6] reason: layer_baseline_override_invalid');
    return 2;
  }
  const checker = firstExisting([path.join(__dirname, 'gate-6-layers.js')]);
  if (!checker) {
    console.error('[gate-6] BLOCK: layer config declared, but gate-6-layers.js was not found beside the runner.');
    console.error('[gate-6] reason: layer_checker_missing');
    return 2;
  }
  let r;
  try {
    r = spawnSync(process.execPath, [checker], {
      cwd: root,
      encoding: 'utf8',
      // Minimal allowlisted child environment: never inherit NODE_OPTIONS or
      // unrelated secrets, and pin the base root to the directory we validated
      // the config against (walkthrough SEC-04).
      env: buildLayerChildEnv(root, layerCfg),
    });
  } catch (err) {
    console.error(`[gate-6] BLOCK: layer checker could not be launched: ${err.message}`);
    return 1;
  }
  if (r.error) {
    console.error(`[gate-6] BLOCK: layer checker failed to run: ${r.error.message}`);
    return 1;
  }
  if (r.stdout) gateReplayStdout(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status === null) return 1;
  return r.status;
}

/**
 * Combine the archlint verdict with the layer-boundary verdict (#1206).
 *
 * A declared layer config that PASSES is a measured architecture result even
 * when archlint itself has no detector for the project's language (exit 4,
 * NOT_CHECKED). The old code returned archCode unconditionally, so a Python
 * repo with 22 verified layers still reported Gate 6 as NOT_CHECKED / partial.
 * Layer failure still blocks; a layer WARN dominates a PASS/NOT_CHECKED.
 */
function combineGateSixVerdict(archCode, layerCode) {
  if (layerCode === null) return archCode;
  if (layerCode === 3) return (archCode === 0 || archCode === GATE_NOT_CHECKED_EXIT) ? 3 : archCode;
  if (layerCode !== 0) return 1;
  return archCode === GATE_NOT_CHECKED_EXIT ? 0 : archCode;
}

/**
 * Dependencies and build output are not project code. A fixture that runs
 * `npm install` before `git add -A` (Cross-Platform CI's first-commit fixture)
 * stages the whole node_modules tree; handing those files to the principles
 * checker made the run exceed its output buffer and exit 2.
 */
const PRINCIPLES_ALWAYS_OUTPUT_SEGMENTS = new Set(['node_modules', '.xp-gate', '.worktrees']);
const PRINCIPLES_ROOT_OUTPUT_SEGMENTS = new Set([
  'dist', 'build', 'target', 'coverage', 'out', '.next', '.nuxt', 'vendor',
]);

function isPrinciplesBuildOutput(rel) {
  const parts = String(rel).replace(/\\/g, '/').split('/');
  // Dependency and tool-state directories are never authored source; other
  // output names only count at the project root so `src/build/foo.ts` is still
  // reviewed rather than silently escaping the gate.
  if (parts.some((part) => PRINCIPLES_ALWAYS_OUTPUT_SEGMENTS.has(part))) return true;
  return PRINCIPLES_ROOT_OUTPUT_SEGMENTS.has(parts[0]);
}

function collectPrinciplesTargets(root, scope) {
  // Only source files the principles engine can analyse: the staged list also
  // carries package.json and .xp-gate/modules symlinks, and handing a directory
  // symlink to principles expands it into the whole engine tree (measured: 61
  // files / 73 findings on a one-file fixture).
  const sourceExts = new Set(LANGUAGE_EXTENSIONS.principles);
  const changed = scope === 'diff'
    ? resolveDiffChangedFiles(root)
    : resolveAllModeChangedFiles(root).split('\n').filter(Boolean);
  return changed
    .filter((f) => fs.existsSync(path.join(root, f)))
    .filter((f) => !isPrinciplesBuildOutput(f))
    .filter((f) => sourceExts.has(path.extname(f).slice(1).toLowerCase()))
    .map((f) => path.join(root, f));
}

const GATE_REGISTRY = {
  '0': {
    preCommitOnly: true,
    reason: 'Requires git-staged context to compare VERSION with package.json files',
  },
  '1': {
    preCommitOnly: true,
    reason: 'Requires language detection from changed files and adapter routing',
  },
  '2': {
    run: (targetPath, opts = {}) => {
      const allScope = !opts || opts.scope !== 'diff';
      const changed = allScope ? null : resolveDiffChangedFiles(targetPath || process.cwd());
      // Docs-only parity with the deleted shell gate-2 entry: a directory-only
      // change has no code to compare (walkthrough AR-03).
      if (changed && changed.length > 0
        && changed.every((f) => /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(f))) {
        setGateSkipDetail('2', 'docs_only_change');
        process.stderr.write('[gate-2] SKIP: docs-only change (no code to compare).\n');
        return GATE_NOT_RUN;
      }
      const jscpdExts = new Set(JSCPD_SCAN_EXTENSIONS);
      const files = allScope
        ? null
        : (changed || []).filter((f) => jscpdExts.has(path.extname(f).slice(1).toLowerCase()));
      if (!allScope && files.length === 0) {
        setGateSkipDetail('2', 'no_changed_files');
        process.stderr.write(
          '[gate-2] SKIP: no changed files in this run (scope: diff) -- nothing to compare.\n',
        );
        return GATE_NOT_RUN;
      }
      const args = buildJscpdArgs({ targetPath, files });
      const outcome = runJscpd(args, targetPath);
      // A run that examined nothing is NOT a pass. Say so with a reason, per the
      // SKIP contract both AGENTS.md files state: "not checked" must never be
      // recordable as "passed". Returning GATE_NOT_RUN is how the rest of this file
      // reports the same condition, so the caller records a skip rather than a
      // verdict it never computed.
      if (outcome === 'no_files') {
        setGateSkipDetail('2', 'jscpd_analysed_no_files');
        process.stderr.write(
          '[gate-2] SKIP: jscpd analysed no files, so "Found 0 clones" is not a verdict. '
          + 'Check --ignore / --format / --pattern, or whether the target holds any '
          + 'source this tool recognises.\n',
        );
        return GATE_NOT_RUN;
      }
      return undefined;
    },
  },
  '3': {
    run: (targetPath, opts) => {
      return runTsGate('gate-3', targetPath, opts);
    },
  },
  '4': {
    run: async (targetPath, opts = {}) => {
      const { principles, getLastPrinciplesSummary } = require('./principles.js');
      const root = targetPath || process.cwd();
      const isDiff = Boolean(opts && opts.scope === 'diff');
      const targets = collectPrinciplesTargets(root, isDiff ? 'diff' : 'all');
      if (targets.length === 0) {
        process.stderr.write(isDiff
          ? '[gate-4] SKIP: no changed files in this run (scope: diff) -- nothing to compare.\n'
          : '[gate-4] SKIP: no tracked source files in this run (scope: all) -- nothing to compare.\n');
        return GATE_NOT_RUN;
      }
      // JSON format so the warning count (which makes PASS-with-warnings
      // distinguishable from PASS in the scenario verdict line) is readable,
      // the same summary the legacy gate-4 counts warnings from.
      const code = await principles([...targets, '--format', 'json']);
      const summary = getLastPrinciplesSummary();
      if (summary && typeof summary.warningCount === 'number' && summary.warningCount > 0) {
        setGateSkipDetail('4', `warnings: ${summary.warningCount}`);
      }
      return code;
    },
  },
  '5': {
    preCommitOnly: true,
    reason: 'Requires language detection and adapter-sourced test execution with coverage reports',
  },
  '6': {
    run: async (targetPath, opts = {}) => {
      const { arch, __internals } = require('./arch.js');
      const root = targetPath || process.cwd();
      // #1189: Rust architecture arm (archunit tests or architecture.yaml
      // rust.checker) ported from the deleted shell gate-6-entry.
      const { runRustArchitectureCheck } = require('./gate-6-rust-arch.js');
      const rustResult = runRustArchitectureCheck(root);
      if (rustResult.messages.length > 0) {
        for (const m of rustResult.messages) process.stderr.write(`${m}\n`);
      }
      if (rustResult.verdict === 'FAIL') {
        setGateSkipDetail('6', `rust: ${rustResult.reason}`);
        return 1;
      }
      if (rustResult.applicable && rustResult.verdict === 'SKIP') {
        setGateSkipDetail('6', `rust: ${rustResult.reason}`);
      }
      // #1210: an .architecture-skip exemption is a SKIP, never a PASS. arch.js
      // returned 0 for it, so the gate counted as passed and the report said
      // "1 passed / 1 total" while no architecture check ran.
      const architectureConfigs = ['.archlint.yaml', 'architecture.yaml', '.architecturerc'];
      const hasArchitectureConfig = architectureConfigs.some((name) => fs.existsSync(path.join(root, name)));
      if (!hasArchitectureConfig && fs.existsSync(path.join(root, '.architecture-skip'))) {
        console.warn('[gate-6] SKIP: architecture config missing but .architecture-skip present (architecture_skip_exemption)');
        setGateSkipDetail('6', 'architecture_skip_exemption');
        return GATE_NOT_RUN;
      }
      let archCode;
      if (opts && opts.scope === 'diff') {
        const ref = __internals.stagedSnapshotRef(root);
        if (!ref) {
          console.error('[gate-6] SKIP: could not create a staged snapshot for incremental architecture check');
          return GATE_NOT_RUN;
        }
        archCode = await arch(['--current-ref', ref], root);
      } else {
        archCode = await arch([], root);
      }
      // #686/#728: archlint's own layer_violation detector is a measured no-op,
      // so a layer config is enforced by githooks/gate-6-layers.sh (the same
      // checker gate-6-entry.sh runs in the hook). Without this the scenario
      // path reported layer violations clean while the commit was blocked.
      const layerCode = runLayerChecker(root);
      return combineGateSixVerdict(archCode, layerCode);
    },
  },
  '7': {
    run: (targetPath, opts) => {
      return runTsGate('gate-7', targetPath, opts);
    },
  },
  '8': {
    run: (targetPath, opts) => {
      return runTsGate('gate-8', targetPath, opts);
    },
  },
  // Numbering follows the HOOK, which is where gates actually execute (#677).
  // These two were swapped here: the CLI called 9 "SAST" and 10 "Build Integrity"
  // while the hook runs 9=Build integrity and 10=Semgrep SAST. A user reading
  // "❌ BLOCKED - Gate 9: Build integrity check failed" in their commit output and
  // then running `xp-gate check --gates 9` got semgrep -- a different gate, reported
  // green. The hook is the majority implementation and the one the error message
  // names, so its numbering wins.
  '9': {
    preCommitOnly: true,
    reason: 'Build integrity checks require language detection and build tool context',
  },
  '10': {
    run: (targetPath, opts) => {
      return runTsGate('gate-9', targetPath, opts);
    },
  },
  '11': {
    preCommitOnly: true,
    reason: 'Requires sprint state (.sprint-state/) and git branch context',
  },
  // Gates 12 and 13 block commits in the hook but were absent here entirely, so
  // `xp-gate check --gates 12` answered "Unknown gate(s)" for a gate that had just
  // blocked the user (#677). Registered with an explicit reason rather than
  // pretending to re-implement them: both need the staged-diff and per-language
  // build context the hook assembles, and a half-correct reimplementation that
  // answered PASS would be worse than saying so.
  '12': {
    preCommitOnly: true,
    reason: 'File hygiene inspects the staged diff, which only exists inside the hook',
  },
  '12b': {
    preCommitOnly: true,
    reason: 'Mirror parity compares the staged pair of files against their canonical copies',
  },
  '12c': {
    preCommitOnly: true,
    reason: 'Probe discipline scans hook sources in the staged change set',
  },
  '13': {
    preCommitOnly: true,
    reason: 'Compiler strictness needs the changed-file set and a discovered toolchain',
  },
  'python-health': {
    name: 'Python Environment Health',
    description: 'Comprehensive Python environment diagnostics',
    aliases: ['python-health', 'py-health'],
    run: (targetPath, opts) => {
      return runTsGate('python-health', targetPath, opts);
    },
  },
  'test-layers': {
    name: 'Test Layer Analytics',
    description: 'Report test distribution across unit/integration/e2e layers',
    aliases: ['test-layers', 'layers', 'test-analytics'],
    run: (targetPath, opts) => {
      return runTsGate('test-layers', targetPath, opts);
    },
  },
  'pbt': {
    name: 'Property-Based Testing Detection',
    description: 'Detect PBT framework usage and report coverage',
    aliases: ['pbt', 'pbt-detect', 'property-based-testing'],
    run: (targetPath, opts) => {
      return runTsGate('pbt-detect', targetPath, opts);
    },
  },
  'archstd': {
    name: 'Architecture Standard',
    description: 'GitOps configuration repository check against the architecture standard',
    aliases: ['archstd', 'arch-std'],
    run: (targetPath) => require('./archstd-gate.js').run(targetPath),
  },
  // Pre-push gate descriptors (three-layer model / scenario runner).
  //
  // They have no standalone CLI subcommand: their bodies live in
  // githooks/gate-entries/gate-<KEY>-entry.sh (S6: moved out of githooks/pre-push).
  // Registering them here means a scenario entry (e.g. `mutation`) resolves through
  // the normal runner path instead of becoming `no gate for check ...`. The
  // scenario runner runs the gate entry through the gate-entry runner; only a
  // push-only gate without an entry body still reports "did not run".
  // `prePushOnly: true` marks them so the capability report keeps reporting them
  // as push-only.
  'M': {
    prePushOnly: true,
  },
  'ML': {
    prePushOnly: true,
  },
  'UI': {
    prePushOnly: true,
  },
  'MW': {
    prePushOnly: true,
  },
  'S': {
    prePushOnly: true,
  },
  'MP': {
    prePushOnly: true,
  },
};

// Hook membership flags are derived from the Single Manifest row's `hook`
// column and whether a direct handler exists; the literal flags above are
// documentation and are normalized here so the manifest stays authoritative.
const ROW_BY_NUMBER = new Map(
  GATE_MANIFEST.legacy.registryRows.map((row) => [String(row.number), row]),
);
for (const [id, info] of Object.entries(GATE_REGISTRY)) {
  const row = ROW_BY_NUMBER.get(String(id));
  if (!row) continue;
  info.prePushOnly = row.hook === 'pre-push';
  info.preCommitOnly = row.hook === 'pre-commit' && typeof info.run !== 'function';
  // Display name, description and aliases come from the manifest gate the row
  // is bound to; the literal values above are documentation/fallbacks.
  const primaryGate = (row.gates || []).map((gateId) => GATE_MANIFEST.gates[gateId]).find(Boolean);
  if (primaryGate) {
    info.name = primaryGate.displayName;
    if (typeof primaryGate.description === 'string') info.description = primaryGate.description;
    if (Array.isArray(primaryGate.aliases)) info.aliases = [...primaryGate.aliases];
  }
}

// Reverse-lookup: alias → gate ID (built once at module load)
const ALIAS_MAP = {};
(function buildAliasMap() {
  for (const [id, info] of Object.entries(GATE_REGISTRY)) {
    const aliases = Array.isArray(info.aliases) ? info.aliases : [];
    for (const alias of aliases) {
      ALIAS_MAP[String(alias).toLowerCase()] = id;
    }
  }
  // G-* compatibility aliases (design §4.3): one version cycle of overlap.
  for (const [gateId, legacyId] of Object.entries(buildGateAliasMap())) {
    if (!GATE_REGISTRY[legacyId]) continue;
    ALIAS_MAP[gateId] = legacyId;
    const appended = gateId.toUpperCase();
    if (Array.isArray(GATE_REGISTRY[legacyId].aliases)
      && !GATE_REGISTRY[legacyId].aliases.includes(appended)) {
      GATE_REGISTRY[legacyId].aliases.push(appended);
    }
  }
})();

/**
 * Resolve a gate alias (name or number string) to its canonical gate ID.
 * Returns null if no match.
 */
function resolveAlias(maybeAlias) {
  if (maybeAlias == null) return null;
  const key = String(maybeAlias).toLowerCase();
  // Direct numeric ID lookup
  if (GATE_REGISTRY[key]) return key;
  // Alias lookup
  if (ALIAS_MAP[key]) return ALIAS_MAP[key];
  // #970 S6: the registry's own semantic name. `tests-coverage` is what the
  // summary prints and what a reader will type; resolving it makes the printed
  // name usable as input, so `check 5` and `check tests-coverage` agree.
  //
  // Read from the registry rather than restating the names in ALIAS_MAP: a second
  // list is a second answer, and the registry is what `gate-capability` and the
  // hook side already treat as authoritative.
  const byName = semanticNameIndex();
  return byName[key] || null;
}

/**
 * Lower-cased registry name -> gate id, built once and cached.
 *
 * @returns {Record<string, string>}
 */
let SEMANTIC_NAME_INDEX;
function semanticNameIndex() {
  if (SEMANTIC_NAME_INDEX) return SEMANTIC_NAME_INDEX;
  const index = {};
  try {
    const { parseRegistry, loadRegistry } = require('./gate-identity.js');
    for (const row of parseRegistry(loadRegistry().text)) {
      // The CLI registry keys gates by number; skip hook-only rows whose number is
      // not something `check` can run.
      if (GATE_REGISTRY[String(row.number)]) index[row.name.toLowerCase()] = String(row.number);
    }
  } catch {
    // No registry available (partial install): fall back to aliases only.
  }
  SEMANTIC_NAME_INDEX = index;
  return index;
}

/**
 * Get all aliases for a given gate ID, or empty array.
 */
function getAliases(gateId) {
  const info = GATE_REGISTRY[String(gateId)];
  return info && Array.isArray(info.aliases) ? info.aliases : [];
}

/**
 * The duplicate-scan ignore set for a project that has no jscpd.conf.json.
 *
 * jscpd 4.x takes --ignore as a GLOB (star-star/node_modules/star-star), not a
 * first version of this function copied the regex from githooks/lib/jscpd-run.sh
 * and passed it straight through, which silently matched nothing: measured on a
 * fixture whose .xp-gate/reports copy was byte-identical to a source file,
 * --ignore with the regex reported 3 clones (copy included) while a glob form
 * reported 2 (copy excluded). A gate that prints an ignore flag and ignores
 * nothing is worse than one with no flag.
 *
 * Written without literal star-slash sequences on purpose: inside a block
 * comment a glob like star-star/name/star-star closes the comment early and the
 * rest of the file is parsed as code (measured: "node_modules is not defined" at
 * module load).
 *
 * The directory list is kept here in glob form on purpose: the bash side uses a
 * regex for a different consumer (its own file-list filter), so the two are not
 * interchangeable and must not be copy-pasted between each other. The names,
 * though, are the same set.
 */
function jscpdDefaultIgnorePatterns() {
  return [
    '**/node_modules/**',
    '**/dist/**',
    '**/build/**',
    '**/target/**',
    '**/coverage/**',
    '**/out/**',
    '**/.next/**',
    '**/.nuxt/**',
    '**/vendor/**',
    '**/.xp-gate/**',
    // The build mirror. Byte-identical to githooks/, plugins/ and skills/ by
    // construction, so `jscpd` comparing it to them reports the mirror as
    // duplicated code -- 28 s per run and a FAIL nobody can act on (measured
    // 2026-11-24). Mirror drift has its own gate (12b).
    '**/src/npm-package/**',
    '**/*.log',
    '**/*.txt',
    '**/*.yaml',
    '**/*.yml',
    '**/*.md',
  ].join(',');
}

/**
 * Resolve jscpd's JS entry point without assuming a filename.
 *
 * Two defects are fixed here at once (#853):
 *
 * 1. **Doubled `node_modules`.** Roots were probed as
 *    `path.join(root, 'node_modules', 'jscpd', ...)`, but a global npm prefix
 *    already ends in `node_modules`, so the probe became
 *    `<prefix>/node_modules/node_modules/jscpd`. `hasNodeModules()` decides per
 *    root whether to append the segment.
 *
 * 2. **Hardcoded `bin/jscpd`.** jscpd 5.x declares its entry as
 *    `{"jscpd": "./run-jscpd.js"}` and ships no `bin/jscpd` at all. The bin field
 *    is now read from the installed package.json, so an upstream rename cannot
 *    silently disable the gate again -- which is precisely how 5.x broke it.
 *
 * @param {{searchRoots?: Array<string|undefined>}} [opts]
 * @returns {string|null} absolute path to jscpd's JS entry, or null when absent
 */
function findJscpdEntry(opts = {}) {
  const roots = (opts.searchRoots || []).filter((r) => typeof r === 'string' && r.length > 0);
  for (const root of roots) {
    const candidate = jscpdEntryUnder(root);
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Look for an installed jscpd beneath one root, treating the root as either a
 * project directory (whose `node_modules` we must enter) or a node_modules
 * directory already.
 *
 * @param {string} root
 * @returns {string|null}
 */
function jscpdEntryUnder(root) {
  const bases = [path.join(root, 'node_modules')];
  // A global npm prefix (`<...>/npm/node_modules`) is itself a node_modules dir.
  if (path.basename(path.resolve(root)) === 'node_modules') bases.unshift(root);
  // POSIX global installs put packages in `<prefix>/lib/node_modules`, while
  // `path.dirname(process.execPath)` is `<prefix>/bin`. Without this, #853's fix
  // would work on Windows and leave the same bug on every Linux/macOS install.
  bases.push(path.join(root, 'lib', 'node_modules'));
  for (const base of bases) {
    const entry = jscpdEntryIn(path.join(base, 'jscpd'));
    if (entry) return entry;
  }
  return null;
}

/**
 * Read `package.json`'s bin field from `packageDir` and return the entry that
 * actually exists on disk, or null when the package is absent or half-written.
 *
 * @param {string} packageDir
 * @returns {string|null}
 */
function jscpdEntryIn(packageDir) {
  const pkgJson = path.join(packageDir, 'package.json');
  let bin;
  try {
    bin = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).bin;
  } catch {
    // No package.json, unreadable, or invalid JSON: not an installed package.
    return null;
  }
  const rel = typeof bin === 'string' ? bin : bin && (bin.jscpd || Object.values(bin)[0]);
  if (!rel) return null;
  const entry = path.join(packageDir, rel);
  return fs.existsSync(entry) ? entry : null;
}

/**
 * Default duplicate-ratio ceiling for Gate 2.
 *
 * Must match the `code-duplication` principle rule's threshold. Two gates judging
 * "how much duplication is too much" with different numbers teach the user that
 * the gates disagree, and a user who sees Gate 4 fail while Gate 2 passes
 * concludes the gates are unreliable.
 */
const JSCPD_THRESHOLD = 15;

/**
 * Build the jscpd argv for Gate 2.
 *
 * Extracted from the gate's `run` so the threshold decision is testable without
 * spawning jscpd. The threshold is the part that was missing: jscpd returns 0
 * regardless of findings when no `--threshold` is given, so forwarding its exit
 * code made Gate 2 unconditionally pass. Measured on a fixture with 66.7%
 * duplication: `jscpd .` exit 0, `jscpd . --threshold 5` exit 1.
 *
 * @param {{targetPath?: string}} opts
 * @returns {string[]}
 */
function resolveJscpdScanTargets(opts, targetPath) {
  // Incremental runs pass the change-set files (design §4.4: pre-commit is
  // diff-scoped). An empty list must never fall back to scanning the whole
  // tree -- the handler turns that into an honest SKIP instead.
  if (Array.isArray(opts.files) && opts.files.length > 0) return [...opts.files];
  // jscpd 4.x does not apply its glob ignore rules to an ABSOLUTE scan path;
  // '.' with cwd = target keeps both the ignore rules and discovery working.
  return [!targetPath || path.resolve(targetPath) === path.resolve(process.cwd()) ? '.' : targetPath];
}

function buildJscpdArgs(opts = {}) {
  const targetPath = opts.targetPath;
  const jscpdConfig = findJscpdConfig(targetPath);
  const args = resolveJscpdScanTargets(opts, targetPath);
  // A config is passed only when jscpd can actually parse it. Measured on
  // jscpd 5.4.3: `--config <corrupt>` exits 1 with "key must be a string at line 1
  // column 3", which the gate forwards as a verdict -- so a typo in the project's
  // config would be reported as "duplicate code found". An unreadable config is
  // treated as absent, and the default threshold still applies.
  const parsedConfig = jscpdConfig ? readJscpdConfig(jscpdConfig) : null;
  if (parsedConfig) {
    args.push('--config', jscpdConfig);
    // A config that declares its own `threshold` owns the decision. Passing ours
    // as well would override the project's number -- the same config-vs-CLI
    // conflict that already cost the ignore list its entries.
    if (!isFiniteNumber(parsedConfig.threshold)) args.push('--threshold', String(JSCPD_THRESHOLD));
    return args;
  }
  if (jscpdConfig) {
    // The config exists but cannot be used. Saying so is not optional: silently
    // dropping the project's ignore/min-tokens rules changes what gets scanned,
    // and the operator would have no way to tell that from a real result. The
    // gate still runs (fail-open on the config, fail-closed on the threshold).
    process.stderr.write(
      `[gate-2] ignoring unreadable jscpd config ${jscpdConfig}; `
      + `using the built-in ignore set and --threshold ${JSCPD_THRESHOLD}\n`,
    );
  }
  // The ignore set is passed ONLY when the project has no config of its own.
  //
  // jscpd's --ignore is a REGEX while jscpd.conf.json's ignore is GLOB. Passing
  // both does not merge them -- the CLI value replaces the config's list, so the
  // scan lost "**/node_modules/**" and "**/.worktrees/**" and started walking
  // .worktrees/sprint-*/plugins/opencode/node_modules (measured: 300 s timeout,
  // down from 49 s, with the run still failing). The config is authoritative
  // when it exists; the built-in set is a fallback for projects without one.
  const ignore = jscpdDefaultIgnorePatterns();
  if (ignore) args.push('--ignore', ignore);
  args.push('--threshold', String(JSCPD_THRESHOLD));
  return args;
}

/**
 * Parse a jscpd config file.
 *
 * @param {string} configPath
 * @returns {object|null} the parsed object, or null when unreadable or invalid
 */
function readJscpdConfig(configPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The npm global prefixes worth probing for an installed tool.
 *
 * Built conditionally because `path.join('', 'npm')` yields the RELATIVE path
 * `npm`, which `findJscpdEntry` would then resolve against the current directory:
 * an unset APPDATA/HOME would silently point the search at `./npm` and
 * `./.npm-global`. A candidate is only included when its base variable exists.
 *
 * @param {{binDir: string, appData?: string, home?: string}} env
 * @returns {string[]} absolute prefixes, most likely first
 */
function buildGlobalPrefixes(env) {
  const prefixes = [env.binDir];
  // A POSIX global prefix puts the binary in <prefix>/bin, so its parent is the
  // prefix packages hang off. Walking up avoids hardcoding "/usr".
  if (env.binDir) prefixes.push(path.dirname(env.binDir));
  if (env.appData) prefixes.push(path.join(env.appData, 'npm'));
  if (env.home) prefixes.push(path.join(env.home, '.npm-global'));
  // Only absolute results are usable as prefixes.
  return prefixes.filter((p) => typeof p === 'string' && p.length > 0 && path.isAbsolute(p));
}

/**
 * What a finished jscpd run tells us, as one of four values.
 *
 * `no_files` is the one that did not exist before #855, and it is the reason this
 * function exists at all. jscpd answers "Found 0 clones" for a run that examined
 * nothing and for a run that examined the change set and found it clean -- the two
 * are only the same statement if something was actually read. It says so itself, on
 * the stream, and exits 0 anyway:
 *
 *   Warning: jscpd analyzed no files: check the paths and the --format, --ignore
 *   and --pattern filters
 *   Found 0 clones.
 *
 * Measured on a fixture below jscpd's min-tokens floor: `xp-gate check 2` printed
 * "No duplicates found.", a table with `Files analyzed: 0`, and exited 0. A gate
 * that examined nothing was indistinguishable from a passing one.
 *
 * "error" is wrong here (jscpd did not fail), "clean" is wrong (nothing was read),
 * and "duplicates" is wrong. Hence a fourth value.
 *
 * The shell hook has classified this way since gate-2-no-files.test.bats landed
 * (`classify_jscpd_run` in githooks/lib/jscpd-run.sh); the CLI path had no
 * equivalent, which is how #855 survived its fix.
 *
 * @param {number|null} exitCode jscpd's exit status
 * @param {string} output the combined stdout+stderr
 * @returns {'error'|'no_files'|'duplicates'|'clean'}
 */
function classifyJscpdRun(exitCode, output) {
  const text = typeof output === 'string' ? output : '';
  // A failed run is the more specific fact, so it is checked first: reporting it as
  // no_files would hide a genuine tool failure behind a plausible excuse.
  if (typeof exitCode !== 'number' || exitCode !== 0) return 'error';

  const clones = text.match(/Found (\d+) (?:clones?|duplicates?)/i);
  if (clones) {
    // A clone count above zero is a finding whatever else the run said.
    if (Number.parseInt(clones[1], 10) > 0) return 'duplicates';
    // Zero clones is a verdict only when files were read.
    if (/analyzed no files/i.test(text)) return 'no_files';
    // jscpd 4 prints an ASCII table; jscpd 5 prints a box-drawing one (│).
    // Both report "Total: │ 0 │" for a scan that read nothing, so accept either
    // separator — otherwise a version that omits the warning line is read as clean.
    const scanned = text.match(/(?:\||│)\s*Total:\s*(?:\||│)\s*(\d+)\s*(?:\||│)/i);
    if (scanned && Number.parseInt(scanned[1], 10) === 0) return 'no_files';
    return 'clean';
  }

  // No clone line at all. A report with any content other than a bare timing is
  // still treated as a scan that happened -- turning every unfamiliar future jscpd
  // format into a SKIP would disable the gate for everyone.
  const meaningful = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^time:\s/i.test(line))
    // jscpd 4.3 prints an advertisement block after the timing line even when
    // it analysed nothing; treating those banners as evidence of a scan made
    // "0 files" look clean (CI caught it on the #960 meta-gate fixture).
    .filter((line) => !/auto-refactor with ai|support jscpd project|npx skills add|opencollective\.com|gangsta\.page/i.test(line));
  if (meaningful.length === 0) return 'no_files';
  return 'clean';
}

/**
 * Build the ordered list of ways to invoke jscpd, given where it was found.
 *
 * WHY A RESOLVED ENTRY COMES FIRST: invoking the package's real JS entry through
 * `node` avoids a shell entirely, and a shell is what has broken this twice --
 *   execFileSync with shell:true  -> the ignore pattern's `|` became a pipe, the
 *     child died with "'dist' is not recognized ...", and `check 2` still exited 0,
 *     so a crashed gate read as a fast clean pass;
 *   execFileSync without shell    -> EINVAL on jscpd.cmd (a .cmd needs a shell) and
 *     ENOENT on the extensionless jscpd (a shell script).
 *
 * WHY THE FALLBACKS EXIST: a global jscpd can be on PATH while `npx` reports
 * ENOENT when no local node_modules exists -- a tool that IS installed reported as
 * missing. The bare-name attempt covers PATH; `npx --no-install` covers a global
 * npm prefix not on PATH. Neither installs anything.
 *
 * @param {string|undefined} entry resolved jscpd entry point
 * @param {string[]} args
 * @returns {Array<[string, string[]]>}
 */
function buildJscpdAttempts(entry, args) {
  if (entry) return [[process.execPath, [entry, ...args]]];
  return [
    [process.platform === 'win32' ? 'jscpd.cmd' : 'jscpd', args],
    ['jscpd', args],
    ['npx', ['--no-install', 'jscpd', ...args]],
  ];
}

/**
 * Try each invocation until one exits 0, replaying whatever it said.
 *
 * The stream is CAPTURED and replayed rather than inherited, because the verdict
 * depends on what jscpd said. With `stdio: 'inherit'` the output went straight to
 * the terminal, so the gate could not tell a clean scan from one that examined
 * nothing (#855). Replaying it immediately keeps the operator's view identical.
 *
 * @param {Function} spawn
 * @param {Array<[string, string[]]>} attempts
 * @param {string|undefined} targetPath
 * @returns {string} the jscpd verdict
 */
function executeJscpdAttempts(spawn, attempts, targetPath) {
  let lastErr = null;
  for (const [cmd, cmdArgs] of attempts) {
    try {
      const result = spawn(cmd, cmdArgs, {
        cwd: targetPath || process.cwd(),
        encoding: 'utf8',
        maxBuffer: JSCPD_MAX_OUTPUT_BYTES,
      });
      if (result.stdout) gateReplayStdout(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.error) throw result.error;
      const outcome = classifyJscpdRun(result.status, `${result.stdout || ''}\n${result.stderr || ''}`);
      if (result.status === 0) return outcome;
      lastErr = new Error(`jscpd exited ${result.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('jscpd not available');
}

/**
 * Run jscpd and return its verdict.
 *
 * `spawn` and `findEntry` are injectable: the real ones launch a child process and
 * walk the install trees, so the fallback chain -- the interesting part, since
 * each attempt covers a different install shape -- was reachable only by having
 * jscpd installed.
 *
 * Global install roots are passed as PREFIXES, not as `.../node_modules` paths: a
 * global npm prefix already contains `node_modules`. Treating the two alike is
 * #853 -- the old code appended `node_modules/jscpd/bin/jscpd` to an
 * already-`node_modules`-terminated root, probing a path that can never exist, so
 * every lookup fell through to `npx`.
 *
 * @param {string[]} args
 * @param {string|undefined} targetPath
 * @param {{spawn?: Function, findEntry?: Function}} [options]
 * @returns {string}
 */
function runJscpd(args, targetPath, options = {}) {
  const spawn = options.spawn || spawnSync;
  const findEntry = options.findEntry || findJscpdEntry;

  const globalPrefixes = buildGlobalPrefixes({
    binDir: path.dirname(process.execPath),
    appData: process.env.APPDATA,
    home: process.env.USERPROFILE || process.env.HOME,
  });
  const entry = findEntry({ searchRoots: [targetPath, process.cwd(), ...globalPrefixes] });
  return executeJscpdAttempts(spawn, buildJscpdAttempts(entry, args), targetPath);
}

function findConfig(basePath, fileName) {
  const candidates = [
    path.join(basePath || '.', fileName),
    path.join(process.cwd(), fileName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Config filenames jscpd itself reads, in the order it prefers them.
 *
 * Only `jscpd.conf.json` used to be looked for. Measured on jscpd 5.4.3 against a
 * fixture at 66.7% duplication, a project setting `{"threshold": 90}` in
 * `.jscpd.json`:
 *   `jscpd .`                      -> exit 0 (project's 90 respected)
 *   `jscpd . --threshold 15`       -> exit 1 (our CLI value overrode it)
 * So a project that declared its own threshold in `.jscpd.json` had the gate
 * impose 15 instead -- taking the decision away from the project that made it.
 * `.jscpdrc` is NOT read by jscpd (verified: still exit 0), so it is excluded
 * rather than pretended to work.
 */
const JSCPD_CONFIG_FILENAMES = ['jscpd.conf.json', '.jscpd.json'];

/**
 * Locate a jscpd config the tool will actually honour.
 *
 * Discovery follows ONE root, chosen by whether the caller named a target:
 *
 *  - An explicit target means that target: its config decides. Falling back to the
 *    working directory would let `xp-gate check 2 /other/repo` judge that repo by
 *    THIS repo's ignore list and threshold. Measured before this rule existed:
 *    with only this repo holding a jscpd.conf.json, a target with no config of its
 *    own still received `--config <this repo>/jscpd.conf.json`.
 *  - No target means the working directory, which is the tree the scan covers.
 *
 * Every supported filename is tried in the chosen root before giving up; trying
 * one name across both roots first let a `jscpd.conf.json` in the cwd shadow a
 * `.jscpd.json` in the project being checked.
 *
 * @param {string} [basePath] the explicit target, if the caller gave one
 * @returns {string|null}
 */
function findJscpdConfig(basePath) {
  const root = basePath || process.cwd();
  for (const name of JSCPD_CONFIG_FILENAMES) {
    const candidate = path.join(root, name);
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}

/**
 * True only for an existing REGULAR FILE.
 *
 * `fs.existsSync` is also true for a directory, and a directory named
 * `.jscpd.json` would be handed to jscpd as `--config <dir>`, failing the gate for
 * a reason unrelated to duplication.
 *
 * @param {string} candidate
 * @returns {boolean}
 */
function isRegularFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The basename of the first `gate-<num>-*.sh` in a directory, or null.
 *
 * A missing directory is the normal case -- most projects have no
 * `githooks/gates/` -- so it returns null rather than throwing.
 *
 * @param {string} dir directory to list
 * @param {string} gateNum gate number as a string
 * @returns {string|null}
 */
function matchGateFileIn(dir, gateNum) {
  try {
    if (!fs.existsSync(dir)) return null;
    return fs.readdirSync(dir).find(f => f.startsWith(`gate-${gateNum}-`) && f.endsWith('.sh')) || null;
  } catch {
    return null;
  }
}

/**
 * Locate the bash script that implements a gate, for the TS-less fallback path.
 *
 * Candidate order:
 *   1. `<cwd>/githooks/gates/gate-<n>-*.sh` -- a consumer's OWN gate scripts. The
 *      hyphenated name is what lets a project keep several variants of one gate
 *      (`gate-9-public-fallback.sh`), which the flat `gate-<n>.sh` name cannot
 *      express. `xp-gate init` does not create this directory and the npm package
 *      does not ship it, so in a stock project it simply never matches. It is
 *      still a supported extension point, pinned by the REQ-standalone-gates-05
 *      and -06 tests in lib/__tests__/gate-runner.test.js.
 *   2. `<cwd>/githooks/gate-<n>.sh` -- the flat copy `xp-gate init` installs.
 *   3. `~/.config/xp-gate/adapters/gate-<n>.sh` -- the global install.
 *
 * NOTE: this repository's own `githooks/gates/` was a different thing entirely --
 * five drifted copies of the canonical gates that only ever matched inside this
 * checkout, shadowing `githooks/gate-N.sh` (36 lines apart for gate-9, still
 * carrying the GATE_10_STATUS artifact from #532). Those were deleted; the
 * lookup path above was not, because consumer projects legitimately use it.
 *
 * @param {string} gateNum gate number as a string
 * @param {string} cwd project root to search
 * @returns {string|null}
 */
function resolveGateScript(gateNum, cwd = process.cwd()) {
  const gatesDir = path.join(cwd, 'githooks', 'gates');
  const flexible = matchGateFileIn(gatesDir, gateNum);
  if (flexible) return path.join(gatesDir, flexible);

  const projectScript = path.join(cwd, 'githooks', `gate-${gateNum}.sh`);
  if (fs.existsSync(projectScript)) return projectScript;

  // Check global install
  const globalDir = path.join(os.homedir(), '.config', 'xp-gate', 'adapters');
  const globalScript = path.join(globalDir, `gate-${gateNum}.sh`);
  if (fs.existsSync(globalScript)) return globalScript;

  return null;
}

function getGateInfo(gateId) {
  return GATE_REGISTRY[String(gateId)] || null;
}

/**
 * Split the mixed `preCommitOnly` flag into the two facts it conflates (S6):
 *   - `hasHandler`: a direct CLI handler exists (`run` function) — the gate can
 *     be invoked standalone by `runGate`;
 *   - `needsHookContext`: no direct handler (the `preCommitOnly` flag) — its
 *     body lives in the hook entries and must run via `runBashGate`.
 * Scenario/CLI callers should ask those two questions instead of reading the
 * flag, so hook membership (registry `hook` column) and invocation mode are not
 * conflated.
 */
function describeGateInvocation(gateId) {
  const info = GATE_REGISTRY[String(gateId)];
  if (!info) return null;
  return {
    id: String(gateId),
    hasHandler: typeof info.run === 'function',
    needsHookContext: Boolean(info.preCommitOnly),
    prePushOnly: Boolean(info.prePushOnly),
  };
}

function getAllGates() {
  return Object.entries(GATE_REGISTRY).map(([id, info]) => ({
    id,
    name: info.name,
    description: info.description,
    aliases: Array.isArray(info.aliases) ? info.aliases : [],
    preCommitOnly: info.preCommitOnly || false,
    prePushOnly: info.prePushOnly || false,
    reason: info.reason || null,
  }));
}

/**
 * Report a gate that only runs during `git commit`, and return the sentinel.
 *
 * #778: returns GATE_NOT_RUN, NOT 0. The inline version of this branch used to
 * `return 0` while the branch 340 lines above returns GATE_NOT_RUN for the same
 * meaning ("nothing ran"). bin/xp-gate.js maps the sentinel to exit 2 precisely
 * so a gate that never executed cannot exit like a gate that ran clean -- and
 * that branch walked straight past the guarantee for seven of the fourteen
 * pre-commit gates. One file, two opposite answers to one question.
 *
 * Callers that legitimately treat "not run" as success (check.js, for a gate
 * with nothing to analyse) already coerce the sentinel explicitly; making the
 * coercion visible at each call site is the point, not an inconvenience.
 */
/**
 * Run a gate whose body lives in `githooks/gate-entries/gate-<id>-entry.sh`.
 *
 * Nine gates were unreachable from the CLI: `0 1 5 9 11 12 12b 12c 13`. Each was
 * registered `preCommitOnly` with the reason "needs the changed-file set, which
 * exists only during git commit" -- and that is still true of the HOOK path,
 * where `runGate` refuses them by design.
 *
 * #970 S2 removed the obstacle: the change set is built by lib/gate-context.sh,
 * which any process can call. What was missing is this caller -- nothing outside
 * the hook could reach a gate body at all.
 *
 * The body is sourced and invoked by githooks/lib/gate-entry-runner.sh, which
 * also supplies the five preamble helpers the hook defines (gate_start_ms,
 * gate_enabled, gate_selection_active, record_gate_audit,
 * any_changed_files_match). Its exit code IS the verdict.
 *
 * @param {string} gateId gate number or key (e.g. '1', '12b')
 * @param {string} targetPath project directory
 * @returns {number} 0 on pass, non-zero on failure, GATE_NOT_RUN when no body exists
 */
/** Build the env for a bash gate run (context-ready, scope, GATE_DIR). */
function buildBashGateEnv(runner, allMode, allModeFile) {
  // AC-970-18: context is built ONCE per --all run; later gates inherit the env
  // flag and short-circuit. XP_STAGED_ACM carries the whole tree under --all so
  // preCommitOnly gates see files, not an empty diff.
  const contextReady = process.env.XP_GATE_CONTEXT_READY === '1';
  const scopeEnv = allMode
    ? { XP_GATE_SCOPE: 'all', XP_STAGED_ACM_FILE: allModeFile || '' }
    : {};
  // #984: gate-13 resolves its adapter via $GATE_DIR, so point it at the hooks root
  // that holds this runner (otherwise it PASSES on commit but SKIPs under --all).
  const hooksRoot = path.dirname(path.dirname(runner));
  // AUDIT_SCRIPT_DIR is what the gate bodies use to find sibling libs (gate-1's
  // typecheck.sh, gate-3's Measure-PowerShellComplexity.ps1); the hook preamble
  // sets it, the scenario path must too or those arms silently skip.
  const env = { ...process.env, GATE_DIR: hooksRoot, AUDIT_SCRIPT_DIR: hooksRoot, ...scopeEnv, ...(contextReady ? { XP_GATE_CONTEXT_READY: '1' } : {}) };
  if (allMode) {
    // Never put a large file list in the environment: Linux rejects an
    // argv/env entry above ~128 KiB with E2BIG (measured: 172 KB / 3095 files).
    // Consumers read XP_STAGED_ACM_FILE instead.
    delete env.XP_STAGED_ACM;
    for (const letter of ['A', 'D', 'M']) delete env[`XP_GATE_STAGED_${letter}`];
  }
  return env;
}

/**
 * The source-checkout runner, only when the package really is the repository's
 * `src/npm-package` directory. A fixed depth from `__dirname` alone is not a
 * trust anchor: an installed package at `<target>/node_modules/xp-gate/lib`
 * would make `../../../githooks` resolve to the CHECKED PROJECT's githooks.
 */
function sourceCheckoutRunner(packageRoot) {
  if (path.basename(packageRoot) !== 'npm-package' || path.basename(path.dirname(packageRoot)) !== 'src') {
    return null;
  }
  return path.resolve(packageRoot, '..', '..', 'githooks', 'lib', 'gate-entry-runner.sh');
}

/**
 * Locate the bash gate entry runner.
 *
 * Trusted toolchain copies come first: the generated package mirror, the
 * source checkout this module belongs to, then the user's install. The target
 * project's `githooks/` is deliberately NOT a candidate: a repository being
 * checked is untrusted input, and sourcing its runner would let it execute
 * arbitrary shell or forge gate verdicts before the installed toolchain runs.
 * This is the same trust-boundary rule `runLayerChecker` applies to the layer
 * checker (walkthrough SC-01/SEC-1/AR-02).
 */
function resolveGateEntryRunner(packageRoot = path.resolve(__dirname, '..')) {
  const candidates = [path.join(packageRoot, 'hooks', 'lib', 'gate-entry-runner.sh')];
  const devRunner = sourceCheckoutRunner(packageRoot);
  if (devRunner) candidates.push(devRunner);
  candidates.push(path.join(os.homedir(), '.config', 'xp-gate', 'hooks', 'lib', 'gate-entry-runner.sh'));
  return firstExisting(candidates);
}

/** Why a bash gate produced no exit status, or '' when it did. */
function describeBashSpawnFailure(gateId, ret) {
  if (ret.error) {
    return `❌ Gate ${gateId}: could not start bash gate (${ret.error.message || ret.error.code || String(ret.error)})`;
  }
  if (ret.status === null) {
    return `❌ Gate ${gateId}: bash gate did not exit (signal ${ret.signal || 'unknown'})`;
  }
  return '';
}

function runBashGate(gateId, targetPath, opts = {}) {
  const cwd = targetPath ? path.resolve(targetPath) : process.cwd();
  // Scope, same contract as the TS gate path (`runGate` / `runGateAdapter`):
  // 'all' is the whole tracked tree, so a gate body under `check --all` does
  // not read an empty staged diff; 'diff' is the ordinary pre-commit index.
  const allMode = opts.scope === 'all';
  const runner = resolveGateEntryRunner();
  if (!runner) {
    console.error(`❌ Gate ${gateId}: gate-entry-runner.sh not found (install is incomplete)`);
    return GATE_ERROR_EXIT;
  }
  const bashCommand = resolveBashForGates();
  if (!bashCommand) {
    console.error('❌ This gate requires bash to run shell scripts.');
    return GATE_ERROR_EXIT;
  }
  let ret;
  let allModeListFile = '';
  try {
    allModeListFile = allMode ? writeAllModeFileList(resolveAllModeChangedFiles(cwd)) : '';
    const env = buildBashGateEnv(runner, allMode, allModeListFile);
    ret = spawnSync(
      bashCommand,
      ['--noprofile', '--norc', '-c',
        '. "$1"; xp_gate_context_prepare "$3" >/dev/null 2>&1; xp_gate_run_gate_entry "$2" "$3"',
        'xp-gate', runner, String(gateId), cwd, allModeListFile],
      { stdio: gateSpawnStdio(), cwd, env }
    );
  } catch (err) {
    throw contextualError(`cannot run gate ${gateId}`, err);
  } finally {
    removeFileList(allModeListFile);
  }
  // Remember that a context now exists, so the remaining gates reuse it.
  if (ret.status === 0) process.env.XP_GATE_CONTEXT_READY = '1';
  const failure = describeBashSpawnFailure(gateId, ret);
  if (failure) {
    console.error(failure);
    return GATE_ERROR_EXIT;
  }
  // The runner returns 2 when the gate has no body. That is "did not run", not
  // "failed": the caller's tally must count it as a skip, the same way a gate
  // with no TS module and no bash fallback is counted. Returning 2 would file a
  // gate that never existed as a FAILED gate.
  if (ret.status === 2) return GATE_NOT_RUN;
  return ret.status;
}

function reportPreCommitOnly(gateId, gate) {
  console.log(`━━━ Gate ${gateId}: ${gate.name} ━━━`);
  console.log(`⏭️  SKIPPED - ${gate.reason}`);
  if (gate.prePushOnly) {
    console.log('   This gate runs automatically during git push (pre-push hook).');
    console.log('   Run: git push, or xp-gate check --scenario pre-push to trigger it.');
  } else {
    console.log('   This gate runs automatically during git commit.');
    console.log('   Run: git commit to trigger all gates.');
  }
  return GATE_NOT_RUN;
}

async function runGate(gateId, targetPath, opts = {}) {
  const gate = GATE_REGISTRY[String(gateId)];
  if (!gate) {
    console.error(`Unknown gate: ${gateId}`);
    console.error(`Available gates: ${Object.keys(GATE_REGISTRY).join(', ')}`);
    return 1;
  }

  const inv = describeGateInvocation(gateId);
  if (inv && inv.needsHookContext) {
    return reportPreCommitOnly(gateId, gate);
  }
  if (inv && inv.prePushOnly) {
    // Push-only gates have no standalone CLI body: they run from the scenario's
    // pre-push plan through their gate entry (gate-entries/gate-<KEY>-entry.sh).
    return reportPreCommitOnly(gateId, { ...gate, reason: gate.reason || 'runs on git push (pre-push scenario); use: xp-gate check --scenario pre-push' });
  }

  if (gate.run) {
    console.log(`━━━ Gate ${gateId}: ${gate.name} ━━━`);
    return invokeGateHandler(gateId, gate, targetPath, opts);
  }

  console.error(`Gate ${gateId}: ${gate.name} — no execution handler available`);
  return 1;
}

/**
 * Call a gate's execution handler and normalise its verdict to a number.
 *
 * Extracted from runGate(): that function is a dispatch (unknown gate →
 * pre-commit-only gate → handler → no handler) and this is the one branch with
 * real logic in it, so keeping both in one body pushed it past the 50-line limit
 * the Boy Scout rule enforces on a file it touches.
 *
 * The verdict rules, unchanged from the inline version:
 *   - a promise is awaited (a rejection surfaces in the catch below);
 *   - GATE_NOT_RUN passes through untouched (#778) so "nothing ran" never
 *     exits like "ran clean";
 *   - a sync handler's number is propagated (#563) -- manufacturing 0 for gates
 *     3/7/8/9 made `xp-gate check` unable to report a failure;
 *   - a handler that returns nothing counts as pass, because gate 2's failure
 *     signal is the throw from execFileSync, not a return value.
 */
async function invokeGateHandler(gateId, gate, targetPath, opts) {
  try {
    // #589: pass the scope through so a handler that shells out to a fragment can
    // resolve its file list from the tree under --all. Handlers that ignore the
    // second argument are unaffected.
    const result = gate.run(targetPath, opts);
    if (result && typeof result.then === 'function') {
      return await result;
    }
    if (result === GATE_NOT_RUN) return GATE_NOT_RUN;
    return typeof result === 'number' ? result : 0;
  } catch (err) {
    // Covers a synchronous throw AND a rejection from the awaited handler.
    console.error(` Gate ${gateId} FAILED: ${err.message}`);
    return 1;
  }
}

module.exports = {
  describeGateInvocation, setGateSkipDetail, getGateSkipDetail, runBashGate, resolveGateEntryRunner, writeAllModeFileList, removeFileList, buildFileSourceLines, firstExisting, resolveBashForGates, buildLayerChildEnv, layerBaselineOverrideError, runLayerChecker,
  findConsumerGateVariant, GATE_REGISTRY, GATE_NOT_RUN, classifyJscpdRun, runJscpd, resolveGateImplementation, getGateInfo, getAllGates, runGate, runTestLayersBlockGate, runTestLayersReportGate, resolveAlias, getAliases, runGateAdapter, findTsGateEntry, resolveGateScript, resolveTsxInvocation, findTsxCli, findJscpdEntry, buildJscpdArgs, JSCPD_THRESHOLD, buildGlobalPrefixes, SOURCE_FILE_EXTENSIONS, resolveAllModeChangedFiles, resolveDiffChangedFiles, describeEmptyChangedFiles, describeChangedFilesScope,
  // AC-670-03 asserts the --all preamble END-TO-END: that an all-mode run hands
  // the security gates a non-empty file population sourced from the list file and
  // sets GATE_SCOPE="all". With these unexported, the case could only take its
  // `skip "buildPreamble is not exported"` branch, so the end-to-end check it was
  // written for never ran -- and the unit tests it defers to assert the pieces
  // separately, which is precisely the seam this case covers. Both are pure
  // string builders with no side effects, so exporting them costs nothing.
  buildPreamble, buildFileSourceLines, buildTsGateEnv, GATE_NOT_CHECKED_EXIT };
