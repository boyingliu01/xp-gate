/**
 * Collect the gate thresholds that actually block a commit, from the files that
 * define them (#652).
 *
 * Why generated rather than hand-written: BUILD-phase docs used to say "there are
 * gates 0-11" without saying what the numbers are. The numbers live in
 * `.principlesrc`, `jscpd.conf.json`, `.ccn-baseline.json` and the hook itself. A
 * hand-copied table is correct on the day it is written and wrong on the day
 * someone tunes a threshold — and a self-check list that lies is worse than none,
 * because it teaches the wrong rule and then contradicts it at commit time.
 *
 * Every rule therefore carries an `evidence` pointer, so "the limit is 50" can be
 * checked or argued with instead of being indistinguishable from a guess.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * #609 §19 / 指南: stable, machine-readable rule numbers `XPG-<CAT>-<NNN>`.
 *
 * These are the canonical identifiers that exceptions and audit rows cite. They
 * are a CURATED table (not derived from a hash) so a rule keeps its number across
 * threshold edits and reorderings — a renumbered rule would silently break every
 * exception that referenced it. Unpinned rules (e.g. a new .principlesrc rule)
 * get a deterministic, collision-free number from a reserved block; the test
 * suite asserts global uniqueness and stability.
 */
const RULE_NUMBERS = {
  'boy-scout.new-file': 'XPG-BS-001',
  'ccn.warn': 'XPG-CCN-005',
  'ccn.block': 'XPG-CCN-010',
  'duplication.jscpd': 'XPG-DUP-001',
  'clean-code.code-duplication': 'XPG-CC-001',
  'clean-code.deep-nesting': 'XPG-CC-002',
  'clean-code.god-class': 'XPG-CC-003',
  'clean-code.large-file': 'XPG-CC-004',
  'clean-code.long-function': 'XPG-CC-005',
  'clean-code.missing-error-handling': 'XPG-CC-006',
  'clean-code.magic-numbers': 'XPG-CC-007',
  'clean-code.too-many-params': 'XPG-CC-008',
  'clean-code.unused-imports': 'XPG-CC-009',
  'solid.dip': 'XPG-SOLID-001',
  'solid.isp': 'XPG-SOLID-002',
  'solid.lsp': 'XPG-SOLID-003',
  'solid.ocp': 'XPG-SOLID-004',
  'solid.srp': 'XPG-SOLID-005',
  'coverage.floor': 'XPG-COV-001',
  'coverage.diff-lines': 'XPG-COV-002',
  'coverage.diff-branches': 'XPG-COV-003',
  'coverage.critical-lines': 'XPG-COV-004',
  'coverage.critical-branches': 'XPG-COV-005',
  'gate5.new-ts-test': 'XPG-TEST-001',
  'mirror.sync': 'XPG-MIR-001',
  'test.required-annotations': 'XPG-TST-001',
  'clean-code.many-exports': 'XPG-CC-011',
  'arch.autowiredField': 'XPG-ARCH-011',
  'arch.controller': 'XPG-ARCH-012',
  'arch.csharpCastAudit': 'XPG-ARCH-013',
  'arch.domain-event': 'XPG-ARCH-014',
  'arch.domainBusinessMethod': 'XPG-ARCH-015',
  'arch.domainFieldVisibility': 'XPG-ARCH-016',
  'arch.domainIdentifier': 'XPG-ARCH-017',
  'arch.domainInjection': 'XPG-ARCH-018',
  'arch.domainPublicSetter': 'XPG-ARCH-019',
  'arch.dto-layering': 'XPG-ARCH-020',
  'arch.enumNaming': 'XPG-ARCH-021',
  'arch.handler': 'XPG-ARCH-022',
  'arch.manager': 'XPG-ARCH-023',
  'arch.processor': 'XPG-ARCH-024',
  'arch.repository': 'XPG-ARCH-025',
  'arch.service': 'XPG-ARCH-026',
  'arch.serviceMethodCount': 'XPG-ARCH-027',
  'arch.util-service': 'XPG-ARCH-028',
  'arch.valueObjectFinalFields': 'XPG-ARCH-029',
};

const RULE_CATEGORIES = {
  'clean-code': 'CC',
  solid: 'SOLID',
  'boy-scout': 'BS',
  ccn: 'CCN',
  duplication: 'DUP',
  coverage: 'COV',
  gate5: 'TEST',
  mirror: 'MIR',
  test: 'TST',
};

