/**
 * ARCH-06 (#693) — ArchUnit rule coverage matrix.
 *
 * Parses project ArchUnit test sources for the machine-readable rule markers
 * emitted by ARCH-05 (#692): `// rule: RXX` and `@ArchTest ... ArchRule RXX_`.
 * Compares them against the 33-rule catalog and returns a structured verdict
 * whose status/reason align with gate-coverage's four states (#636).
 *
 * Pure module (CommonJS) so the shell hook can call it via node -e / require.
 *
 * @module arch-coverage
 * @covers AC-693-01, AC-693-02, AC-693-03, AC-693-04, AC-693-05, AC-693-06
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ARCHUNIT_RULES } = require('./archunit-rules.js');

const ALL_IDS = ARCHUNIT_RULES.map((r) => r.id);
const ERROR_IDS = ARCHUNIT_RULES.filter((r) => r.severity === 'ERROR').map((r) => r.id);
const RULE_ID_RE = /^(R\d{2}|W\d{2}|B-ADP|B-EVT)$/;

/** Find `*Architecture*Test.java` files under any src/test/java (multi-module safe). */
function findArchTestFiles(root) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'target' || e.name === 'node_modules' || e.name === '.git') continue;
        walk(full);
      } else if (e.isFile() && /Architecture.*Test\.java$/.test(e.name)) {
        found.push(full);
      }
    }
  };
  walk(root);
  return found.sort();
}

/** Strip Java line/block comments while preserving newlines, so line-based
 * annotation parsing cannot be fooled by commented-out declarations. */
function stripJavaComments(text) {
  let out = '';
  let i = 0;
  let inBlock = false;
  const s = String(text);
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (inBlock) {
      if (c === '*' && n === '/') { out += '  '; i += 2; inBlock = false; }
      else { out += (c === '\n' ? '\n' : ' '); i++; }
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && n === '*') { out += '  '; i += 2; inBlock = true; continue; }
    out += c;
    i++;
  }
  return out;
}

/**
 * Extract rule ids from one test file's text.
 *
 * A rule counts only when it is backed by a real `@ArchTest` annotation followed
 * by a `static final ArchRule RXX_...` field declaration. Comments are stripped
 * first, and the declaration is anchored (requires `static final ... =`), so
 * commented-out or unrelated mentions cannot spoof coverage (FC-03/FC-04).
 */
function extractRuleIds(text) {
  const ids = new Set();
  const lines = stripJavaComments(text).split(/\r?\n/);
  const FIELD = /\bstatic\s+final\s+ArchRule\s+([A-Za-z0-9_]+)\s*=/;
  const MODIFIERS_ONLY = /^\s*(?:(?:public|private|protected|static|final)\s*)*$/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*@ArchTest\b(.*)$/);
    if (!m) continue;
    let window = m[1].trim();
    // A method/other declaration on the annotation line breaks the binding.
    if (window && !MODIFIERS_ONLY.test(window) && !FIELD.test(window)) continue;
    // Accumulate blank and modifier-only continuation lines until the field
    // declaration is found; stop at any method/other declaration.
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (next.trim() === '') { j++; continue; }
      const candidate = window + '\n' + next;
      if (FIELD.test(candidate)) { window = candidate; break; }
      const sf = next.search(/\bstatic\s+final\s+ArchRule\b/);
      const paren = next.search(/\(/);
      if (sf !== -1 && paren !== -1 && paren < sf) break; // method before field
      if (MODIFIERS_ONLY.test(next)) { window = candidate; j++; continue; }
      break; // other declaration before the field — no binding
    }
    const field = window.match(FIELD);
    if (!field) continue;
    const name = field[1];
    const head = name.startsWith('B_ADP_') ? 'B-ADP'
      : name.startsWith('B_EVT_') ? 'B-EVT'
      : name.split('_')[0];
    if (RULE_ID_RE.test(head)) ids.add(head);
  }
  return ids;
}

/**
 * Compute the coverage matrix for a project.
 * @param {string} root project root
 * @param {object} [opts]
 * @param {string} [opts.skipFile] exemption marker (default '.architecture-skip')
 * @returns {object} structured result
 */
function computeArchCoverage(root, opts = {}) {
  const skipFile = opts.skipFile || '.architecture-skip';
  const files = findArchTestFiles(root);
  const coveredSet = new Set();
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const id of extractRuleIds(text)) coveredSet.add(id);
  }
  const covered = ALL_IDS.filter((id) => coveredSet.has(id));
  const missing = ALL_IDS.filter((id) => !coveredSet.has(id));
  const errorMissing = ERROR_IDS.filter((id) => !coveredSet.has(id));
  const hasTests = files.length > 0;
  const exempt = fs.existsSync(path.join(root, skipFile));

  let status;
  let reason;
  if (!hasTests) {
    status = 'SKIP';
    reason = 'architecture_not_configured';
  } else if (errorMissing.length === 0) {
    status = 'PASS';
    reason = '';
  } else if (exempt) {
    status = 'DEBT';
    reason = 'architecture_skip_exemption';
  } else {
    status = 'FAIL';
    reason = 'architecture_rules_uncovered';
  }

  return {
    hasTests,
    files,
    total: ARCHUNIT_RULES.length,
    coveredCount: covered.length,
    covered,
    missing,
    errorTotal: ERROR_IDS.length,
    errorCovered: ERROR_IDS.length - errorMissing.length,
    errorMissing,
    exempt,
    status,
    reason,
  };
}

/** Human-readable matrix lines. */
function formatMatrix(result) {
  const lines = [
    `java architecture rules: ${result.coveredCount}/${result.total} covered`,
    `  error rules: ${result.errorCovered}/${result.errorTotal} covered`,
  ];
  if (result.missing.length) lines.push(`  missing: ${result.missing.join(' ')}`);
  if (result.errorMissing.length) lines.push(`  uncovered ERROR: ${result.errorMissing.join(' ')}`);
  if (result.exempt) lines.push('  exemption: .architecture-skip present (DEBT)');
  if (!result.hasTests) lines.push('  no ArchUnit tests found (SKIP — not a pass)');
  return lines;
}

/** Machine-readable matrix object (for quality report JSON). */
function toJson(result) {
  return {
    covered: result.coveredCount,
    total: result.total,
    errorCovered: result.errorCovered,
    errorTotal: result.errorTotal,
    missing: result.missing,
    errorMissing: result.errorMissing,
    hasTests: result.hasTests,
    exempt: result.exempt,
    status: result.status,
    reason: result.reason,
  };
}

/**
 * CLI entry: `xp-gate arch coverage [root] [--json]`. Human by default, --json
 * for machine consumers. Exit code follows the four-state verdict: FAIL=1 else 0.
 */
function runCoverageCli(args = []) {
  const asJson = args.includes('--json');
  const root = args.find((a) => !a.startsWith('--')) || process.cwd();
  let result;
  try {
    result = computeArchCoverage(root);
  } catch (err) {
    console.error(`[xp-gate arch coverage] ${err.message}`);
    return 1;
  }
  if (asJson) {
    console.log(JSON.stringify(toJson(result), null, 2));
  } else {
    for (const line of formatMatrix(result)) console.log(line);
    console.log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
  }
  return result.status === 'FAIL' ? 1 : 0;
}

module.exports = {
  ALL_IDS, ERROR_IDS, findArchTestFiles, extractRuleIds,
  computeArchCoverage, formatMatrix, toJson, runCoverageCli,
};
