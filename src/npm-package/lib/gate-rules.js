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
};

const RULE_CATEGORIES = {
  'clean-code': 'CC',
  solid: 'SOLID',
  'boy-scout': 'BS',
  ccn: 'CCN',
  duplication: 'DUP',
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

/**
 * Collect every rule that can block or warn a commit.
 *
 * @param {{cwd?: string}} opts
 * @returns {Array<{id: string, source: string, severity: string, threshold: number|null, evidence: string}>}
 */
function collectGateRules(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const rules = [...principlesRules(cwd), ...jscpdRules(cwd), ...ccnRules(cwd), ...boyScoutRules(cwd)];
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
 * Render the compact generated card for BUILD agents (thresholds + evidence).
 * Generated from the same rules as the markdown table, never hand-copied.
 */
function renderGateRulesCard(rules) {
  const lines = [
    '# xp-gate 生成的门禁规则清单（BLOCK 优先）',
    '> 由 `xp-gate gate-rules --card` 从配置生成，勿手改；提交前运行 `xp-gate check . --changed --brief` 预检。',
  ];
  for (const rule of rules) {
    lines.push(
      `- [${rule.ruleNumber}] (${rule.severity}) ${rule.id}: ${rule.threshold === null ? '—' : rule.threshold} | 出处: ${rule.evidence}`,
    );
  }
  return lines.join('\n') + '\n';
}

module.exports = { collectGateRules, renderGateRules, renderGateRulesCard, assignRuleNumbers, validateRuleNumbers, RULE_NUMBERS };
