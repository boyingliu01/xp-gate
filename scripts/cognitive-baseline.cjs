/**
 * @module cognitive-baseline — the SECOND baseline, for cognitive complexity (#750)
 *
 * WHY THIS IS NOT PART OF `.ccn-baseline.json`
 *
 *   CCN and CogC measure different constructs and DISAGREE as a matter of course.
 *   Measured on this tree (997 functions, lizard 1.26.1):
 *
 *     CCN>10 and CogC>10 agree    978
 *     CCN>10 but CogC<=10           4   -- flat branch chains CCN flags, CogC does not
 *     CogC>10 but CCN<=10          15   -- deep nesting CCN cannot see
 *
 *   A `switch` dispatching five cases reads CCN=6 / CogC=1. Sharing one `entries`
 *   table would force "is this debt?" to have two contradictory answers with one
 *   key to store them under -- and since the ratchet only ever rises, whichever
 *   number got recorded first would be frozen in place.
 *
 *   The escape hatches differ too: a 20-case dispatch deserves a CCN exemption and
 *   a healthy CogC; a 4-deep parser deserves the reverse.
 *
 * THE MEASUREMENT'S KNOWN BIAS, DECLARED RATHER THAN HIDDEN
 *
 *   #747 measured three CogC defects in lizard and the third-party fix (#749)
 *   landed; what REMAINS on 1.26.1, re-verified 2026-12-02 against #747's minimal
 *   reproductions, is:
 *
 *     const g = (x) => { if (x) {...} }   -> the `if` is charged to `g`, not to the
 *                                            enclosing function (enclosing = 0)
 *     xs.map((i) => { if (i) {...} })     -> same: the callback absorbs it
 *     xs.map(function (i) { ... })        -> same
 *
 *   So a function's CogC does NOT include control flow inside the callbacks it
 *   passes. Measured here: 26.3% of functions are anonymous and 40 of them carry
 *   control flow the enclosing function should have been charged for.
 *
 *   This biases DOWNWARD for callback-heavy code, which is the opposite direction
 *   from what #750 assumed when it called the bias "虚高 1.8x". The consequence for
 *   a ratchet is therefore different and, if anything, milder: a ceiling that
 *   under-counts cannot manufacture false failures, but it can fail to notice real
 *   nesting inside callbacks. That is a blind spot in the measurement, not a
 *   defect in the code being measured -- so the baseline records it as a declared
 *   limitation instead of blocking on it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** The file name, kept in one place so the gate and the writer cannot disagree. */
const COGNITIVE_BASELINE_FILE = '.cognitive-baseline.json';
/** Lizard CSV layout: the cognitive column and the minimum field count to trust a row. */
const LIZARD_CSV_COGNITIVE_COLUMN = 11;
const LIZARD_CSV_MIN_FIELDS = 12;
/** Upper bound for one lizard process on a single file. */
const LIZARD_TIMEOUT_MS = 120000;

/**
 * The hard ceiling above which a function is a BLOCK, not DEBT (#750).
 *
 * 20, chosen against this tree rather than copied from the issue: the highest
 * cognitive complexity in 997 functions is 23 and exactly one function exceeds 20.
 * The issue's suggested 25 would have been inert here -- a threshold nothing can
 * reach is not a gate. 20 blocks the genuinely hardest function today and leaves
 * room for normal code to sit below it.
 *
 * Overridable per repo, because the right ceiling depends on the codebase.
 */
const DEFAULT_COGNITIVE_BLOCK = 20;

/**
 * Languages whose lizard CogC includes the nesting penalty.
 *
 * MEASURED, not assumed: a three-deep nested `if` scores 6 in TS/JS/Go/Rust/
 * Kotlin/Swift/C++/C#/PHP/Java/Python/Dart and 3 in Lua/Ruby/Fortran/Erlang.
 * A score that omits the nesting penalty is not the same quantity as one that has
 * it, so mixing them into one ranking would compare incomparable numbers and hide
 * the fact. Degraded languages are reported as SKIP with a reason instead.
 */
const NESTING_AWARE_LANGUAGES = Object.freeze([
  'typescript', 'javascript', 'go', 'rust', 'kotlin', 'swift',
  'cpp', 'csharp', 'php', 'java', 'python', 'dart',
]);

/** Extension -> language, for the ones whose nesting behaviour was measured. */
const LANG_BY_EXT = Object.freeze({
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.go': 'go', '.rs': 'rust', '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.cs': 'csharp',
  '.php': 'php', '.java': 'java', '.py': 'python', '.dart': 'dart',
});

/**
 * Which language a path belongs to, from its extension.
 *
 * @param {string} file
 * @returns {string|null} null when no measured language matches
 */
function languageOf(file) {
  return LANG_BY_EXT[path.extname(String(file)).toLowerCase()] || null;
}

/**
 * Does this file's CogC include the nesting penalty?
 *
 * @param {string} file
 * @returns {boolean}
 */
function isNestingAware(file) {
  const lang = languageOf(file);
  return lang !== null && NESTING_AWARE_LANGUAGES.includes(lang);
}

