// allow: SIZE_OK - architecture verdict, baseline ratchet and coverage reporting
// share one module; splitting it is a refactor of its own.
'use strict';

const { stagedSnapshotRef } = require('./staged-snapshot.js');
const { spawnSync, execFileSync } = require('child_process');
const { GATE_NOT_CHECKED_EXIT } = require('./gate-exit-codes.js');
const { gateSpawnStdio } = require('./gate-stdio.js');
const { BASELINE_FILES } = require('./gate-baselines.js');
const fs = require('fs');
const path = require('path');
// #447: `xp-gate arch` used to shell out to
//   npx -y @archlinter/cli scan . --config architecture.yaml
// which failed twice over: `-y` pulls whatever the registry serves (version
// drift — REQ-4: "本机能跑、别人不能跑"), and this repo's pre-0.16
// `architecture.yaml` `rules:` block is rejected by archlint 0.16's own
// validator. The default path now runs the PINNED local @archlinter/cli with
// its built-in rules — the same rule source Gate 6 (pre-commit) uses — with
// baseline-ratchet verdicts when `.architecture-baseline.json` exists. The old
// config-driven path survives as the explicit opt-in `--use-config <file>`;
// `--config` remains as a deprecated alias.

const ARCHLINT_PACKAGE = '@archlinter/cli';
const BASELINE_FILE = BASELINE_FILES.architecture;
// Blocking threshold, aligned with Gate 6's pre-commit ratchet
// (`archlint diff .architecture-baseline.json --fail-on high`).
const FAIL_ON = 'high';
const BLOCKING_SEVERITIES = new Set(['high', 'critical']);
/**
 * Cap on captured archlint output.
 *
 * Written as a megabyte multiplier so the unit is in the name AND the literal is a
 * named constant — a bare 64 next to 1024 reads as an arbitrary product.
 */
const MEBIBYTE = 1024 * 1024;
const MAX_OUTPUT_MIB = 64;
const MAX_OUTPUT_BYTES = MAX_OUTPUT_MIB * MEBIBYTE;

const ARCHLINT_TIMEOUT_MS = 10000;
const ARCHLINT_MAX_BUFFER_MIB = 8;
const BLOCKING_PREVIEW_LIMIT = 10;
/**
 * Source extensions counted when measuring how much of a project a scan covered.
 *
 * Deliberately the same extension set archlint's detectors understand, plus the
 * mainstream statically-typed ones it does not — the point of the census is to notice
 * a project whose bulk is in a language no detector covers (#590's Java case), and
 * that only works if those files are counted.
 */
const LANGUAGE_BY_EXTENSION = new Map([
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.java', 'java'],
  ['.kt', 'kotlin'],
  ['.kts', 'kotlin'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.cs', 'csharp'],
  ['.rb', 'ruby'],
  ['.php', 'php'],
  ['.swift', 'swift'],
  ['.dart', 'dart'],
  ['.scala', 'scala'],
  ['.c', 'c'],
  ['.cc', 'cpp'],
  ['.cpp', 'cpp'],
  ['.h', 'c'],
  ['.hpp', 'cpp'],
]);

/**
 * Windows extended-length prefixes (`\\?\C:\...`, `\\?\UNC\server\share\...`) —
 * strip for readable output. UNC first: its prefix also starts with `\\?\`.
 */
function stripExtendedPrefix(filePath) {
  return String(filePath)
    .replace(/^\\\\\?\\UNC\\/, '\\\\')
    .replace(/^\\\\\?\\/, '');
}

/**
 * Walk up from startDir to the git root. Falls back to startDir when no .git
 * marker exists (Gate 6 uses the same PROJECT_ROOT notion).
 */
function findProjectRoot(startDir) {
  let dir = path.resolve(startDir);
  const fsRoot = path.parse(dir).root;
  while (dir !== fsRoot) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    dir = path.dirname(dir);
  }
  return path.resolve(startDir);
}

/**
 * Absolute path to the JS bin entry of an @archlinter/cli installation, or
 * null when the directory is not a usable installation. The bin field is
 * either a string or a map; the entry must exist on disk.
 */
function binEntryFromPackageDir(pkgDir) {
  const manifestPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
  const bin = typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : manifest.bin;
  if (!bin || typeof bin !== 'object') return null;
  const entry = bin.archlint || Object.values(bin)[0];
  if (!entry || typeof entry !== 'string') return null;
  const entryPath = path.resolve(pkgDir, entry);
  return fs.existsSync(entryPath) ? entryPath : null;
}

/** xp-gate's own pinned dependency: walk up from this file to its node_modules. */
function ownDependencyEntry() {
  let dir = __dirname;
  for (;;) {
    const entry = binEntryFromPackageDir(path.join(dir, 'node_modules', ARCHLINT_PACKAGE));
    if (entry) return entry;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** First match of `name` on PATH, or null. */
function findOnPath(name) {
  let lookup;
  try {
    lookup = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
    });
  } catch (err) {
    // A throw here means the lookup binary itself is unavailable. That is "not found on
    // PATH", which is exactly what this function reports, not a reason to crash.
    console.error(`[xp-gate arch] PATH lookup for ${name} could not run: ${err.message}`);
    return null;
  }
  if (lookup.error || lookup.status !== 0 || !lookup.stdout) return null;
  const first = lookup.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first && fs.existsSync(first) ? first : null;
}

/**
 * Resolve which archlint to run, in pin-priority order (REQ-4):
 *   1. xp-gate's own pinned dependency (version fixed by xp-gate's package.json)
 *   2. the target project's local node_modules install
 *   3. an `archlint` on PATH
 *   4. `npx --no-install @archlinter/cli` (local-only; NEVER `npx -y`)
 * `includeOwnDependency: false` skips step 1 (test seam for the lower tiers).
 */
