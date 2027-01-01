'use strict';

const { spawnSync } = require('child_process');
const { gateSpawnStdio, gateReplayStdout } = require('./gate-stdio.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Above this many characters of argv, the file list is handed over by reference
 * (a temp file with `@`) instead of on the command line.
 *
 * #586: on Windows, `shell: true` routes through cmd.exe, whose command line is
 * capped at 8191 characters. Measure from the issue: 135 Java files came to 12944
 * characters before the `npx -y tsx <entry> --files --format json` prefix. That is
 * not an unusually large project — it is a mid-sized one, every time.
 *
 * 6000 leaves room for the executable, the entry path and the flags without
 * reaching the limit on any plausible installation path.
 */
const ARGV_CHAR_BUDGET = 6000;
/** Cap the captured JSON report; the checker can emit large full-tree output. */
const PRINCIPLES_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Build the executable + argument list for one principles run.
 *
 * Two things this must guarantee, both from #586:
 *
 *   1. no shell. `shell: true` is what reaches cmd.exe's 8191-character ceiling, and
 *      the fix is to not need a shell at all: prefer the project's own tsx run
 *      through `process.execPath` (an absolute node.exe — no shim, so no shell).
 *   2. bounded argv. Splitting `files.join(' ')` into many argv elements was
 *      explicitly ruled out in the issue and it is right to rule it out: the
 *      bottleneck is total characters, not quoting. So a long list is handed over by
 *      reference through an `@file` argument, which the engine expands.
 *
 * @param {string[]} files source files to analyse
 * @param {string} format 'json' or 'text'
 * @returns {{command: string, args: string[], useShell: boolean, cleanup: string|null}}
 */
function buildPrinciplesInvocation(files, format) {
  const entry = findPrinciplesEntry();
  const listChars = files.reduce((n, f) => n + String(f).length + 1, 0);

  // Preferred shape: node.exe + tsx's own CLI, so no shim and no shell are involved.
  const tsxCli = resolvePrinciplesTsxCli();
  // Second-best shape: run npm's own npx entry with node.exe. A bare `npx` cannot be
  // spawned without a shell on Windows (CreateProcess only resolves `.exe`, and the
  // installed shim is `npx.cmd`), which surfaced as spawnSync ENOENT (#<new>).
  const npxCli = tsxCli ? null : findNpxCli();

  let command;
  let prefix;
  let useShell;
  if (tsxCli) {
    command = process.execPath;
    prefix = [tsxCli, entry];
    useShell = false;
  } else if (npxCli) {
    command = process.execPath;
    prefix = [npxCli, '-y', 'tsx', entry];
    useShell = false;
  } else {
    // Last resort: a bare npx on PATH. Only a shell can resolve it on Windows, so the
    // flag has to travel with the plan instead of being hard-coded false.
    command = 'npx';
    prefix = ['-y', 'tsx', entry];
    useShell = process.platform === 'win32';
  }

  if (listChars <= ARGV_CHAR_BUDGET) {
    return {
      command,
      args: [...prefix, '--files', files.join(' '), '--format', format],
      useShell,
      cleanup: null,
    };
  }

  // By reference: one short argument instead of thousands of characters.
  return buildByReferenceInvocation(prefix, files, format, command, useShell);
}

/**
 * Locate a tsx CLI to launch the principles engine: project-local first, then
 * the bundled package copy, then the development checkout's root node_modules.
 */
function resolvePrinciplesTsxCli() {
  const candidates = [
    findLocalTsxCli(),
    path.resolve(__dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    // Monorepo/dev checkout: lib/ -> npm-package/ -> src/ -> repo root.
    // Without this candidate a fixture outside the repo falls back to `npx`
    // (network/cache), which is slow and races when several fixtures run in
    // parallel — the Gate 4 check then exits 1 with no output.
    path.resolve(__dirname, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

/**
 * The `@file` form, used when the list is too long to inline.
 *
 * Split out for two reasons: it keeps `buildPrinciplesInvocation` inside the
 * long-function limit, and it gives the temp-file IO a place to fail with a message
 * that names the actual cause. An unwritable temp dir would otherwise surface as an
 * unhandled throw from deep inside a spawn helper.
 *
 * @param {string[]} prefix executable-adjacent arguments (tsx cli + entry)
 * @param {string[]} files source files to analyse
 * @param {string} format 'json' or 'text'
 * @param {string} command executable to run
 * @param {boolean} useShell whether the spawn needs a shell to resolve the command
 * @returns {{command: string, args: string[], useShell: boolean, cleanup: string|null}}
 */
function buildByReferenceInvocation(prefix, files, format, command, useShell) {
  const listFile = path.join(os.tmpdir(), `xp-gate-principles-${process.pid}-${Date.now()}.txt`);
  try {
    fs.writeFileSync(listFile, files.join('\n'));
  } catch (err) {
    // No list file means no run. Throw with the cause named, rather than letting the
    // spawn fail later on a path that never existed.
    throw new Error(`xp-gate principles: cannot write the file list to ${listFile}: ${err.message}`);
  }
  return {
    command,
    // The @ prefix is the engine's own "read the list from this file" form.
    args: [...prefix, '--files', `@${listFile}`, '--format', format],
    useShell,
    cleanup: listFile,
  };
}

/**
 * How far up from the working directory to look for a project-local tsx.
 *
 * Enough for a hoisted monorepo `node_modules` (a package three or four levels deep),
 * bounded so a filesystem with a cycle cannot loop.
 */
const TSDX_SEARCH_DEPTH = 8;

/**
 * Path to the project's own tsx CLI, or null.
 *
 * Walks up from the working directory so a monorepo's hoisted node_modules is found.
 *
 * @returns {string|null}
 */
function findLocalTsxCli() {
  let dir = process.cwd();
  for (let depth = 0; depth < TSDX_SEARCH_DEPTH; depth += 1) {
    const candidate = path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Path to npm's own npx CLI entry (`npx-cli.js`), or null.
 *
 * `spawnSync('npx', ...)` without a shell works on POSIX (npx is a symlinked JS
 * script) but fails on Windows with ENOENT: CreateProcess resolves only `.exe`
 * names, and the installed entry point is `npx.cmd`. Running npm's JS entry with
 * the current node binary is equivalent and platform-independent.
 *
 * @returns {string|null}
 */
function findNpxCli() {
  const execDir = path.dirname(process.execPath);
  const candidates = [
    // Windows/self-contained Node: <nodeDir>/node_modules/npm/bin/npx-cli.js
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    // POSIX layout: <prefix>/bin/node → <prefix>/lib/node_modules/npm/bin/npx-cli.js
    path.resolve(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Was this failure the tool not running, or the code having problems?
 *
 * #586's last request, and #596's finding in the shell toolchain: a failure to
 * LAUNCH the checker was reported as "Failed to run principles check", which reads
 * like a principles verdict. It is not one — nothing was analysed, so nothing was
 * found. Collapsing the two sends the reader to fix source code when the problem is
 * the environment.
 *
 * @param {{error?: Error, stdout?: string, stderr?: string, status?: number|null}} result
 * @returns {'TOOLCHAIN'|'FINDING'}
 */
function classifyPrinciplesFailure(result) {
  const error = result && result.error;
  if (error && ['E2BIG', 'ENAMETOOLONG', 'ENOENT'].includes(error.code)) return 'TOOLCHAIN';
  const text = `${(result && result.stdout) || ''} ${(result && result.stderr) || ''} ${(error && error.message) || ''}`;
  if (/command line is too long|argument list too long|ENAMETOOLONG|E2BIG/i.test(text)) return 'TOOLCHAIN';
  // Everything else is a genuine verdict from a run that happened. Do NOT widen this
  // to "any non-zero exit": that would make Gate 4 unable to block on a real
  // violation, which is worse than the defect being fixed.
  return 'FINDING';
}

// Resolves repo root for the installed xp-gate npm package, or the development
// checkout when running from source. Walks up looking for either:
//   - src/principles/index.ts (this repo / dev mode)
//   - ../../src/principles/index.ts (installed under node_modules/@boyingliu01/xp-gate)
function findPrinciplesEntry() {
  const candidates = [
    // npm package bundled layout: lib/principles.js → principles/index.ts
    path.resolve(__dirname, '..', 'principles', 'index.ts'),
    // Development layout: lib/principles.js → src/principles/index.ts
    path.resolve(__dirname, '..', '..', '..', 'src', 'principles', 'index.ts'),
    // npm package installed under node_modules/@boyingliu01/xp-gate
    path.resolve(__dirname, '..', '..', 'src', 'principles', 'index.ts'),
    // Running from repo root
    path.resolve(process.cwd(), 'src', 'principles', 'index.ts'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// Extensions the principles engine has an adapter for. Kept as a literal rather
// than imported from src/principles/analyzer.ts because this file must stay
// loadable by plain Node with no transpile step (the package ships zero runtime
// dependencies and no build). Must match `getAdapterForFile`'s adapterMap —
// `__tests__/principles-csharp-coverage.test.js` now derives the expected set
// from that adapterMap and fails when the two drift, because "kept in sync by
// comment" did not survive contact with #717.
//
// `.cs`/`.csx` were the gap: analyzer.ts registered CSharpAdapter, this walk
// never offered the files, so `xp-gate principles <csharp-dir>` reported
// "Files checked: 0" — indistinguishable from "no violations".
//
// #732: the walk must list EXACTLY the extensions `adapterMap` registers, or the
// two disagree and the disagreement is invisible — the engine advertises a
// language it can analyse while the walk never hands it a file. `.mts`/`.cts`
// were missing here for that reason; AC-758-02 pins the two lists together.
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.java', '.kt', '.kts',
  // #731 shipped PhpAdapter and this walk kept dropping .php/.phtml, so the two
  // lists disagreed in exactly the way #717 was about -- an adapter that existed
  // and never received a file. AC-758-02 compares them, which is how it surfaced.
  '.php', '.phtml',
  '.cs', '.csx',
  '.dart', '.swift', '.cpp', '.cc', '.cxx', '.c', '.h', '.hpp',
  '.m', '.mm',
]);

// Directories never worth walking: they hold no project source and can be
// enormous. `node_modules` alone is ~hundreds of MB in this repo.
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage',
  '.stryker-tmp', '.worktrees', '__pycache__', '.venv', 'venv',
  // #913: GENERATED output, not build output. These are the directories codegen
  // tools write by convention (Prisma, protobuf, graphql-codegen, OpenAPI).
  // Reviewing them produced findings the user can neither fix -- the next run
  // of the generator overwrites them -- nor adopt as debt, because the code is
  // not theirs. Measured on one project: 36% of Gate 4's warnings came from
  // `src/generated/prisma`.
  'generated', '__generated__',
]);

/**
 * Generated FILES that live among hand-written ones.
 *
 * A path COMPONENT is not enough: codegen tools write `schema.generated.ts` and
 * `service_pb.ts` beside real source in the same directory. Matched as suffixes
 * so a file merely named `generator.ts` -- a source file that GENERATES things
 * -- is still reviewed.
 *
 * Deliberately NOT a per-project setting: a config key means a project that has
 * not set it keeps the noise, and the projects that suffer most are the ones
 * that never configure anything.
 */
const GENERATED_FILE_PATTERNS = [
  /\.generated\.[cm]?[jt]sx?$/,
  /\.gen\.[cm]?[jt]sx?$/,
  /_pb\.[cm]?[jt]s$/,
  /\.pb\.[cm]?[jt]s$/,
];

/**
 * Whether a filename is generator output rather than source.
 *
 * @param {string} name basename to test
 * @returns {boolean} true when the file should not be reviewed
 */
function isGeneratedFile(name) {
  return GENERATED_FILE_PATTERNS.some((re) => re.test(name));
}

/**
 * Walk a directory and collect every source file the engine can analyse.
 *
 * Exported for tests: the walk is the part that used to be silently absent, so
 * it is worth asserting directly rather than only through the CLI.
 *
 * @param {string} dir - absolute or relative directory
 * @returns {string[]} absolute paths, in discovery order
 */
function collectSourceFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // An unreadable directory contributes nothing, but must not crash the run.
    console.error(`[xp-gate principles] cannot read directory ${dir}: ${err.message}`);
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...collectSourceFiles(abs));
      continue;
    }
    if (!entry.isFile()) continue;
    // Skip test files: their assertions legitimately look like magic numbers,
    // long functions and missing error handling, so including them would bury
    // the real findings in noise.
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    // #913: generator output is not the user's code to fix.
    if (isGeneratedFile(entry.name)) continue;
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(abs);
  }
  return out;
}

/**
 * Turn CLI targets into the flat file list the checker understands (#565).
 *
 * `principles-checker --files` only accepts file paths; a directory matches no
 * adapter extension and is dropped silently, which used to report
 * "No violations found / Files checked: 0" with exit code 0. Expanding here
 * keeps that contract in the layer that advertises `<file_or_directory>`.
 *
 * A file target is returned untouched even if its extension is unknown, so the
 * caller can still surface the checker's own opinion about it.
 *
 * @param {string[]} targets - paths as given on the command line
 * @returns {string[]} file paths to hand to the checker
 */
function expandTargets(targets) {
  const out = [];
  for (const target of targets) {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      // Nonexistent path: forward it so the checker reports the missing file
      // rather than this layer pretending it was fine.
      out.push(target);
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...collectSourceFiles(target));
    } else {
      out.push(target);
    }
  }
  return out;
}

function principles(args) {
  // #761: the CLI advertises `<file_or_directory>` while the implementation read
  // `args[0]` only. `xp-gate principles a.ts b.ts c.ts` therefore analysed `a.ts`
  // and dropped the rest without saying so -- the caller asked for three files,
  // one was checked, and the report looked complete. Collect every positional
  // argument instead, skipping the value that belongs to --format.
  const formatIdx = args.indexOf('--format');
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--format') {
      i += 1; // its value is not a target
      continue;
    }
    if (arg.startsWith('--')) continue;
    positional.push(arg);
  }

  if (positional.length === 0) {
    console.error('Usage: xp-gate principles <file_or_directory>... [--format console|json|sarif]');
    return Promise.resolve(1);
  }

  const format = formatIdx >= 0 ? args[formatIdx + 1] : 'console';

  // Expand directories before handing them to the checker (#565). Passing a
  // directory straight through made the checker examine zero files while the
  // CLI printed "No violations found" and exited 0.
  const files = expandTargets(positional);
  if (files.length === 0) {
    // Nothing to analyse is NOT a pass. Saying so is the whole point: silence
    // here is indistinguishable from a clean directory. Exit 2 mirrors the
    // checker's own "examined nothing" contract, which reserves 1 for
    // "examined files and found violations".
    console.error(`[xp-gate principles] no analysable source files under: ${positional.join(' ')}`);
    console.error('  Supported: ' + Array.from(SOURCE_EXTENSIONS).join(' '));
    return Promise.resolve(2);
  }

  const entry = findPrinciplesEntry();
  if (!entry) {
    console.error('[xp-gate principles] ERROR: cannot locate src/principles/index.ts');
    console.error('  Run from inside the xp-gate repo, or install via npm install -g @boyingliu01/xp-gate');
    return Promise.resolve(1);
  }

  // #586: build before spawning so the Windows command-line limit is a planning
  // concern, not a runtime explosion. See buildPrinciplesInvocation().
  return Promise.resolve(runPrinciplesPlan(buildPrinciplesInvocation(files, format), format));
}

/**
 * Execute a plan and return the exit code.
 *
 * Split from `principles` so that function stays inside the long-function limit, and
 * so the launch-failure handling lives in one place with a comment saying what it is
 * worth. `spawnSync` normally reports failures via `result.error`; a throw here means
 * the call itself was malformed. Either way nothing was analysed, which is the fact
 * worth stating rather than letting a stack trace imply the code was judged.
 *
 * @param {{command: string, args: string[], useShell: boolean, cleanup: string|null}} plan
 * @returns {number} process exit code
 */
function runPrinciplesPlan(plan, format) {
  let result;
  const captureJson = format === 'json';
  try {
    result = spawnSync(plan.command, plan.args, {
      // In json mode the report is the structured verdict: capture it to read the
      // warning count for the scenario verdict line, then replay it to stdout.
      stdio: captureJson ? ['inherit', 'pipe', 'inherit'] : gateSpawnStdio(),
      maxBuffer: PRINCIPLES_MAX_BUFFER,
      // Never a shell: `shell: true` is what reached cmd.exe's 8191-character ceiling.
      shell: plan.useShell,
    });
  } catch (err) {
    removeListFile(plan.cleanup);
    console.error(`[xp-gate principles] TOOLCHAIN: could not launch the checker: ${err.message}`);
    console.error('  This is an environment problem, not a principles violation - nothing was analysed.');
    return 1;
  }

  if (captureJson && result.stdout !== null && result.stdout !== undefined) {
    const text = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout);
    // Route through the shared stdio helper: in --json mode the checker's
    // JSON goes to stderr instead of corrupting the --all report on stdout.
    gateReplayStdout(text);
    recordPrinciplesSummary(text);
  }
  removeListFile(plan.cleanup);
  return reportPrinciplesResult(result);
}

