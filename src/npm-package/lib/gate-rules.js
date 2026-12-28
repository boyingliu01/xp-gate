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
/** Generated rule numbers start at 011; 001-010 are curated. */
const FIRST_GENERATED_RULE_NUMBER = 11;
const MAX_RULE_NUMBER = 999;
/** Thresholds surfaced in the rule catalogue. */
const CCN_WARN_THRESHOLD = 5;
const LONG_FUNCTION_THRESHOLD = 50;
const DEEP_NESTING_THRESHOLD = 4;
/** Sort rank used when a severity is unknown. */
const DEFAULT_SEVERITY_RANK = 3;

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
    // Curated numbers must stay in 001-010; generated allocation starts at 011.
    const suffix = Number(number.slice(number.lastIndexOf('-') + 1));
    if (suffix < 1 || suffix > 10) {
      throw new Error(`XPG rule number '${number}' for '${id}' is outside the curated 001-010 range`);
    }
  }
  return true;
}
validateRuleNumbers(RULE_NUMBERS);

/**
 * Assign a number to every rule, collision-free and stable.
 *
 * Pinned rules keep their curated number. Unpinned rules (e.g. a new
 * .principlesrc rule) are grouped by category, sorted by id, and assigned
 * `XPG-<CAT>-<NNN>` from a reserved range (011+). Sorting makes it stable and
 * unique; the 001-010 range stays reserved for curated numbers. Tests assert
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
    let n = FIRST_GENERATED_RULE_NUMBER; // 001-010 reserved for curated numbers; generated starts at 011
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
  if (value === 'block' || value === 'warn' || value === 'info') return value;
  return 'warn';
}

/** Flatten `.principlesrc` rules into entries with source + evidence. */
function principlesRules(cwd) {
  const file = path.join(cwd, '.principlesrc');
  const cfg = readJson(file);
  if (!cfg || !cfg.rules) return [];
  const out = [];
  for (const group of Object.keys(cfg.rules)) {
    for (const [name, rule] of Object.entries(cfg.rules[group] || {})) {
      out.push({
        id: `${group}.${name}`,
        source: 'principles',
        severity: normaliseSeverity(rule.severity),
        // Not every rule is threshold-shaped (e.g. unused-imports); report the
        // one that exists rather than inventing a 0.
        threshold: typeof rule.threshold === 'number' ? rule.threshold : null,
        evidence: '.principlesrc',
      });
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

/** Boy Scout's structural limits, read from wherever they are configured. */
function boyScoutRules(cwd) {
  const out = [
    {
      id: 'boy-scout.new-file',
      source: 'boy-scout',
      severity: 'block',
      threshold: 0,
      evidence: 'src/principles/boy-scout.ts',
    },
  ];
  // The per-function line and nesting limits are principles rules; when
  // .principlesrc exists they are already listed by principlesRules, so only add
  // here when it does not (so the BUILD list never silently loses them).
  const cfg = readJson(path.join(cwd, '.principlesrc'));
  if (!cfg || !cfg.rules || !cfg.rules['clean-code']) {
    out.push(
      { id: 'clean-code.long-function', source: 'boy-scout', severity: 'warn', threshold: LONG_FUNCTION_THRESHOLD, evidence: 'defaults' },
      { id: 'clean-code.deep-nesting', source: 'boy-scout', severity: 'warn', threshold: DEEP_NESTING_THRESHOLD, evidence: 'defaults' },
    );
  }
  return out;
}


/** Read a key from the optional test-profile YAML without a runtime dependency. */
function readTestProfile(cwd) {
  try {
    const file = path.join(cwd, '.xp-gate', 'test-profile.yaml');
    const raw = fs.readFileSync(file, 'utf8');
    const out = {};
    for (const m of raw.matchAll(/^\s*([a-z_]+)\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*$/gm)) out[m[1]] = Number(m[2]);
    return out;
  } catch {
    return null;
  }
}

/** Parse the optional test-profile YAML (no runtime dependency). */
function profileNumber(profile, key, fallback) {
  return profile && typeof profile[key] === 'number' ? profile[key] : fallback;
}

/** Strip block and line comments before regex-reading a config file. */
function stripComments(raw) {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** Resolve the coverage floor from vitest config / coverage-threshold resolver. */
function resolveCoverageFloor(cwd) {
  let floor = 80;
  let evidence = 'githooks/gate-entries/gate-5-entry.sh (COVERAGE_THRESHOLD fallback)';
  try {
    const { resolveCoverageThreshold } = require('./coverage-threshold.js');
    const resolved = resolveCoverageThreshold({});
    if (resolved && typeof resolved.value === 'number') {
      floor = resolved.value;
      evidence = resolved.declared ? 'coverage-threshold.js' : 'coverage-threshold.js (implicit fallback)';
    }
  } catch {
    // keep the documented fallback below
  }
  try {
    const vitest = stripComments(fs.readFileSync(path.join(cwd, 'vitest.config.ts'), 'utf8'));
    const floorBlock = vitest.match(/floor\s*:\s*\{([\s\S]*?)\}/);
    const lines = floorBlock && floorBlock[1].match(/lines\s*:\s*(\d+)/);
    const declared = lines || vitest.match(/thresholds\s*:\s*\{[^{}]*?lines\s*:\s*(\d+)/);
    if (declared) {
      floor = Number(declared[1]);
      evidence = 'vitest.config.ts (coverage.thresholds.lines)';
    }
  } catch {
    // no vitest config readable, keep the resolved/fallback value
  }
  return { floor, evidence };
}

/** Read the changed-line thresholds from Gate 5's diff_coverage_threshold calls. */
function readDiffCoverageDefaults(cwd) {
  const defaults = { lines: 90, branches: 85, criticalLines: 95, criticalBranches: 90 };
  try {
    const sh = stripComments(fs.readFileSync(path.join(cwd, 'githooks', 'gate-entries', 'gate-5-entry.sh'), 'utf8'));
    const pick = (key, fallback) => {
      const m = sh.match(new RegExp(String.raw`diff_coverage_threshold\s+${key}\s+(\d+)`));
      return m ? Number(m[1]) : fallback;
    };
    defaults.lines = pick('diff_coverage_lines', defaults.lines);
    defaults.branches = pick('diff_coverage_branches', defaults.branches);
    defaults.criticalLines = pick('diff_coverage_critical_lines', defaults.criticalLines);
    defaults.criticalBranches = pick('diff_coverage_critical_branches', defaults.criticalBranches);
  } catch {
    // keep documented defaults
  }
  return defaults;
}

/** Coverage floors enforced by Gate 5 and the changed-line gate. */
function coverageRules(cwd) {
  const { floor, evidence } = resolveCoverageFloor(cwd);
  const defaults = readDiffCoverageDefaults(cwd);
  const profile = readTestProfile(cwd);
  const source = profile ? 'githooks/gate-entries/gate-5-entry.sh / .xp-gate/test-profile.yaml' : 'githooks/gate-entries/gate-5-entry.sh (diff_coverage_threshold)';
  return [
    { id: 'coverage.floor', source: 'coverage', severity: 'block', threshold: floor, evidence },
    { id: 'coverage.diff-lines', source: 'coverage', severity: 'block', threshold: profileNumber(profile, 'diff_coverage_lines', defaults.lines), evidence: source },
    { id: 'coverage.diff-branches', source: 'coverage', severity: 'block', threshold: profileNumber(profile, 'diff_coverage_branches', defaults.branches), evidence: source },
    { id: 'coverage.critical-lines', source: 'coverage', severity: 'block', threshold: profileNumber(profile, 'diff_coverage_critical_lines', defaults.criticalLines), evidence: source },
    { id: 'coverage.critical-branches', source: 'coverage', severity: 'block', threshold: profileNumber(profile, 'diff_coverage_critical_branches', defaults.criticalBranches), evidence: source },
  ];
}

/** Gate 5a's new-file pairing rule and Gate 5c's annotation rule. */
function gate5Rules(cwd) {
  const out = [];
  const entry = path.join(cwd, 'githooks', 'gate-entries', 'gate-5-entry.sh');
  let hasPairing = false;
  try {
    const text = fs.readFileSync(entry, 'utf8');
    hasPairing = /NEW_TS_FILES|BLOCKED_TS_FILES|Gate 5a/.test(text);
  } catch {
    hasPairing = false;
  }
  if (hasPairing) {
    out.push({
      id: 'gate5.new-ts-test',
      source: 'gate5',
      severity: 'block',
      threshold: null,
      evidence: 'githooks/gate-entries/gate-5-entry.sh (Gate 5a)',
    });
  }
  let has5c = false;
  try {
    has5c = /gate_5c_alignment/.test(fs.readFileSync(path.join(cwd, 'githooks', 'lib', 'gate-5c-alignment.sh'), 'utf8'));
  } catch {
    has5c = false;
  }
  if (has5c) {
    out.push({
      id: 'test.required-annotations',
      source: 'test',
      severity: 'block',
      threshold: null,
      evidence: 'githooks/lib/gate-5c-alignment.sh (@test REQ-XXX)',
    });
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
  const rules = [
    ...principlesRules(cwd),
    ...jscpdRules(cwd),
    ...ccnRules(cwd),
    ...boyScoutRules(cwd),
    ...coverageRules(cwd),
    ...gate5Rules(cwd),
    ...mirrorRules(cwd),
  ];
  // #609 §19: attach stable, collision-free rule numbers from the same source
  // the report renders — so the number can never drift from the rule it names.
  assignRuleNumbers(rules);
  // Stable order: blocking first, then warn/info, so a reader stops at what hurts.
  const rank = { block: 0, warn: 1, info: 2 };
  return rules.sort(
    (a, b) => (rank[a.severity] ?? DEFAULT_SEVERITY_RANK) - (rank[b.severity] ?? DEFAULT_SEVERITY_RANK) || a.id.localeCompare(b.id),
  );
}

/** Render the checklist as markdown with an evidence column. */
function renderGateRules(rules) {
  const lines = ['| Rule | Number | Severity | Limit | Evidence |', '|---|---|---|---|---|'];
  for (const rule of rules) {
    lines.push(
      `| \`${rule.id}\` | \`${rule.ruleNumber}\` | ${rule.severity} | ${rule.threshold === null ? '—' : rule.threshold} | \`${rule.evidence}\` |`,
    );
  }
  return lines.join('\n');
}


/**
 * Render the compact "executable threshold card" (about 1.5K tokens) that
 * BUILD/ralph-loop agents can paste into a prompt. It is generated from the
 * same rules as the markdown table, never hand-copied.
 */
function renderGateRulesCard(rules) {
  const lines = [
    '# xp-gate BUILD 门禁硬约束（生成代码前必读，超限即 BLOCK）',
    '> 由 `xp-gate gate-rules --card` 从配置生成，勿手改；提交前运行 `xp-gate check . --changed --brief` 预检。',
  ];
  const bySeverity = {
    block: rules.filter((r) => r.severity === 'block'),
    warn: rules.filter((r) => r.severity === 'warn'),
    other: rules.filter((r) => r.severity !== 'block' && r.severity !== 'warn'),
  };
  for (const rule of bySeverity.block) {
    lines.push(`- [${rule.ruleNumber}] ${rule.id}: ${rule.threshold === null ? '见 evidence' : rule.threshold}（绝不可超）`);
  }
  lines.push('- 新增函数放文件末尾，避免推移 .ccn-baseline.json 的行号锚；新增 .ts/.tsx 文件须同目录有 .test./.spec. 测试（Gate 5a）');
  lines.push('- 新文件 0 warning；修改文件 warning 数不得高于 .warnings-baseline.json（Boy Scout）');
  lines.push('- 改 githooks/** 或 skills/** 后运行 `node src/npm-package/scripts/sync-package-content.js --fix`，并确认 `bash scripts/check-hook-mirror.sh` PASS（mirror.sync）');
  lines.push('- 测试文件须带 @test REQ-XXX 注解，REQ 必须存在于 specification.yaml（Gate 5c）；建议同时写 @intent / @covers');
  lines.push('');
  lines.push('## 其余规则（WARN 及以下）');
  for (const rule of [...bySeverity.warn, ...bySeverity.other]) {
    lines.push(`- [${rule.ruleNumber}] ${rule.id}: ${rule.threshold === null ? '—' : rule.threshold}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { collectGateRules, renderGateRules, renderGateRulesCard, assignRuleNumbers, validateRuleNumbers, RULE_NUMBERS };