/** Width of a generated rule category code. */
const CATEGORY_CODE_WIDTH = 8;
/** Generated rule numbers start at 100; 001-099 are curated. */
const FIRST_GENERATED_RULE_NUMBER = 100;
const MAX_RULE_NUMBER = 999;
/** Thresholds surfaced in the rule catalogue. */
const CCN_WARN_THRESHOLD = 5;
const LONG_FUNCTION_THRESHOLD = 50;
const DEEP_NESTING_THRESHOLD = 4;
function loadPrinciplesDefaults() {
  const candidates = [
    path.resolve(__dirname, '../principles/default-rules.json'),
    path.resolve(__dirname, '../../principles/default-rules.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8'));
  }
  throw new Error('gate-rules: cannot locate principles/default-rules.json');
}
const PRINCIPLES_DEFAULTS = loadPrinciplesDefaults();
const PRINCIPLES_SEVERITIES = ['error', 'warning', 'info'];
/** Sort rank used when a severity is unknown. */
const DEFAULT_SEVERITY_RANK = 3;
/** Per collectGateRules call memo for git/find subprocess lookups. */
let lookupCache = null;
function cachedLookup(key, compute) {
  if (lookupCache === null) return compute();
  if (!lookupCache.has(key)) lookupCache.set(key, compute());
  return lookupCache.get(key);
}

/**
 * Validate the curated table at load time (AR-02): duplicate numbers, malformed
 * numbers, or a curated number inside the reserved 001-010 range that overlaps
 * generated allocation would all silently break the uniqueness guarantee. Fail
 * loudly at require-time rather than trusting a hand-maintained table.
 */
function validateRuleNumbers(table) {
  const seen = new Set();
  for (const [id, number] of Object.entries(table)) {
    if (!/^XPG-[A-Z]+-\d{3}$/.test(number)) {
      throw new Error(`XPG rule number for '${id}' is malformed: '${number}'`);
    }
    if (seen.has(number)) {
      throw new Error(`XPG rule number '${number}' is duplicated in the curated table`);
    }
    seen.add(number);
    // Curated numbers must stay in 001-099; generated allocation starts at 100.
    const suffix = Number(number.slice(number.lastIndexOf('-') + 1));
    if (suffix < 1 || suffix > 99) {
      throw new Error(`XPG rule number '${number}' for '${id}' is outside the curated 001-099 range`);
    }
  }
  return true;
}
validateRuleNumbers(RULE_NUMBERS);

/**
 * Assign a number to every rule, collision-free and stable.
 *
 * Pinned rules keep their curated number. Unpinned rules are grouped by category, sorted by id, and assigned
 * `XPG-<CAT>-<NNN>` from the reserved 100-999 range. Curated entries occupy
 * 001-099, so curated and generated ranges stay disjoint. Tests assert
 * global uniqueness, stability, and explicit exhaustion failure.
 */
function assignRuleNumbers(rules) {
  const used = new Set(Object.values(RULE_NUMBERS));
  const unpinned = rules.filter((r) => !RULE_NUMBERS[r.id]);
  const byCategory = new Map();
  for (const r of unpinned) {
    const group = String(r.id).split('.')[0];
    const category = RULE_CATEGORIES[group] || String(group).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CATEGORY_CODE_WIDTH) || 'MISC';
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(r);
  }
  for (const [category, group] of byCategory) {
    group.sort((a, b) => a.id.localeCompare(b.id));
    let n = FIRST_GENERATED_RULE_NUMBER; // 001-099 reserved for curated numbers; generated starts at 100
    for (const r of group) {
      let number;
      do {
        if (n > MAX_RULE_NUMBER) {
          throw new Error(`XPG-${category}: rule number space exhausted (${group.length} rules in category)`);
        }
        number = `XPG-${category}-${String(n).padStart(3, '0')}`;
        n += 1;
      } while (used.has(number)); // skip any collision defensively
      used.add(number);
      r.ruleNumber = number;
    }
  }
  for (const r of rules) if (RULE_NUMBERS[r.id]) r.ruleNumber = RULE_NUMBERS[r.id];
  return rules;
}

/** Read and parse a JSON file, or null when absent/unreadable. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Normalise severity spellings.
 *
 * The config files and the hook do not agree: `.principlesrc` says `warning`,
 * Gate 3's boundary is `warn`, and both mean the same thing. Carrying two spellings
 * into one list would make it look like two different severities exist.
 */
function normaliseSeverity(value) {
  if (value === 'warning') return 'warn';
  // Gate 4 blocks on severity=error; catalogue it as block rather than warn.
  if (value === 'error') return 'block';
  if (value === 'block' || value === 'warn' || value === 'info') return value;
  return 'warn';
}

/** Merge one user rule entry over its built-in default (validated fields only). */
function mergePrincipleRule(base, user) {
  const merged = { ...base };
  if (!user || typeof user !== 'object') return merged;
  if (typeof user.enabled === 'boolean') merged.enabled = user.enabled;
  if (PRINCIPLES_SEVERITIES.includes(user.severity)) merged.severity = user.severity;
  if (typeof user.threshold === 'number' && Number.isFinite(user.threshold)) merged.threshold = user.threshold;
  if (typeof user.methodThreshold === 'number' && Number.isFinite(user.methodThreshold)) {
    merged.methodThreshold = user.methodThreshold;
  }
  return merged;
}