/** Summary of the last json-format principles run ({ warningCount, errorCount, ... }). */
let lastSummary = null;

function recordPrinciplesSummary(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    lastSummary = parsed && parsed.summary ? parsed.summary : null;
  } catch {
    lastSummary = null;
  }
}

/** The summary object of the last json-format principles run, or null. */
function getLastPrinciplesSummary() {
  return lastSummary;
}

/**
 * Delete the by-reference list file, if one was written.
 *
 * Best effort: a leftover temp file is not worth failing a gate over, but swallowing
 * the error silently is how temp directories fill up unnoticed, so it is named.
 *
 * @param {string|null} listFile path to remove, or null
 */
function removeListFile(listFile) {
  if (!listFile) return;
  try {
    fs.unlinkSync(listFile);
  } catch (err) {
    // Expected when the child already consumed/removed it; only surprising otherwise.
    if (err.code !== 'ENOENT') {
      console.error(`[xp-gate principles] could not remove ${listFile}: ${err.message}`);
    }
  }
}

/**
 * Turn a spawn result into the exit code to return, printing which kind of failure it
 * was when there is one.
 *
 * Split out of `principles` to keep that function inside the long-function limit, and
 * because this is the one place that decides whether the caller is looking at a code
 * verdict or an environment problem — worth being able to point at directly.
 *
 * @param {{error?: Error, status?: number|null}} result spawnSync result
 * @returns {number} process exit code
 */
function reportPrinciplesResult(result) {
  if (!result.error && result.status !== null) return result.status;

  // #586's last request: say which kind of failure this is. "Failed to run principles
  // check" read like a principles verdict on a run where nothing was analysed. Same
  // confusion #596 fixed in the shell toolchain.
  const kind = classifyPrinciplesFailure(result);
  const detail = result.error ? result.error.message : 'no exit status';
  if (kind === 'TOOLCHAIN') {
    console.error(`[xp-gate principles] TOOLCHAIN: the checker could not be run: ${detail}`);
    console.error('  This is an environment problem, not a principles violation - nothing was analysed.');
  } else {
    console.error(`[xp-gate principles] checker failed: ${detail}`);
  }
  // ERROR (2), not BLOCK (1): nothing was analysed, so this must surface as
  // an incomplete/error check rather than as a findings verdict.
  return 2;
}

module.exports = {
  principles,
  getLastPrinciplesSummary,
  expandTargets,
  collectSourceFiles,
  buildPrinciplesInvocation,
  classifyPrinciplesFailure,
  ARGV_CHAR_BUDGET,
};