function resolveArchlint(projectRoot, options = {}) {
  const includeOwnDependency = options.includeOwnDependency !== false;
  if (includeOwnDependency) {
    const own = ownDependencyEntry();
    if (own) return { kind: 'node-script', script: own, source: 'xp-gate dependency (pinned)' };
  }
  const local = binEntryFromPackageDir(path.join(projectRoot, 'node_modules', ARCHLINT_PACKAGE));
  if (local) return { kind: 'node-script', script: local, source: 'project node_modules' };
  const onPath = findOnPath('archlint');
  if (onPath) return { kind: 'binary', bin: onPath, source: 'PATH' };
  return { kind: 'npx', source: 'npx --no-install (local only)' };
}

/**
 * Quote an argv element for cmd.exe when shell mode is unavoidable.
 * Embedded double quotes are doubled (cmd's in-quote escape) and anything
 * carrying whitespace OR a quote is wrapped, so `a"b.yaml` cannot terminate
 * the quoting early and hand the rest to the shell. NOTE: this exists only
 * for the binary/npx fallback tiers on win32 — the default pinned path
 * spawns node directly against the JS entry with no shell at all.
 */
function quoteForShell(arg) {
  const s = String(arg);
  if (/[\s"]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Run the resolved archlint. `capture` pipes stdout/stderr for parsing;
 * otherwise output is inherited so the user sees archlint's own report.
 * Returns { ok, status, stdout, stderr }; ok:false means the tool never ran.
 */
/**
 * Work out the executable + argument list for a resolved archlint.
 *
 * Split from `runArchlint` to keep that function inside the long-function limit, and
 * because the tier→invocation mapping is the part worth reading on its own: only the
 * `node-script` tier avoids a shell, which is why it is the pinned default.
 *
 * @param {{kind: string, script?: string, bin?: string}} resolved
 * @param {string[]} args arguments to the archlint CLI
 * @returns {{command: string, commandArgs: string[], useShell: boolean}}
 */
function archlintInvocation(resolved, args) {
  let command;
  let commandArgs;
  let useShell = false;
  if (resolved.kind === 'node-script') {
    // Spawn node against the JS entry: cross-platform, no .cmd/.ps1 shims.
    command = process.execPath;
    commandArgs = [resolved.script, ...args];
  } else if (resolved.kind === 'binary') {
    command = resolved.bin;
    commandArgs = args;
    useShell = process.platform === 'win32';
  } else {
    command = 'npx';
    commandArgs = ['--no-install', ARCHLINT_PACKAGE, ...args];
    useShell = process.platform === 'win32';
  }
  if (useShell) {
    command = quoteForShell(command);
    commandArgs = commandArgs.map(quoteForShell);
  }
  return { command, commandArgs, useShell };
}

/**
 * Report why archlint could not be launched, in terms the reader can act on.
 *
 * @param {{source: string}} resolved
 * @param {Error} error spawnSync's error, or a caught throw
 */
function reportLaunchFailure(resolved, error) {
  if (error.code === 'ENOENT') {
    console.error(`[xp-gate arch] ERROR: archlint not found (${resolved.source}).`);
    console.error(`  Fix: npm install --save-dev ${ARCHLINT_PACKAGE} in your project,`);
    console.error('  or reinstall xp-gate when its own pinned copy is the missing one.');
    return;
  }
  console.error(`[xp-gate arch] ERROR: failed to run archlint (${resolved.source}): ${error.message}`);
}

function runArchlint(resolved, args, { cwd, capture = false } = {}) {
  const { command, commandArgs, useShell } = archlintInvocation(resolved, args);
  let result;
  try {
    result = spawnSync(command, commandArgs, {
      cwd,
      encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : gateSpawnStdio(),
      shell: useShell,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
  } catch (err) {
    // spawnSync normally reports launch failures via `result.error`; a throw means the
    // call itself was malformed. Both are "the tool never ran", which must never read as
    // a clean scan.
    console.error(`[xp-gate arch] ERROR: could not invoke archlint (${resolved.source}): ${err.message}`);
    return { ok: false, status: 1, stdout: '', stderr: '' };
  }
  if (result.error) {
    reportLaunchFailure(resolved, result.error);
    return { ok: false, status: 1, stdout: '', stderr: '' };
  }
  return {
    ok: true,
    status: result.status === null ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/**
 * Parse `archlint scan --format json` output into a verdict.
 * Fail-closed: unparseable output is reported as an error, never as "clean".
 */
/**
 * Below this fraction of the project's source files, a scan is treated as not having
 * covered the project.
 *
 * Not zero, because archlint legitimately analyses only the files its detectors
 * understand, and a polyglot repo will always have some files outside its extensions.
 * A quarter is deliberately generous: the case this exists for is 1-of-140, where any
 * threshold catches it, and a real JS/TS project sits far above 0.25.
 */
const MIN_ANALYSIS_COVERAGE = 0.25;

/**
 * The opt-in C# architecture config, in either accepted location, or null.
 *
 * The same two paths the pre-commit C# arm looks for (#717), so a project that
 * configured architecture for the hook is not told by the CLI that it configured none.
 *
 * @param {string} projectRoot repository root
 * @returns {string|null} root-relative config path
 */
function archCsharpConfigPath(projectRoot) {
  for (const rel of ['arch-csharp.yaml', path.join('.xp-gate', 'arch-csharp.yaml')]) {
    if (fs.existsSync(path.join(projectRoot, rel))) return rel;
  }
  return null;
}

/** Whether a .csproj's name or contents say "architecture suite". */
function mentionsArchitecture(fileName, contents) {
  // The same three markers the hook scans for (#717), widened to the project NAME
  // because `MyProject.Architecture.Tests.csproj` may declare no package at all when
  // it only references the test project.
  return /architecture|archunit|netarchtest/i.test(`${fileName}\n${contents}`);
}

/**
 * Tracked .csproj files that carry an architecture suite.
 *
 * Enumerated through `git ls-files` rather than a directory walk so the answer matches
 * what the hook sees in the same checkout: a `bin/`-generated or untracked project must
 * not make a project look architecture-tested.
 *
 * @param {string} projectRoot repository root
 * @returns {string[]} root-relative paths
 */
function architectureCsprojFiles(projectRoot) {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', '*.csproj'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: ARCHLINT_TIMEOUT_MS,
      maxBuffer: ARCHLINT_MAX_BUFFER_MIB * MEBIBYTE,
    });
  } catch {
    // Not a git checkout, or git is unavailable: no evidence either way. Reporting
    // "no architecture suite" from a failed enumeration would be a claim about the
    // project derived from a failure of the tool, so callers see the empty list and
    // the hint stays neutral.
    return [];
  }
  return tracked
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((rel) => {
      let contents = '';
      try {
        contents = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
      } catch {
        // An unreadable .csproj still counts if its NAME says architecture.
        contents = '';
      }
      return mentionsArchitecture(path.basename(rel), contents);
    });
}

/**
 * What can be said about C# architecture for THIS project, from the project itself.
 *
 * #958: `xp-gate arch` reported "Architecture was NOT measured for the languages
 * archlint has no detector for" on a .NET project, which is true about archlint and
 * false about the product. The C# arm added in #717 runs real `dotnet test`
 * architecture suites (NetArchTest / ArchUnitNET / a plain xUnit layering test) when
 * the project opts in with `arch-csharp.yaml` -- the only C# detector xp-gate has.
 * Telling a .NET user that architecture is unmeasurable for them, in the same breath as
 * withholding the grade, sends them away from a capability they already have.
 *
 * Everything here is derived from files on disk. No language name list is consulted:
 * a list can only ever cover what someone remembered (#794), and the question this
 * answers is about the project's own configuration.
 *
 * @param {string} projectRoot repository root
 * @returns {{applies: boolean, hasArchitectureTestProject: boolean, configPath: string|null, hint: string|null}}
 */
function dotnetArchitectureState(projectRoot) {
  const hasArchitectureTestProject = architectureCsprojFiles(projectRoot).length > 0;
  const configPath = archCsharpConfigPath(projectRoot);
  // "Applies" means the project has .NET build files at all. Detected from the same
  // tracking source, so a TypeScript repository with an unrelated .cs under src/ does
  // not receive .NET advice.
  const applies = hasArchitectureTestProject || trackedCsprojExists(projectRoot);
  if (!applies) return { applies: false, hasArchitectureTestProject: false, configPath, hint: null };

  return {
    applies: true,
    hasArchitectureTestProject,
    configPath,
    hint: dotnetArchitectureHint({ hasArchitectureTestProject, configPath }),
  };
}

/** Whether any tracked .csproj exists, cheaply. */
function trackedCsprojExists(projectRoot) {
  try {
    const out = execFileSync('git', ['ls-files', '*.csproj', '--', ':!*Tests*'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: ARCHLINT_TIMEOUT_MS,
      maxBuffer: ARCHLINT_MAX_BUFFER_MIB * MEBIBYTE,
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * The one-line advice for a .NET project, or null when there is nothing to add.
 *
 * @param {{hasArchitectureTestProject: boolean, configPath: string|null}} state
 * @returns {string}
 */
function dotnetArchitectureHint(state) {
  const hasSuite = state.hasArchitectureTestProject;
  if (hasSuite && state.configPath) {
    return `   C# architecture IS measurable here: ${state.configPath} with an architecture test project. `
      + 'The pre-commit G-ARCH C# arm runs it with `dotnet test`; the CLI does not.';
  }
  if (hasSuite) {
    return '   C# architecture IS measurable here: an architecture test project exists. Enable it for'
      + ' G-ARCH by adding arch-csharp.yaml (the same opt-in the hook looks for).';
  }
  if (state.configPath) {
    return `   C# architecture is configured (${state.configPath}), but no architecture test project`
      + ' (.csproj mentioning architecture/ArchUnitNET/NetArchTest) was found.';
  }
  return '   C# architecture has no archlint detector, but it is measurable for .NET: add an architecture'
    + ' test project (NetArchTest/ArchUnitNET) plus arch-csharp.yaml, and the G-ARCH C# arm will run it.';
}

/**
 * Source-file census for the project, used to judge whether a scan covered it.
 *
 * Walks the tree once, skipping the usual vendored directories. Cheap enough to run
 * before a scan that takes seconds, and it is the ONLY way to know that
 * `files_analyzed: 1` is a fifth of a percent rather than "this project is tiny".
 *
 * A failure to count returns `{}` rather than a guess: an unknown project size must
 * leave the grade alone (see the `no project size known` case in the tests), never
 * produce a spurious "not covered" verdict.
 *
 * @param {string} projectRoot repository root
 * @returns {{projectFileCount?: number, dominantLanguage?: string}}
 */
function projectScanContext(projectRoot) {
  const counts = new Map();
  let total = 0;
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'coverage', 'vendor']);
  const walk = (dir, depth) => {
    // Depth bound: a symlink cycle would otherwise walk forever.
    if (depth > 24) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!LANGUAGE_BY_EXTENSION.has(ext)) continue;
      total += 1;
      const lang = LANGUAGE_BY_EXTENSION.get(ext);
      counts.set(lang, (counts.get(lang) || 0) + 1);
    }
  };
  walk(projectRoot, 0);
  if (total === 0) return {};
  let dominantLanguage;
  let best = -1;
  // Deterministic tie-break: candidates in sorted order, strict `>` keeps the first.
  for (const [lang, n] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (n > best) {
      best = n;
      dominantLanguage = lang;
    }
  }
  return { projectFileCount: total, dominantLanguage };
}

/**
 * Decide whether a scan covered enough of the project for its grade to mean anything.
 *
 * #590: a Java project with 140 `.java` files and no JS/TS got
 * `files_analyzed: 1`, `total_smells: 0`, and therefore `10.0 / Excellent`. archlint's
 * detectors are import-graph based over JS/TS extensions, so on that project every
 * architecture check Gate 6 exists for — cycles, god modules, dead code, shotgun
 * surgery — was silently skipped, while the report said the architecture was excellent.
 *
 * "Did not look" and "looked and found nothing" must be distinguishable. This is the
 * same shape as #589 (Gate 3 permanently SKIP) and #594 (NaN coverage as PASS): the
 * third instance today, which is why the check lives here rather than in the printer.
 *
 * @param {object|null} summary archlint's summary object
 * @param {{projectFileCount?: number, dominantLanguage?: string}} [context]
 * @returns {string|null} why the grade is untrustworthy, or null when it is fine
 */
function analysisCoverageGap(summary, context) {
  if (!summary) return null; // no grade at all: nothing to withhold
  const analyzed = Number(summary.files_analyzed);
  const total = Number(context && context.projectFileCount);
  // Without both numbers there is nothing to compare. Reporting a gap on a guess would
  // withhold grades from every caller that has not supplied a count — a worse outcome
  // than the defect, and the reason the existing arch tests keep working unchanged.
  if (!Number.isFinite(analyzed) || !Number.isFinite(total) || total <= 0) return null;
  if (analyzed >= total * MIN_ANALYSIS_COVERAGE) return null;

  const lang = (context && context.dominantLanguage) || 'the project';
  // The numbers are in the message on purpose: an operator who sees "1 of 140" believes
  // it, where "low coverage" reads as a threshold opinion.
  return `archlint analysed ${analyzed} of ${total} source file(s), so it did not cover ${lang}. Its grade is withheld.`;
}

function verdictFromScanJson(jsonText, context) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { parseError: 'archlint JSON output could not be parsed', total: 0, blocking: 0, blockingDetails: [] };
  }
  // A payload that parses but carries no `smells` array is schema drift, not a
  // clean tree: archlint 0.16.0 always emits `smells` on a successful JSON scan
  // (an empty run reports []). Reading the absence as "zero findings" would
  // silently PASS a renamed or restructured report — the exact no-op failure
  // class this rewrite exists to kill. Fail closed instead.
  if (!parsed || !Array.isArray(parsed.smells)) {
    return { parseError: 'archlint JSON output has no smells array (schema drift?)', total: 0, blocking: 0, blockingDetails: [] };
  }
  const smells = parsed.smells;
  let blocking = 0;
  const blockingDetails = [];
  for (const smell of smells) {
    const severity = String((smell && smell.severity) || '').toLowerCase();
    if (BLOCKING_SEVERITIES.has(severity)) {
      blocking += 1;
      if (blockingDetails.length < BLOCKING_PREVIEW_LIMIT) blockingDetails.push(smell);
    }
  }
  const summary = (parsed && parsed.summary) || null;
  // #590: withhold an untrustworthy grade. The findings themselves are still reported —
  // they are real regardless of how much was covered — but a 10.0 is a claim about a
  // project, and this is the check that stops the claim being made about a project that
  // was not read.
  const coverageGap = analysisCoverageGap(summary, context);
  return {
    parseError: null,
    total: smells.length,
    blocking,
    blockingDetails,
    summary: coverageGap ? null : summary,
    coverageGap,
  };
}

function printScanSummary(verdict) {
  if (verdict.coverageGap) {
    // Say it before the findings line: an operator reading top-down must know the grade
    // is missing and why, or the absence looks like a formatting quirk.
    console.log(`[xp-gate arch] Grade withheld: ${verdict.coverageGap}`);
    console.log('  Architecture was NOT measured for the languages archlint has no detector for.');
  }
  const grade = verdict.summary && verdict.summary.architecture_grade;
  if (grade && grade.score !== undefined) {
    console.log(`[xp-gate arch] Architecture quality: ${grade.score}/10 (${grade.level})`);
  }
  console.log(`[xp-gate arch] Findings: ${verdict.total} total, ${verdict.blocking} high/critical`);
  for (const smell of verdict.blockingDetails) {
    const files = Array.isArray(smell.files) ? smell.files.map(stripExtendedPrefix) : [];
    console.error(`  - [${smell.severity}] ${smell.type}${files.length ? ` @ ${files.join(', ')}` : ''}`);
  }
}

/**
 * Default path: built-in archlint rules, no config.
 * - `.architecture-baseline.json` present → baseline-ratchet mode, the exact
 *   verdict semantics of Gate 6's pre-commit path (`diff --fail-on high`):
 *   only NEW high/critical findings block, so an adopted legacy tree stays green.
 * - no baseline → zero-tolerance mode: any high/critical finding blocks.
 * Tool failures (spawn error, non-zero scan exit, unparseable JSON) always
 * exit non-zero — a broken scan must never read as a clean one.
 */
/**
 * Baseline-ratchet mode: only NEW high/critical findings block.
 *
 * Split out of `runBuiltinScan` to keep that function inside the long-function limit
 * (the #590 census pushed it over), and because this mode's contract — the exit code
 * itself IS the verdict — deserves to be readable in one place.
 *
 * @param {string} projectRoot repository root
 * @param {{kind: string}} resolved resolved archlint
 * @param {string} baselinePath path to the baseline file
 * @returns {number} exit code
 */
function runBaselineRatchet(projectRoot, resolved, baselinePath, currentRef) {
  console.log(`[xp-gate arch] Baseline ratchet mode — ${BASELINE_FILE} present; blocking new ${FAIL_ON}+ findings only`);
  const args = currentRef
    ? ['diff', baselinePath, currentRef, '--fail-on', FAIL_ON]
    : ['diff', baselinePath, '--fail-on', FAIL_ON];
  const diff = runArchlint(resolved, args, { cwd: projectRoot });
  if (!diff.ok) return 1;
  // `--fail-on high` makes the exit code itself the verdict contract: 0 = no new high+
  // findings, 1 = at least one. This is the exact mechanism Gate 6's pre-commit has used
  // since before #447, so parity here is the point, not a shortcut. Anything other than
  // 0/1 is a tool failure and blocks.
  if (diff.status === 0) {
    console.log(`✅ arch: no new ${FAIL_ON}+ architecture findings (baseline ratchet)`);
    return 0;
  }
  if (diff.status === 1) {
    console.error(`❌ BLOCKED - new ${FAIL_ON}+ architecture findings (baseline ratchet mode)`);
    console.error('  Fix the findings above, or refresh the baseline with:');
    console.error(`    npx ${ARCHLINT_PACKAGE} snapshot -o ${BASELINE_FILE}`);
    return 1;
  }
  console.error(`❌ ERROR - archlint diff exited ${diff.status}; tool failure is treated as blocking (never a silent pass)`);
  return 1;
}

function runBuiltinScan(projectRoot, resolved, currentRef) {
  const baselinePath = path.join(projectRoot, BASELINE_FILE);
  const policyOff = process.env.XP_GATE_POLICY_MODE === 'off';
  if (!policyOff && fs.existsSync(baselinePath)) {
    return runBaselineRatchet(projectRoot, resolved, baselinePath, currentRef);
  }

  console.log('[xp-gate arch] Zero-tolerance mode — no .architecture-baseline.json; blocking any high/critical finding');
  const scan = runArchlint(resolved, ['scan', '.', '--format', 'json', '--quiet'], {
    cwd: projectRoot,
    capture: true,
  });
  if (!scan.ok) return 1;
  // Empirically verified against @archlinter/cli 0.16.0: the JSON scan exits 1
  // exactly when high/critical findings exist (0 findings -> 0, medium-only ->
  // 0, any high -> 1); the table format always exits 0. Any other non-zero
  // status is a tool failure, never a verdict. The observation is bounded to
  // the PINNED release (step 1 of resolveArchlint, REQ-4), and
  // __tests__/arch.test.js re-runs that real binary, so a semantic change
  // fails tests instead of silently misreading the gate.
  if (scan.status !== 0 && scan.status !== 1) {
    console.error(`❌ ERROR - archlint scan exited ${scan.status}; tool failure is treated as blocking (never a silent pass)`);
    if (scan.stderr) process.stderr.write(scan.stderr);
    return 1;
  }
  // #590: give the verdict the two facts it needs to judge its own grade — how many
  // source files the project has, and which language dominates it. Without them a scan
  // of 1-of-140 files still reports 10.0/Excellent, which is the vacuous pass this
  // issue is about.
  const verdict = verdictFromScanJson(scan.stdout, projectScanContext(projectRoot));
  if (verdict.parseError) {
    console.error(`❌ ERROR - ${verdict.parseError}; tool failure is treated as blocking (never a silent pass)`);
    return 1;
  }
  printScanSummary(verdict);
  return zeroToleranceVerdict(verdict, scan.status, projectRoot);
}

/**
 * The verdict once a zero-tolerance scan parsed cleanly.
 *
 * Extracted from `runBuiltinScan` so each claim below is one branch instead of one
 * stanza, and so the C# note (#958) has a home that is not buried under the scan.
 *
 * @param {object} verdict parse result from `verdictFromScanJson`
 * @param {number} scanStatus archlint's own exit status
 * @param {string} projectRoot repository root, for the C# capability probe
 * @returns {number} exit code
 */
function zeroToleranceVerdict(verdict, scanStatus, projectRoot) {
  if (verdict.blocking > 0) {
    console.error(`❌ BLOCKED - ${verdict.blocking} high/critical architecture finding(s) (zero-tolerance mode)`);
    return 1;
  }
  if (scanStatus === 1) {
    // archlint signalled failure but the parsed report shows no high/critical
    // finding — never silently pass on a verdict we cannot reproduce.
    console.error('❌ ERROR - archlint exited 1 but no high/critical finding was parsed; treating as blocking (fail-closed)');
    return 1;
  }
  // #945: "archlint found nothing" and "archlint could not look" are different
  // claims, and this line used to make only the first one.
  //
  // Measured in the issue on a Java project: archlint has no Java detector, so it
  // analysed 3 of 357 files. `printScanSummary` said "Grade withheld: ... did not
  // cover java", and the very next line said
  //
  //     ✅ arch: no high/critical architecture findings ...
  //
  // A user who pre-checks with `xp-gate arch` sees the green and commits; the hook
  // then BLOCKs on a layer violation. The CLI was more permissive than the gate it
  // previews, which is the wrong direction for a pre-check.
  //
  // 4 is GATE_NOT_CHECKED_EXIT (see lib/check.js): a distinct code, so a caller can
  // tell "not measured" from "measured and clean" without parsing prose.
  if (verdict.coverageGap) {
    console.log(
      `⏭️  NOT CHECKED - arch: architecture was NOT measured for this project's language. `
        + `${verdict.total} finding(s) reported over the files archlint could analyse; `
        + 'that is not evidence of a clean architecture.',
    );
    console.log('   This is the same verdict the pre-commit hook reaches for languages archlint');
    console.log('   has no detector for. Do not read it as a pass.');
    printDotnetCapabilityNote(projectRoot);
    return GATE_NOT_CHECKED_EXIT;
  }
  console.log(`✅ arch: no high/critical architecture findings (zero-tolerance mode; ${verdict.total} finding(s) reported)`);
  return 0;
}

/**
 * The C# capability note for a .NET project (#958), or nothing at all.
 *
 * Only printed for projects that have .NET build files: a TypeScript repository must
 * not be told to add a `arch-csharp.yaml`. Silence for every other project keeps the
 * note worth reading.
 *
 * @param {string} projectRoot repository root
 */
function printDotnetCapabilityNote(projectRoot) {
  const state = dotnetArchitectureState(projectRoot);
  if (state.applies && state.hint) console.log(state.hint);
}

/**
 * Opt-in legacy path (`--use-config <file>`): the file is passed straight to
 * archlint as `--config`. archlint validates its own schema, so pre-0.16 files
 * (this repo's architecture.yaml `rules:` block) are rejected by archlint
 * itself — schema-version responsibility sits with the user who opts in.
 */
function runWithConfig(configPath, projectRoot, resolved) {
  console.warn(`[xp-gate arch] NOTE: opt-in config path — passing ${configPath} to archlint --config.`);
  // #958: `arch-csharp.yaml` is xp-gate's own opt-in for the Gate 6 C# arm (#717), not
  // an archlint schema. archlint validates its own config, so pointing it at this file
  // fails for a reason the user cannot act on — say which file this is and where it is
  // actually read, instead of letting archlint report a schema error about it.
  if (/^arch-csharp\.ya?ml$/.test(path.basename(configPath))) {
    console.warn('  That file configures the pre-commit G-ARCH C# arm (dotnet test architecture suites),');
    console.warn('  not archlint — archlint has no C# detector and will reject its schema.');
    console.warn('  It is read automatically from arch-csharp.yaml or .xp-gate/arch-csharp.yaml.');
  }
  console.warn('  archlint validates its own config schema; pre-0.16 files (e.g. an architecture.yaml');
  console.warn('  with a `rules:` block) are rejected by archlint itself. The default built-in-rules');
  console.warn('  path needs no config at all.');
  const scan = runArchlint(resolved, ['scan', '.', '--config', configPath], { cwd: projectRoot });
  if (!scan.ok) return 1;
  return scan.status;
}

/**
 * The explicit `--use-config` / `--config` path from argv, or a controlled exit.
 *
 * Returns `{ config }` when parsing succeeded (`config` may be null when neither flag
 * was given), or `{ exit }` when the invocation itself was wrong.
 *
 * @param {string[]} args CLI arguments
 * @returns {{config?: string|null, exit?: number}}
 */
function parseArchArgs(args) {
  const useConfigIdx = args.indexOf('--use-config');
  const legacyIdx = args.indexOf('--config');
  if (useConfigIdx >= 0 && legacyIdx >= 0) {
    console.error('[xp-gate arch] ERROR: pass either --use-config or --config, not both');
    return { exit: 1 };
  }
  if (legacyIdx >= 0) {
    console.warn('[xp-gate arch] NOTE: --config is deprecated; use --use-config (same behavior, clearer intent)');
  }
  const configIdx = useConfigIdx >= 0 ? useConfigIdx : legacyIdx;
  if (configIdx < 0) return { config: null };
  const config = args[configIdx + 1];
  if (!config || config.startsWith('--')) {
    console.error(`[xp-gate arch] ERROR: ${useConfigIdx >= 0 ? '--use-config' : '--config'} requires a file path`);
    return { exit: 1 };
  }
  return { config };
}

/**
 * The architecture config must exist unless the caller passed one explicitly, or the
 * project opted out with `.architecture-skip`.
 *
 * Architecture config is REQUIRED, exactly as gate-6-entry.sh says: without an
 * explicit constraint file there is nothing to validate against, and a scan that
 * scores 1.3/10 "Critical" while reporting "no high/critical findings" is the worst
 * kind of green -- a number nobody can act on, printed next to a checkmark.
 *
 * Measured before this check existed, on a repo holding only package.json and two
 * .ts files:
 *
 *   git commit      -> ❌ ARCHITECTURE CONFIG MISSING - COMMIT BLOCKED
 *   xp-gate check 6  -> ✅ arch: no high/critical architecture findings, exit 0
 *
 * `check 6` is the command a user runs to PRE-FLIGHT the gate, so being more forgiving
 * than the gate it previews is precisely backwards.
 *
 * @param {string} projectRoot repository root
 * @returns {number|null} an exit code when the invocation must stop, null to continue
 */
function checkArchitectureConfigPresent(projectRoot) {
  const CONFIG_NAMES = ['.archlint.yaml', 'architecture.yaml', '.architecturerc'];
  if (CONFIG_NAMES.some((name) => fs.existsSync(path.join(projectRoot, name)))) return null;
  // The hook's escape valve, honoured here too so the two agree.
  if (fs.existsSync(path.join(projectRoot, '.architecture-skip'))) {
    console.warn('[xp-gate arch] ⚠️  Architecture config missing but .architecture-skip present — skipping.');
    return 0;
  }
  console.error('');
  console.error('[xp-gate arch] ❌ ARCHITECTURE CONFIG MISSING');
  console.error(`[xp-gate arch]    Required: one of ${CONFIG_NAMES.join(' / ')} in ${projectRoot}`);
  console.error('[xp-gate arch]    Without it there are no declared constraints to validate against.');
  console.error('[xp-gate arch]    Quick fix: npx archlint init --no-interactive');
  console.error('[xp-gate arch]    Or accept that it is not checked: create .architecture-skip');
  return 1;
}

function arch(args, rootOverride) {
  const parsed = parseArchArgs(args);
  if (parsed.exit !== undefined) return Promise.resolve(parsed.exit);
  const config = parsed.config ?? null;
  const refIdx = args.indexOf('--current-ref');
  const currentRef = refIdx >= 0 ? args[refIdx + 1] : null;

  const projectRoot = findProjectRoot(rootOverride || process.cwd());

  // Only when no explicit --use-config/--config was given: an explicit path is
  // already validated below, and second-guessing it here would block a
  // deliberate one-off scan.
  if (!config) {
    const blocked = checkArchitectureConfigPresent(projectRoot);
    if (blocked !== null) return Promise.resolve(blocked);
  }

  const resolved = resolveArchlint(projectRoot);

  if (config) {
    const configPath = path.resolve(process.cwd(), config);
    if (!fs.existsSync(configPath)) {
      console.error(`[xp-gate arch] ERROR: config file not found: ${config}`);
      return Promise.resolve(1);
    }
    return Promise.resolve(runWithConfig(configPath, projectRoot, resolved));
  }

  console.log(`[xp-gate arch] Project root: ${projectRoot}`);
  console.log(`[xp-gate arch] archlint: ${resolved.source}${resolved.script ? ` (${resolved.script})` : ''}`);
  return Promise.resolve(runBuiltinScan(projectRoot, resolved, parsed.currentRef));
}

const { generateLayerConfigs, checkLayerConfigs } = require('./layer-contract.js');
const { normalizeViolations, parseToolOutput, checkVerdict, loadBaseline, saveBaseline, violationKey } = require('./layer-contract-check.js');

/** Native tools for each supported language, with the contract config they read. */
const LAYER_TOOLS = {
  python: { cmd: 'lint-imports', config: '.importlinter' },
  typescript: { cmd: 'depcruise', config: '.dependency-cruiser.js' },
};

/**
 * `xp-gate arch check [--contract <file>] [--write-baseline] [root]` (#690 AC-4/5/6/7).
 *
 * AC-7: with no .layer-contract.yaml, fall back to the existing built-in scan.
 * With a contract, run each declared language's tool (SKIP when unavailable —
 * a missing tool must never report a clean result), normalize violations, and
 * apply the ratchet: only NEW error-level violations block. `--write-baseline`
 * re-records the current set. `deps` injects tool probing/running for tests.
 */
/** Parse arch-check args into writeBaseline/root/contractPath. */
function parseArchCheckArgs(args) {
  const writeBaseline = args.includes('--write-baseline');
  const ci = args.indexOf('--contract');
  const contractFile = ci >= 0 ? args[ci + 1] : '.layer-contract.yaml';
  const positional = args.filter((a, i) => {
    if (a.startsWith('--')) return false;
    if (ci >= 0 && i === ci + 1) return false;
    if (i > 0 && (args[i - 1] === '--use-config' || args[i - 1] === '--config')) return false;
    return true;
  });
  const root = path.resolve(positional[0] || process.cwd());
  return { writeBaseline, root, contractPath: path.resolve(root, contractFile) };
}

/** Read and parse the layer contract; null on failure (already reported). */
function loadLayerContract(contractPath) {
  let text;
  try { text = fs.readFileSync(contractPath, 'utf8'); }
  catch (err) { console.error(`[xp-gate arch check] cannot read contract: ${err.message}`); return null; }
  const { parseContract } = require('./layer-contract.js');
  let contract;
  try { contract = parseContract(text); }
  catch (err) { console.error(`[xp-gate arch check] ${err.message}`); return null; }
  return { text, contract };
}

/** Resolve the probe/runTool functions from deps or defaults. */
function resolveArchTools(deps, root) {
  const probe = deps.probe || ((cmd) => {
    try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
  });
  const spawn = deps.spawnSync || spawnSync;
  const runTool = deps.runTool || ((cmd, cfg) => {
    const argv = cmd === 'depcruise' ? ['--config', cfg, '--output-type', 'json', 'src'] : ['--config', cfg];
    // Tools exit nonzero when they FIND violations — data, not a crash; spawnSync
    // captures stdout regardless of exit code; parseToolOutput decides.
    const res = spawn(cmd, argv, { cwd: root, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES });
    if (res.error) throw new Error(`${cmd} could not run: ${res.error.message}`);
    return parseToolOutput(cmd, res.stdout || '', res.status || 0);
  });
  return { probe, runTool };
}

/** Run layer tools for all contract languages; null on tool failure. */
function runLayerScan(contract, probe, runTool, root) {
  const all = [];
  const skipped = [];
  for (const lang of contract.languages) {
    const tool = LAYER_TOOLS[lang];
    if (!tool) { skipped.push(lang); continue; }
    if (!probe(tool.cmd)) { skipped.push(lang); continue; }
    let rows;
    try { rows = runTool(tool.cmd, path.join(root, tool.config)); }
    catch (err) { console.error(`[xp-gate arch check] ${tool.cmd} failed: ${err.message}`); return null; }
    all.push(...normalizeViolations(tool.cmd, rows, contract.severity));
  }
  return { all, skipped };
}

/** No layer contract: forward --use-config/--config to the built-in scan. */
function fallbackArchScan(args, root) {
  console.log('[xp-gate arch check] no layer contract — falling back to built-in scan');
  const forwarded = [];
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--use-config' || args[i] === '--config') && i + 1 < args.length) {
      forwarded.push(args[i], args[i + 1]);
      i += 1;
    }
  }
  return arch(forwarded, root);
}