/** `git rev-parse --show-toplevel` with a bound, or null. */
function gitToplevel(cwd) {
  return cachedLookup(`toplevel:${cwd}`, () => {
    try {
      const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000,
      }).trim();
      return out || null;
    } catch {
      return null;
    }
  });
}

/** Locate `.principlesrc` the way src/principles/config.ts does: git toplevel, then cwd. */
function principlesConfigFile(cwd) {
  const top = gitToplevel(cwd);
  if (top) {
    const topFile = path.join(top, '.principlesrc');
    if (fs.existsSync(topFile)) return topFile;
  }
  const cwdFile = path.join(cwd, '.principlesrc');
  return fs.existsSync(cwdFile) ? cwdFile : null;
}

/**
 * Effective principles rules: built-in defaults merged with `.principlesrc`,
 * matching src/principles/config.ts (unknown keys are ignored, invalid values
 * keep the default, `enabled:false` skips the rule). Only built-in ids are
 * emitted, so config key text can never become a rule id. An existing config
 * that cannot be read as a JSON object is an error (config.ts throws too).
 */
function loadPrinciplesUserGroups(cwd) {
  const configFile = principlesConfigFile(cwd);
  if (configFile === null) return {};
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (error) {
    throw new Error(`cannot use the config at ${configFile}: ${error.message}`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`cannot use the config at ${configFile}: must contain a JSON object`);
  }
  return cfg.rules && typeof cfg.rules === 'object' ? cfg.rules : {};
}

function hasValidPrincipleOverride(user) {
  if (!user || typeof user !== 'object') return false;
  return typeof user.enabled === 'boolean'
    || PRINCIPLES_SEVERITIES.includes(user.severity)
    || (typeof user.threshold === 'number' && Number.isFinite(user.threshold))
    || (typeof user.methodThreshold === 'number' && Number.isFinite(user.methodThreshold));
}

function principleRuleEntry(group, name, base, userGroup) {
  const configured = Object.prototype.hasOwnProperty.call(userGroup, name)
    && userGroup[name] && typeof userGroup[name] === 'object';
  const user = configured ? userGroup[name] : null;
  const merged = mergePrincipleRule(base, user);
  if (merged.enabled === false) return null;
  const threshold = typeof merged.threshold === 'number'
    ? merged.threshold
    : (typeof merged.methodThreshold === 'number' ? merged.methodThreshold : null);
  const applied = configured && hasValidPrincipleOverride(user);
  return {
    id: `${group}.${name}`,
    source: 'principles',
    severity: normaliseSeverity(merged.severity),
    threshold,
    evidence: applied ? '.principlesrc (merged with built-in defaults)' : 'src/principles/default-rules.json (built-in default)',
    ruleNumberScheme: 'v2',
  };
}

function principlesRules(cwd) {
  const userGroups = loadPrinciplesUserGroups(cwd);
  const projectRoot = gitToplevel(cwd) || cwd;
  const includeArch = hasJvmOrDotnetProject(projectRoot);
  const out = [];
  for (const [group, defaults] of Object.entries(PRINCIPLES_DEFAULTS)) {
    if (group === 'arch' && !includeArch) continue;
    const rawGroup = userGroups[group];
    const userGroup = rawGroup && typeof rawGroup === 'object' ? rawGroup : {};
    for (const [name, base] of Object.entries(defaults)) {
      const entry = principleRuleEntry(group, name, base, userGroup);
      if (entry) out.push(entry);
    }
  }
  return out;
}

/**
 * Gate 2's duplicate-code rule.
 *
 * `githooks/pre-commit` prints "jscpd found duplicated code (warning, not blocking
 * by default)" -- this gate reports, it does not block. The BUILD-phase doc used to
 * claim "jscpd similarity >5% BLOCK", which sent people to refactor for a verdict
 * that never fires. A generated list must record what the hook does, not what the
 * old prose said.
 */
function jscpdRules(cwd) {
  const cfg = readJson(path.join(cwd, 'jscpd.conf.json'));
  // jscpd itself has no similarity threshold in this project's config and the hook
  // never compares a percentage. Reporting null says "no limit declared" instead of
  // inventing a number the hook does not enforce.
  const threshold = cfg && typeof cfg.threshold === 'number' ? cfg.threshold : null;
  return [
    {
      id: 'duplication.jscpd',
      source: 'jscpd',
      severity: 'info',
      threshold,
      evidence: 'githooks/pre-commit (Gate 2, advisory)',
    },
  ];
}