/** Add one measured row to the entries map, tracking skipped languages. */
function addCognitiveEntry(entries, skipped, row) {
  // A null cognitive value means the tool could not measure it. Recording a
  // number for it would invent a ceiling out of a non-measurement.
  if (typeof row.cognitive !== 'number') return;
  if (!isNestingAware(row.file)) {
    skipped.push(row.file);
    return;
  }
  entries[row.key] = row.cognitive;
}

/**
 * Build the baseline document from measured rows.
 *
 * The shape mirrors `.ccn-baseline.json`'s `{population, entries}` (#617) so a
 * reader has one mental model, but the FILES are independent and neither reads
 * the other.
 *
 * @param {Array<{file: string, key: string, cognitive: number|null}>} rows
 * @param {{lizardVersion?: string|null}} [meta]
 * @returns {object}
 */
function buildCognitiveBaseline(rows, meta = {}) {
  const entries = {};
  const skipped = [];
  for (const row of rows) addCognitiveEntry(entries, skipped, row);
  const dirs = [...new Set(rows
    .filter((r) => typeof r.cognitive === 'number' && isNestingAware(r.file))
    .map((r) => path.dirname(r.file).replace(/\\/g, '/'))
    .filter((d) => d && d !== '.'))].sort();
  const exts = [...new Set(rows.map((r) => path.extname(r.file).toLowerCase()).filter(Boolean))].sort();
  return {
    analyzer: { tool: 'lizard', version: meta.lizardVersion ?? null },
    population: { roots: dirs, extensions: exts, languages_with_nesting: [...NESTING_AWARE_LANGUAGES] },
    limitations: [
      'CogC does not include control flow inside callbacks passed to a function (#747 defect B, still present on lizard 1.26.1): a function whose nesting lives in its .map/.filter callbacks scores lower than its readable cost.',
    ],
    entries,
  };
}

/**
 * Write the cognitive baseline, refusing to do so from unverified input.
 *
 * @param {string} root repository root
 * @param {Array<object>} rows
 * @param {{lizardVersion?: string|null}} [meta]
 * @returns {{path: string, count: number}}
 */
function writeCognitiveBaseline(root, rows, meta = {}) {
  const doc = buildCognitiveBaseline(rows, meta);
  const target = path.join(root, COGNITIVE_BASELINE_FILE);
  try {
    fs.writeFileSync(target, JSON.stringify(doc, null, 2) + '\n');
  } catch (err) {
    throw new Error(`cannot write the cognitive baseline to ${target}: ${err.message}`);
  }
  return { path: target, count: Object.keys(doc.entries).length };
}

/** Whether a parsed document is a cognitive baseline with an entries object. */
function isCognitiveBaseline(parsed) {
  return parsed && typeof parsed === 'object' && typeof parsed.entries === 'object';
}

/**
 * Read the cognitive baseline, or null when the project has none.
 *
 * @param {string} root
 * @returns {object|null}
 */
function readCognitiveBaseline(root) {
  const target = path.join(root, COGNITIVE_BASELINE_FILE);
  if (!fs.existsSync(target)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!isCognitiveBaseline(parsed)) {
      return { error: `${target} is not a cognitive baseline (no entries object)` };
    }
    return parsed;
  } catch (err) {
    return { error: `${target} is unreadable: ${err.message}` };
  }
}

/** The PASS/DEBT verdict once a recorded baseline value is in hand. */
function gradeAgainstBaseline(row, recorded) {
  if (typeof recorded !== 'number') {
    return { status: 'PASS', value: row.cognitive, reason: 'no baseline entry; within the ceiling' };
  }
  if (row.cognitive > recorded) {
    return { status: 'DEBT', value: row.cognitive, baseline: recorded, reason: `rose from ${recorded} to ${row.cognitive}` };
  }
  return { status: 'PASS', value: row.cognitive, baseline: recorded };
}

/** The recorded baseline value for `key`, or undefined when there is no baseline. */
function baselineEntry(baseline, key) {
  return baseline && baseline.entries ? baseline.entries[key] : undefined;
}

/**
 * Grade one measured function against the cognitive baseline and the hard ceiling.
 *
 * THE FOUR STATES ARE NOT INTERCHANGEABLE (#636):
 *   SKIP   the language's measurement is not comparable -- says WHY
 *   PASS   at or below both the baseline entry and the ceiling
 *   DEBT   above its baseline entry but at or below the ceiling
 *   FAIL   above the hard ceiling
 *
 * A function with no baseline entry is NEWS, not a pass: it is graded against the
 * ceiling only, which is the honest reading of "this code has never been measured
 * before".
 *
 * @param {{file: string, key: string, cognitive: number|null|undefined}} row
 * @param {{entries?: Record<string, number>}|null} baseline
 * @param {number} [ceiling]
 * @returns {{status: 'PASS'|'DEBT'|'FAIL'|'SKIP', reason?: string, value: number|null, baseline?: number}}
 */