function archCheck(args = [], deps = {}) {
  const { writeBaseline, root, contractPath } = parseArchCheckArgs(args);

  // AC-7: no contract → unchanged behavior, scanning the requested root.
  if (!fs.existsSync(contractPath)) return fallbackArchScan(args, root);

  const loaded = loadLayerContract(contractPath);
  if (loaded === null) return Promise.resolve(1);
  const { text, contract } = loaded;

  // FC-02: the contract is the source of truth — its generated configs must be
  // in sync before we trust them. A stale/hand-edited config fails closed.
  const drifted = deps.checkDrift ? deps.checkDrift(root, text) : (checkLayerConfigs(root, text) !== 0);
  if (drifted) {
    console.error('[xp-gate arch check] generated configs are out of sync with the contract — run `xp-gate arch generate`');
    return Promise.resolve(1);
  }

  const { probe, runTool } = resolveArchTools(deps, root);
  const scan = runLayerScan(contract, probe, runTool, root);
  if (scan === null) return Promise.resolve(1);
  const { all, skipped } = scan;

  const baselinePath = path.join(root, BASELINE_FILES.layerContract);
  if (writeBaseline) {
    if (skipped.length) {
      console.error(`[xp-gate arch check] refusing to rewrite baseline: tool(s) skipped: ${skipped.join(', ')}`);
      return Promise.resolve(1);
    }
    try {
      saveBaseline(baselinePath, all.map(violationKey));
    } catch (err) {
      console.error(`[xp-gate arch check] ${err.message}`);
      return Promise.resolve(1);
    }
    console.log(`[xp-gate arch check] baseline recorded (${all.length} violation(s))`);
    return Promise.resolve(0);
  }

  const baseline = loadBaseline(baselinePath);
  const verdict = checkVerdict(all, baseline);
  console.log(`[xp-gate arch check] ${verdict.report.total} violation(s), ${verdict.report.blocking} blocking, ${verdict.report.warnings} warning(s)`);
  if (skipped.length) console.log(`[xp-gate arch check] SKIP (tool unavailable): ${skipped.join(', ')}`);
  for (const v of verdict.blocking) console.error(`  BLOCK ${v.file}:${v.line} ${v.type} [${v.tool}]`);
  for (const v of verdict.warnings) console.log(`  WARN ${v.file}:${v.line} ${v.type} [${v.tool}]`);
  return Promise.resolve(verdict.blocking.length ? 1 : 0);
}