/** Gate 3 warn/block boundaries, which the hook itself owns. */
function ccnRules(cwd) {
  return [
    { id: 'ccn.warn', source: 'ccn', severity: 'warn', threshold: CCN_WARN_THRESHOLD, evidence: 'githooks/pre-commit (Gate 3)' },
    { id: 'ccn.block', source: 'ccn', severity: 'block', threshold: 10, evidence: 'githooks/pre-commit (Gate 3)' },
  ];
}

/** Boy Scout's structural rule. The line/nesting limits come from principlesRules. */
function boyScoutRules(cwd) {
  void cwd;
  return [
    {
      id: 'boy-scout.new-file',
      source: 'boy-scout',
      severity: 'block',
      threshold: 0,
      evidence: 'src/principles/boy-scout.ts',
    },
  ];
}

/** Read the optional test-profile YAML as lines, or null when absent. */
function readTestProfileLines(cwd) {
  try {
    return fs.readFileSync(path.join(cwd, '.xp-gate', 'test-profile.yaml'), 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
}

/**
 * Mirror `diff_coverage_threshold` in githooks/lib/diff-coverage.sh: take the
 * FIRST matching key line (`head -1`), strip everything through the first colon
 * plus following whitespace, remove quotes/spaces/CR, and reject empty or any
 * value containing a character outside [0-9.] (which the shell case falls back on).
 */
function profileOverride(lines, key) {
  if (!lines) return { value: null, ignored: false };
  const keyRe = new RegExp(`^[ \\t]*${key}[ \\t]*:`);
  const line = lines.find((l) => keyRe.test(l));
  if (line === undefined) return { value: null, ignored: false };
  const rawAfter = line.replace(/^[^:]*:[ \t\v\f]*/, '');
  const cleaned = rawAfter.replace(/["'\r ]/g, '');
  if (cleaned === '' || /[^0-9.]/.test(cleaned)) return { value: null, ignored: true };
  const numeric = Number(cleaned);
  return { value: Number.isFinite(numeric) ? numeric : cleaned, ignored: false };
}

/** Strip block and line comments before regex-reading a config file. */
function stripComments(raw) {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function numberFrom(text, re) {
  const m = String(text || '').match(re);
  return m ? Number(m[1]) : null;
}

/** Read a numeric field from a file, or null when unreadable/absent. */
function fileNumber(cwd, rel, re) {
  try {
    return numberFrom(fs.readFileSync(path.join(cwd, rel), 'utf8'), re);
  } catch {
    return null;
  }
}

/**
 * Collect .props/.csproj files up to `remaining` directory levels below cwd.
 * Mirrors `find . -maxdepth 3`: files directly in cwd are depth 1.
 */
function dotnetPropFiles(dir, remaining, out, deadline = Date.now() + 5000, root = dir) {
  if (Date.now() > deadline) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    if (entry.name === 'node_modules' && dir === root) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (remaining > 1) dotnetPropFiles(full, remaining - 1, out, deadline, root);
    } else if (entry.isFile() && (entry.name.endsWith('.props') || entry.name.endsWith('.csproj'))) {
      out.push(full);
    }
  }
  return out;
}

/** Read a numeric field from a regular file (no symlink/FIFO follow), else null. */
function regularFileNumber(file, re) {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return numberFrom(fs.readFileSync(file, 'utf8'), re);
  } catch {
    return null;
  }
}

/**
 * Candidate .props/.csproj paths in the same order as the hook's
 * `find . -maxdepth 3 ... | head -50`. On POSIX call find itself (bounded)
 * so order cannot drift and a hung mount cannot block the CLI; regular files
 * only, skipping .git/node_modules.
 */
function dotnetPropCandidates(cwd) {
  return cachedLookup(`dotnet:${cwd}`, () => {
    if (process.platform !== 'win32') {
      try {
        const out = execFileSync(
          'find',
          ['.', '-maxdepth', '3', '(', '-name', '*.props', '-o', '-name', '*.csproj', ')', '-type', 'f',
            '-not', '-path', './.git/*', '-not', '-path', './node_modules/*', '-print0'],
          { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
        );
        return out.split('\0').filter(Boolean).slice(0, 50);
      } catch {
        // fall through to the JS walk
      }
    }
    return dotnetPropFiles(cwd, 3, [], Date.now() + 5000, cwd).slice(0, 50).map((f) => `./${path.relative(cwd, f)}`);
  });
}

function dotnetCoverageFloor(cwd) {
  const re = /<(?:CoverageThreshold|Threshold)\s*>\s*([0-9]+)/;
  const rootProps = path.resolve(cwd, 'Directory.Build.props');
  const fromRoot = regularFileNumber(rootProps, re);
  if (fromRoot !== null) return { floor: fromRoot, evidence: 'Directory.Build.props CoverageThreshold' };
  for (const rel of dotnetPropCandidates(cwd)) {
    const file = path.resolve(cwd, rel);
    if (file === rootProps) continue;
    const value = regularFileNumber(file, re);
    if (value !== null) {
      const safeRel = rel.replace(/^\.\//, '').replace(/[^A-Za-z0-9._/-]/g, '_');
      return { floor: value, evidence: `${safeRel} Threshold` };
    }
  }
  return null;
}

const VITEST_CONFIG_FILES = ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mts'];
const PACKAGE_HOOKS_ROOT = path.resolve(__dirname, '..', 'hooks');

/** Evidence prefix: project checkout's githooks/ when present, else installed package hooks. */
function hookEvidencePrefix(cwd, rel) {
  const local = path.join(cwd, 'githooks');
  if (fs.existsSync(path.join(local, 'gate-entries', 'gate-5-entry.sh'))) {
    return `githooks/${rel} (candidate source; verify active hooks with xp-gate doctor)`;
  }
  return `xp-gate package hooks/${rel} (candidate source; verify active hooks with xp-gate doctor)`;
}

const COVERAGE_MANIFEST_FILES = [
  'package.json', 'pyproject.toml', '.coveragerc', 'go.mod', 'setup.cfg', 'setup.py',
  'pytest.ini', 'tox.ini', 'Makefile', 'deno.json', 'deno.jsonc', 'requirements.txt',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'Cargo.toml', 'composer.json',
  'Gemfile', 'Package.swift', 'mix.exs', 'pubspec.yaml', ...VITEST_CONFIG_FILES,
];

/** List tracked files via git, or null outside a git checkout. */
function gitListedFiles(cwd) {
  return cachedLookup(`listed:${cwd}`, () => {
    try {
      return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--full-name'], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
      }).split('\n').filter(Boolean);
    } catch {
      return null;
    }
  });
}

const TEST_PATH_PATTERN = /(^|\/)(__tests__|tests?|__test__|spec)\/|(^|\/)test_[^/]+\.py$|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|Tests?\.(java|cs|kt)$/;
const TEST_DIR_NAMES = new Set(['tests', 'test', '__tests__', '__test__', 'spec']);
const TEST_FILE_RE = /(?:^|[._-])(?:test|spec)(?:[._-]|$)|(?:Tests?)\.(?:cs|java|kt|ts|js)$/;

/** Bounded fallback for non-git fixture dirs: any test dir or test file. */
function scanForTestSignal(dir, remaining) {
  if (remaining < 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (TEST_DIR_NAMES.has(entry.name)) return true;
      if (remaining > 0 && scanForTestSignal(full, remaining - 1)) return true;
    } else if (TEST_FILE_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

function hasTestFiles(cwd) {
  const listed = gitListedFiles(cwd);
  if (listed) return listed.some((file) => TEST_PATH_PATTERN.test(file));
  return scanForTestSignal(cwd, 3);
}

/** Project has a coverage-capable toolchain declaration AND tests to run. */
function hasCoverageTooling(cwd) {
  const manifest = COVERAGE_MANIFEST_FILES.some((f) => fs.existsSync(path.join(cwd, f)))
    || dotnetPropCandidates(cwd).length > 0;
  return manifest && hasTestFiles(cwd);
}

/** Whether JVM/.NET sources or manifests are present (arch rules only apply there). */
const JVM_DOTNET_MANIFESTS = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];
const JVM_DOTNET_EXT = /\.(java|kt|kts|cs|fs|vb|sln)$/;

/** Bounded non-git fallback: any JVM/.NET source, solution or manifest file. */
function scanJvmDotnet(dir, remaining) {
  if (remaining < 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isDirectory()) {
      if (remaining > 0 && scanJvmDotnet(path.join(dir, entry.name), remaining - 1)) return true;
    } else if (JVM_DOTNET_EXT.test(entry.name) || entry.name.endsWith('.csproj')) {
      return true;
    }
  }
  return false;
}

function hasJvmOrDotnetProject(cwd) {
  const listed = gitListedFiles(cwd);
  if (listed) {
    return listed.some((file) => /\.(java|kt|kts|cs|fs|vb|sln)$/.test(file)
      || /(^|\/)(pom\.xml|build\.gradle|build\.gradle\.kts|settings\.gradle|settings\.gradle\.kts)$/.test(file)
      || file.endsWith('.csproj'));
  }
  if (JVM_DOTNET_MANIFESTS.some((f) => fs.existsSync(path.join(cwd, f)))) return true;
  return scanJvmDotnet(cwd, 3);
}

/**
 * Where to read hook bodies from: the developer checkout's githooks/ when this
 * project has one, otherwise the hook copy shipped with the installed package.
 */
function hookSourceRoot(cwd) {
  const local = path.join(cwd, 'githooks');
  if (fs.existsSync(path.join(local, 'gate-entries', 'gate-5-entry.sh'))) return local;
  return PACKAGE_HOOKS_ROOT;
}

/** Remove shell `#` comments so commented-out calls cannot be read as active. */
function stripShellComments(raw) {
  return String(raw)
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[ \t])#.*$/, '$1'))
    .join('\n');
}

/**
 * Mirror the hook's sed range: from the first line matching `thresholds: {`
 * through the first line containing `}`, take the first `lines: N`. The hook
 * reads the raw file (no comment stripping), so this does too.
 */
function vitestLinesThreshold(raw) {
  const lines = String(raw).split(/\r?\n/);
  const start = lines.findIndex((line) => /thresholds[ \t]*:[ \t]*\{/.test(line));
  if (start === -1) return null;
  for (let i = start; i < lines.length; i += 1) {
    const m = lines[i].match(/lines[ \t]*:[ \t]*(\d+)/);
    if (m) return Number(m[1]);
    if (lines[i].includes('}')) break;
  }
  return null;
}

/** TOML integer literal (underscores, hex/octal/binary prefixes) to a JS number, else null. */
function parseTomlIntegerValue(raw) {
  const cleaned = String(raw).replace(/_/g, '').trim();
  if (/^0x[0-9a-f]+$/i.test(cleaned)) return parseInt(cleaned.slice(2), 16);
  if (/^0o[0-7]+$/i.test(cleaned)) return parseInt(cleaned.slice(2), 8);
  if (/^0b[01]+$/i.test(cleaned)) return parseInt(cleaned.slice(2), 2);
  if (/^\d+$/.test(cleaned)) return Number(cleaned);
  return null;
}

/** Parse [tool.coverage.report] fail_under in JS (the hook tries Python tomllib first). */
function pyprojectCoverageFloor(cwd) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(cwd, 'pyproject.toml'), 'utf8');
  } catch {
    return null;
  }
  let section = '';
  let value = null;
  for (const line of raw.split(/\r?\n/)) {
    const header = line.trim().match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'tool.coverage.report') continue;
    const m = line.match(/^\s*fail_under\s*=\s*([^#]+?)\s*(?:#.*)?$/);
    if (m) {
      value = m[1].trim().replace(/^["']|["']$/g, '');
      break;
    }
  }
  if (value !== null) {
    const parsed = parseTomlIntegerValue(value);
    if (parsed !== null) {
      return { floor: parsed, evidence: 'pyproject.toml [tool.coverage.report] fail_under' };
    }
    return {
      floor: 80,
      evidence: `${hookEvidencePrefix(cwd, 'pre-commit')} _resolve_coverage_threshold (invalid pyproject fail_under -> default 80)`,
    };
  }
  const scan = raw.match(/^[ \t]*fail_under[ \t]*=[ \t]*([0-9]+)/m);
  if (scan) return { floor: Number(scan[1]), evidence: 'pyproject.toml fail_under (text scan)' };
  return null;
}

/** .coveragerc fail_under (grep prefix digits, as the hook does). */
function coveragercFloor(cwd) {
  try {
    const raw = fs.readFileSync(path.join(cwd, '.coveragerc'), 'utf8');
    const m = raw.match(/^[ \t]*fail_under[ \t]*=[ \t]*([0-9]+)/m);
    return m ? { floor: Number(m[1]), evidence: '.coveragerc fail_under' } : null;
  } catch {
    return null;
  }
}

/**
 * Mirror the precedence in `_resolve_coverage_threshold` (githooks/pre-commit):
 * pyproject fail_under -> .coveragerc -> vitest thresholds.lines ->
 * Directory.Build.props / *.props / *.csproj, and its 80 default for a project
 * whose manifest declares a coverage-capable toolchain.
 */
function resolveCoverageFloor(cwd) {
  const py = pyprojectCoverageFloor(cwd);
  if (py) return py;
  const coveragerc = coveragercFloor(cwd);
  if (coveragerc) return coveragerc;
  for (const name of VITEST_CONFIG_FILES) {
    try {
      const floor = vitestLinesThreshold(fs.readFileSync(path.join(cwd, name), 'utf8'));
      if (floor !== null) return { floor, evidence: `${name} coverage.thresholds.lines` };
    } catch {
      // try the next candidate
    }
  }
  const dotnet = dotnetCoverageFloor(cwd);
  if (dotnet) return dotnet;
  if (!hasCoverageTooling(cwd)) return null;
  return {
    floor: 80,
    evidence: `${hookEvidencePrefix(cwd, 'pre-commit')} _resolve_coverage_threshold (default 80)`,
  };
}

const DIFF_COVERAGE_KEYS = [
  'diff_coverage_lines',
  'diff_coverage_branches',
  'diff_coverage_critical_lines',
  'diff_coverage_critical_branches',
];

/**
 * The `diff_coverage_threshold <key> <fallback>` calls present in Gate 5's
 * entry, or null when the project ships no such calls.
 */
function readDiffCoverageCalls(cwd) {
  try {
    const root = hookSourceRoot(cwd);
    const sh = stripShellComments(fs.readFileSync(path.join(root, 'gate-entries', 'gate-5-entry.sh'), 'utf8'));
    const calls = {};
    for (const key of DIFF_COVERAGE_KEYS) {
      const m = sh.match(new RegExp(String.raw`diff_coverage_threshold\s+${key}\s+(\d+)`));
      if (m) calls[key] = Number(m[1]);
    }
    return Object.keys(calls).length > 0 ? calls : null;
  } catch {
    return null;
  }
}

/** Coverage floors enforced by Gate 5 and the changed-line gate. */
const DIFF_COVERAGE_RULE_KEYS = [
  ['coverage.diff-lines', 'diff_coverage_lines'],
  ['coverage.diff-branches', 'diff_coverage_branches'],
  ['coverage.critical-lines', 'diff_coverage_critical_lines'],
  ['coverage.critical-branches', 'diff_coverage_critical_branches'],
];

function coverageRules(cwd) {
  const out = [];
  const floorInfo = resolveCoverageFloor(cwd);
  if (floorInfo) {
    out.push({ id: 'coverage.floor', source: 'coverage', severity: 'block', threshold: floorInfo.floor, evidence: floorInfo.evidence });
  }
  if (!hasCoverageTooling(cwd)) return out;
  const calls = readDiffCoverageCalls(cwd);
  if (!calls) return out;
  const profile = readTestProfileLines(cwd);
  const baseEvidence = `${hookEvidencePrefix(cwd, 'gate-entries/gate-5-entry.sh')} (diff_coverage_threshold)`;
  for (const [id, key] of DIFF_COVERAGE_RULE_KEYS) {
    if (!(key in calls)) continue;
    const override = profileOverride(profile, key);
    const threshold = override.value !== null ? override.value : calls[key];
    let evidence = baseEvidence;
    if (override.value !== null) evidence += ' / .xp-gate/test-profile.yaml';
    else if (override.ignored) evidence += ' / .xp-gate/test-profile.yaml (declared value ignored by hook -> fallback)';
    out.push({ id, source: 'coverage', severity: 'block', threshold, evidence });
  }
  return out;
}

/** Gate 5a's new-file pairing rule and Gate 5c's annotation rule. */
function gate5Rules(cwd) {
  const out = [];
  const root = hookSourceRoot(cwd);
  const hasNode = fs.existsSync(path.join(cwd, 'package.json')) || fs.existsSync(path.join(cwd, 'tsconfig.json'));
  if (hasNode) {
    try {
      const sh = stripShellComments(fs.readFileSync(path.join(root, 'gate-entries', 'gate-5-entry.sh'), 'utf8'));
      if (/NEW_TS_FILES=|BLOCKED_TS_FILES/.test(sh)) {
        out.push({
          id: 'gate5.new-ts-test',
          source: 'gate5',
          severity: 'block',
          threshold: null,
          evidence: `${hookEvidencePrefix(cwd, 'gate-entries/gate-5-entry.sh')} (Gate 5a)`,
          guidance: '新增生产 .ts/.tsx 文件必须配同名测试：同目录 <name>.test.<ext> 或 <name>.spec.<ext>、同目录 __tests__/<name>.test.<ext> 或 .spec.<ext>、根目录 tests/ 或 test/ 下的同名 .test.<ext>/.spec.<ext>，或祖先目录 __tests__/ 下的 <name>.test.<ext>、<name>.spec.<ext>、*-<name>.test.<ext>、*-<name>.spec.<ext>（<ext> 与源文件一致）；.d.ts、配置/快照文件与字节镜像不计；文件名 index/types/interfaces/constants/__init__ 豁免；确实无需测试的文件可在顶部写 @no-test-required: <≥10字理由> 抑制（理由不足 10 字会被阻断）。',
        });
      }
    } catch {
      // hook body unreadable: no pairing rule claimed
    }
  }
  if (fs.existsSync(path.join(cwd, 'specification.yaml'))) {
    try {
      const lib = stripShellComments(fs.readFileSync(path.join(root, 'lib', 'gate-5c-alignment.sh'), 'utf8'));
      if (/gate_5c_alignment\s*\(\)\s*\{/.test(lib)) {
        out.push({
          id: 'test.required-annotations',
          source: 'test',
          severity: 'block',
          threshold: null,
          evidence: `${hookEvidencePrefix(cwd, 'lib/gate-5c-alignment.sh')} (@test REQ-XXX)`,
          guidance: '仅当 .sprint-state/phase-outputs/req-ids.json 存在且不比 specification.yaml 旧时检查：@test REQ-XXX 的 REQ ID 必须在 specification.yaml 中存在（否则 Gate 5c BLOCK）；未被注解的需求仅产生非阻断警告。',
        });
      }
    } catch {
      // hook body unreadable: no annotation rule claimed
    }
  }
  return out;
}

/** Repository-level mirror discipline (only when this repo has the mirror sync). */
function mirrorRules(cwd) {
  const sync = path.join(cwd, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
  const check = path.join(cwd, 'scripts', 'check-hook-mirror.sh');
  if (!fs.existsSync(sync) || !fs.existsSync(check)) return [];
  return [
    {
      id: 'mirror.sync',
      source: 'mirror',
      severity: 'block',
      threshold: null,
      evidence: 'src/npm-package/scripts/sync-package-content.js (/ synced by scripts/check-hook-mirror.sh)',
    },
  ];
}

/**
 * Collect every rule that can block or warn a commit.
 *
 * @param {{cwd?: string}} opts
 * @returns {Array<{id: string, source: string, severity: string, threshold: number|null, evidence: string}>}
 */
function collectGateRules(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  lookupCache = new Map();
  // Every source lookup uses the git toplevel when available (same as config.ts
  // and the hooks), so running from a subdirectory reads the repo's real files.
  const root = gitToplevel(cwd) || cwd;
  const rules = [
    ...principlesRules(cwd),
    ...jscpdRules(root),
    ...ccnRules(root),
    ...boyScoutRules(root),
    ...coverageRules(root),
    ...gate5Rules(root),
    ...mirrorRules(root),
  ];
  // #609 §19: attach stable, collision-free rule numbers from the same source
  // the report renders — so the number can never drift from the rule it names.
  assignRuleNumbers(rules);
  for (const r of rules) r.ruleNumberScheme = 'v2';
  // Stable order: blocking first, then warn/info, so a reader stops at what hurts.
  const rank = { block: 0, warn: 1, info: 2 };
  return rules.sort(
    (a, b) => (rank[a.severity] ?? DEFAULT_SEVERITY_RANK) - (rank[b.severity] ?? DEFAULT_SEVERITY_RANK) || a.id.localeCompare(b.id),
  );
}

/** Single-line a config-derived field and neutralise markdown cell/span syntax. */
function safeCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/`/g, "'")
    .replace(/\|/g, '/');
}

/** Render the checklist as markdown with an evidence column. */
function renderGateRules(rules) {
  const lines = ['| Rule | Number | Severity | Limit | Evidence |', '|---|---|---|---|---|'];
  for (const rule of rules) {
    lines.push(
      `| \`${safeCell(rule.id)}\` | \`${safeCell(rule.ruleNumber)}\` | ${safeCell(rule.severity)} | ${rule.threshold === null ? '—' : safeCell(rule.threshold)} | \`${safeCell(rule.evidence)}\` |`,
    );
  }
  return lines.join('\n');
}


/**
 * Render the compact generated card for BUILD agents (thresholds + evidence).
 * Generated from the same rules as the markdown table; config text is
 * single-lined so a rule id cannot forge extra bullet lines.
 */
function renderGateRulesCard(rules) {
  const lines = [
    '# xp-gate 生成的门禁规则清单（按严重度排序，BLOCK 优先）',
    '> 由 `xp-gate gate-rules --card` 从配置生成，勿手改；提交前运行 `xp-gate check . --changed --brief` 预检。',
    '> 编号方案 v2：curated 001-099 / 生成 100-999；迁移说明见 CHANGELOG 0.41.160。',
    '> 严重度为仓库级默认（内置默认 + .principlesrc 顶层值）；.principlesrc 的 overrides 可按路径降低严重度，禁用的规则不会出现。',
    '> coverage.floor 未声明时取 hook 默认 80，在 Gate 5 对检测到的语言运行覆盖率时适用。',
    '> hook 出处为候选源；实际生效钩子以 `xp-gate doctor` 为准。',
    '> coverage.* 阈值由覆盖率检查执行（Gate 5 / 全量回归），具体阶段以实际钩子配置为准。',
  ];
  for (const rule of rules) {
    const limit = rule.threshold === null ? '—' : safeCell(rule.threshold);
    lines.push(`- [${safeCell(rule.ruleNumber)}] (${safeCell(rule.severity)}) ${safeCell(rule.id)}: ${limit} | 出处: ${safeCell(rule.evidence)}`);
    if (rule.guidance) lines.push(`  ↳ 必须: ${safeCell(rule.guidance)}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { collectGateRules, renderGateRules, renderGateRulesCard, assignRuleNumbers, validateRuleNumbers, RULE_NUMBERS };