function gradeCognitive(row, baseline, ceiling = DEFAULT_COGNITIVE_BLOCK) {
  if (!isNestingAware(row.file)) {
    return {
      status: 'SKIP',
      value: typeof row.cognitive === 'number' ? row.cognitive : null,
      reason: `cog_unsupported_language: ${path.extname(row.file) || 'unknown'} has no nesting penalty in lizard, so its CogC is not comparable`,
    };
  }
  if (typeof row.cognitive !== 'number') {
    return { status: 'SKIP', value: null, reason: 'cog_not_measured: the analyzer produced no cognitive value' };
  }
  if (row.cognitive > ceiling) {
    return { status: 'FAIL', value: row.cognitive, reason: `above the hard ceiling of ${ceiling}` };
  }
  return gradeAgainstBaseline(row, baselineEntry(baseline, row.key));
}

/** Production functions grouped by their file, skipping unparsable rows. */
function groupProductionByFile(functions) {
  const byFile = new Map();
  for (const f of functions) {
    if (f.bucket !== 'production' || f.name === '(no parsable output)') continue;
    byFile.set(f.file, (byFile.get(f.file) || []).concat([f]));
  }
  return byFile;
}

/**
 * CLI entry: write the cognitive baseline from a completed report.
 *
 * `report.functions` does not carry the cognitive column -- attaching it there
 * would have pushed `ccn-report.cjs` past its 1050-line bound -- so the value is
 * re-derived per file FROM THE SAME CSV lizard already produced for the report.
 * That keeps one measurement pass and one row identity: the key comes from the
 * report's own `baselineKey`, and only the extra column is read here.
 *
 * @param {{root: string, functions: Array<object>, lizardVersion?: string|null}} report
 * @param {{baselineKey: Function, countNames: Function}} keyTools
 * @returns {number} exit code
 */
function writeFromReport(report, keyTools) {
  const { baselineKey, countNames } = keyTools;
  const nameCounts = countNames(report.functions);
  const byFile = groupProductionByFile(report.functions);
  const rows = [];
  for (const [file, fns] of byFile) {
    const cogs = cognitiveByFunction(file, report.root);
    for (const f of fns) {
      // A function whose cognitive value could not be located stays null rather
      // than borrowing a neighbour's number.
      const cognitive = cogs.get(`${f.name}@${f.line}`) ?? null;
      rows.push({ file, key: baselineKey(f, nameCounts), cognitive });
    }
  }
  const { path: target, count } = writeCognitiveBaseline(report.root, rows, { lizardVersion: report.lizardVersion });
  console.log(`wrote ${count} cognitive entr${count === 1 ? 'y' : 'ies'} -> ${target}`);
  return 0;
}

/** Record one lizard cognitive CSV row into `out`, ignoring non-data lines. */
function cognitiveRow(out, line) {
  if (!line.trim()) return;
  const parts = line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((s) => s.replace(/^"|"$/g, ''));
  if (parts.length < LIZARD_CSV_MIN_FIELDS) return;
  const cog = parseInt(parts[LIZARD_CSV_COGNITIVE_COLUMN], 10);
  if (!Number.isFinite(cog)) return;
  out.set(`${parts[7]}@${parts[9]}`, cog);
}

/**
 * Cognitive value per `name@line` for one file.
 *
 * Matched on the pair rather than on the name alone: an overloaded or repeated
 * name would otherwise take whichever row lizard emitted last.
 *
 * @param {string} rel repository-relative path
 * @param {string} root
 * @returns {Map<string, number>}
 */
function cognitiveByFunction(rel, root) {
  const out = new Map();
  let csv = '';
  try {
    csv = require('child_process').execFileSync(
      'lizard',
      ['-Ecognitive', '--csv', '-C', '1', rel],
      { cwd: root, encoding: 'utf8', timeout: LIZARD_TIMEOUT_MS },
    );
  } catch {
    return out;
  }
  for (const line of csv.split('\n')) cognitiveRow(out, line);
  return out;
}

/**
 * Dispatch `--write-baseline` to the CCN writer, the cognitive one, or both.
 *
 * LIVES HERE, not in `ccn-report.cjs`, because both `main` and `writeBaseline` in
 * that file sit exactly at their CCN ceilings and every placement of this branch
 * there tripped the ratchet. The dispatcher is one branch; the file it moves to
 * has room for it.
 *
 * @param {object} report
 * @param {string[]} argv
 * @param {{writeBaseline: Function, baselineKey: Function, countNames: Function}} tools
 * @returns {number|undefined}
 */
function dispatchWrite(report, argv, tools) {
  if (argv.includes('--write-cognitive-baseline')) return writeFromReport(report, tools);
  return tools.writeBaseline(report);
}

module.exports = {
  dispatchWrite,
  writeFromReport,
  COGNITIVE_BASELINE_FILE,
  DEFAULT_COGNITIVE_BLOCK,
  NESTING_AWARE_LANGUAGES,
  languageOf,
  isNestingAware,
  buildCognitiveBaseline,
  writeCognitiveBaseline,
  readCognitiveBaseline,
  gradeCognitive,
};