/**
 * `xp-gate arch generate [--check] [--contract <file>] [root]` (#690).
 * Reads .layer-contract.yaml, writes (or checks) native tool configs.
 * Returns an exit code synchronously; caller turns it into process exit.
 */
function archGenerate(args = []) {
  const check = args.includes('--check');
  const ci = args.indexOf('--contract');
  const contractFile = ci >= 0 ? args[ci + 1] : '.layer-contract.yaml';
  const positional = args.filter((a, i) => !a.startsWith('--') && !(ci >= 0 && i === ci + 1));
  const root = path.resolve(positional[0] || process.cwd());
  const contractPath = path.resolve(root, contractFile);
  if (!fs.existsSync(contractPath)) {
    console.error(`[xp-gate arch generate] no layer contract: ${contractPath}`);
    return 1;
  }
  let text;
  try {
    text = fs.readFileSync(contractPath, 'utf8');
  } catch (err) {
    console.error(`[xp-gate arch generate] cannot read contract: ${err.message}`);
    return 1;
  }
  if (check) {
    try {
      const rc = checkLayerConfigs(root, text);
      if (rc === 0) console.log('[xp-gate arch generate] generated configs in sync');
      else console.error('[xp-gate arch generate] generated configs are stale — run `xp-gate arch generate`');
      return rc;
    } catch (err) {
      console.error(`[xp-gate arch generate] ${err.message}`);
      return 1;
    }
  }
  try {
    const paths = generateLayerConfigs(root, text);
    console.log(`[xp-gate arch generate] wrote ${paths.length} config(s): ${paths.map((p) => path.basename(p)).join(', ')}`);
    return 0;
  } catch (err) {
    console.error(`[xp-gate arch generate] ${err.message}`);
    return 1;
  }
}

module.exports = {
  arch,
  archGenerate,
  archCheck,
  // Test seams (anti-noop verification needs to reach the resolution and
  // verdict layers without shelling out; see __tests__/arch.test.js).
  __internals: {
    findProjectRoot,
    binEntryFromPackageDir,
    resolveArchlint,
    verdictFromScanJson,
    analysisCoverageGap,
    projectScanContext,
    quoteForShell,
    stripExtendedPrefix,
    archlintInvocation,
    reportLaunchFailure,
    runBaselineRatchet,
    stagedSnapshotRef,
    runBuiltinScan,
    runWithConfig,
    dotnetArchitectureState,
    archCsharpConfigPath,
    printScanSummary,
    BLOCKING_SEVERITIES,
    BASELINE_FILE,
  },
};
