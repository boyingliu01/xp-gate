/**
 * `xp-gate cognition` — advisory CCN × CogC divergence report (issue #748).
 *
 * Why advisory and always exit 0: CogC collection has a known defect (lambda
 * frames are not established, so callback-heavy code reads ~1.8x high). Making
 * a gate out of it would freeze that inflation into a baseline that can only
 * rise. A report exposes the debt CCN cannot see without pretending to be a
 * verdict — same contract as `crap`, `rework`, `runtime-journal`.
 *
 * Lizard's `-Ecognitive` extension appends a 12th CSV column (CogC). When the
 * extension is unavailable the command says NOT MEASURABLE rather than 0 —
 * "not measured" must never look like "measured clean".
 */
'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

/** Extensions lizard can parse with a nesting penalty (CogC trustworthy). */
const TRUSTED_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'go', 'rs', 'kt', 'kts',
  'swift', 'cpp', 'cc', 'cxx', 'c', 'h', 'hpp', 'cs', 'java', 'php',
  'py', 'dart',
]);

/** Extensions lizard parses WITHOUT a nesting penalty (CogC understated). */
const DEGRADED_EXT = new Set(['lua', 'rb', 'f', 'f90', 'for', 'erl']);

const DEFAULT_TOP = 10;
const PATH_FIELD_INDEX = 6;
const START_LINE_FIELD_INDEX = 9;
const COGC_INTERESTING = 10;
const CCN_GATE = 5;
const SUSPECT_NLOC = 50;
const COGC_COLUMN = 11;
const MIN_COGC_COLUMNS = 12;
const LIZARD_TIMEOUT_MS = 120000;
const LIZARD_VERSION_TIMEOUT_MS = 5000;
const MEBIBYTE = 1024 * 1024;
const MAX_BUFFER_MIB = 64;
const MAX_BUFFER_BYTES = MAX_BUFFER_MIB * MEBIBYTE;

/** Split a lizard CSV row on commas that are not inside a quoted field. */
function splitCsv(line) {
  return line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((s) => s.replace(/^"|"$/g, ''));
}

/**
 * Parse `lizard -Ecognitive --csv` output into function rows.
 * Requires the 12th column (CogC); a row without it is skipped, not guessed.
 */
function parseCognitiveCsv(csv) {
  const rows = [];
  for (const line of String(csv).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = splitCsv(line);
    if (parts.length < MIN_COGC_COLUMNS) continue;
    const cogc = parseInt(parts[COGC_COLUMN], 10);
    const ccn = parseInt(parts[1], 10);
    const nloc = parseInt(parts[0], 10);
    if (![cogc, ccn, nloc].every(Number.isFinite)) continue;
    const rel = parts[PATH_FIELD_INDEX];
    rows.push({
      nloc, ccn, cogc,
      path: rel,
      name: parts[7],
      startLine: parseInt(parts[START_LINE_FIELD_INDEX], 10),
    });
  }
  return rows;
}

/** Trust tier for a row, from its file extension. */
function tierOf(rel) {
  const ext = path.extname(rel).slice(1).toLowerCase();
  if (DEGRADED_EXT.has(ext)) return 'degraded';
  if (TRUSTED_EXT.has(ext)) return 'trusted';
  return 'unknown';
}

/**
 * Build the three views. Degraded-language rows are reported separately and
 * NEVER enter the cross-language rankings (#748: cross-language sort misleads).
 */
function cognitionViews(rows, opts = {}) {
  const top = opts.top || DEFAULT_TOP;
  const trusted = rows.filter((r) => tierOf(r.path) === 'trusted');
  const degraded = rows.filter((r) => tierOf(r.path) === 'degraded');

  const byCogc = trusted.slice().sort((a, b) => b.cogc - a.cogc).slice(0, top);
  // A: CCN misses it — hard to read but few branches.
  const divergenceA = trusted.filter((r) => r.cogc > COGC_INTERESTING && r.ccn <= COGC_INTERESTING);
  // B: CCN over-reports it — branchy but flat.
  const divergenceB = trusted.filter((r) => r.ccn > CCN_GATE && r.cogc <= CCN_GATE);
  const suspects = trusted.filter((r) => r.cogc === 0 && r.ccn === 1 && r.nloc >= SUSPECT_NLOC);

  const byLang = {};
  for (const r of rows) {
    const ext = path.extname(r.path).slice(1).toLowerCase() || '(none)';
    byLang[ext] = (byLang[ext] || 0) + 1;
  }
  const unknown = rows.filter((r) => tierOf(r.path) === 'unknown');
  return {
    top: byCogc,
    divergenceA,
    divergenceB,
    suspects,
    degraded,
    unknown,
    languages: byLang,
    scanned: rows.length,
    // Coverage metadata: rankings cover only `rankedCount` of `scanned` rows.
    // Without this, `status: ok` could read as "everything was ranked" when
    // degraded/unknown languages were excluded (#748 review AR-01).
    rankedCount: trusted.length,
    excludedCount: degraded.length + unknown.length,
  };
}

/** Format the views as human text. */
function formatText(views) {
  const lines = [];
  lines.push(`# Cognition report — ${views.scanned} functions scanned, ${views.rankedCount} ranked, ${views.excludedCount} excluded (degraded/unknown language)`);
  lines.push('');
  lines.push(`CogC  CCN  NLOC  function`);
  for (const r of views.top) {
    lines.push(`${String(r.cogc).padStart(4)}  ${String(r.ccn).padStart(3)}  ${String(r.nloc).padStart(4)}  ${r.path}::${r.name}`);
  }
  lines.push('');
  lines.push(`CCN misses (CogC>${COGC_INTERESTING}, CCN<=${COGC_INTERESTING}): ${views.divergenceA.length}`);
  lines.push(`CCN over-reports (CCN>${CCN_GATE}, CogC<=${CCN_GATE}): ${views.divergenceB.length}`);
  lines.push(`suspect_parse (CogC=0, CCN=1, NLOC>=${SUSPECT_NLOC}): ${views.suspects.length}`);
  if (views.degraded.length) {
    lines.push('');
    lines.push(`⚠️  ${views.degraded.length} function(s) in languages WITHOUT lizard nesting penalty (CogC understated, excluded from rankings):`);
    const exts = [...new Set(views.degraded.map((r) => path.extname(r.path).slice(1).toLowerCase()))].sort();
    lines.push(`   ${exts.join(', ')}`);
  }
  if (views.excludedCount > 0) {
    lines.push(`ℹ️  rankings cover ${views.rankedCount}/${views.scanned} functions; ${views.excludedCount} excluded from cross-language ranking.`);
  }
  return lines.join('\n');
}

/** Resolve lizard, or null when unavailable (no network probe). */
function resolveLizard() {
  // Injectable for tests: a nonexistent binary yields NOT MEASURABLE without
  // needing to hide a real lizard installation.
  const override = process.env.XP_GATE_LIZARD_BIN;
  const bin = override || 'lizard';
  try {
    execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: LIZARD_VERSION_TIMEOUT_MS });
    return bin;
  } catch {
    return null;
  }
}

/**
 * Validate that the CSV carries the cognitive column before trusting it.
 *
 * Plain `lizard --csv` emits 11 columns; `-Ecognitive` appends a 12th (CogC).
 * Reading column 12 blindly would silently report a different metric when the
 * extension is absent or lizard changes its schema (#748 review FC-01).
 *
 * @returns {boolean} true when at least one data row has a numeric CogC column
 */
function validateCogcSchema(csv) {
  const lines = String(csv).split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return false;
  for (const line of lines) {
    const parts = splitCsv(line);
    // >= not ==: a future lizard adding trailing columns must not turn a good
    // report into NOT MEASURABLE (#748 review AR-03). We only need the known
    // columns up to and including CogC.
    if (parts.length < MIN_COGC_COLUMNS) return false;
    if (!Number.isFinite(parseInt(parts[COGC_COLUMN], 10))) return false;
  }
  return true;
}

/** Parse CLI flags into a plain options object. */
function parseCognitionArgs(argv) {
  const args = argv.slice();
  const topIdx = args.indexOf('--top');
  const langIdx = args.indexOf('--lang');
  const pathIdx = args.indexOf('--paths');
  const paths = [];
  if (pathIdx >= 0) {
    for (let i = pathIdx + 1; i < args.length && !args[i].startsWith('--'); i += 1) paths.push(args[i]);
  }
  return {
    json: args.includes('--json'),
    includeMirrors: args.includes('--include-mirrors'),
    top: topIdx >= 0 ? parseInt(args[topIdx + 1], 10) : DEFAULT_TOP,
    lang: langIdx >= 0 ? args[langIdx + 1] : undefined,
    targets: paths.length ? paths : ['.'],
  };
}

/** Run lizard over the targets, returning CSV text or null on failure. */
function collectCsv(lizard, targets) {
  let csv = '';
  try {
    for (const target of targets) {
      csv += execFileSync(lizard, ['-Ecognitive', '--csv', target], {
        cwd: process.cwd(), encoding: 'utf8', maxBuffer: MAX_BUFFER_BYTES, timeout: LIZARD_TIMEOUT_MS,
      }) + '\n';
    }
    return csv;
  } catch {
    return null;
  }
}

/** Machine-readable view of the report. */
function formatJson(views, status = 'ok', reason) {
  return JSON.stringify({
    status,
    ...(reason ? { reason } : {}),
    scanned: views.scanned,
    rankedCount: views.rankedCount,
    excludedCount: views.excludedCount,
    coverageCaveat: views.excludedCount > 0
      ? `${views.excludedCount} function(s) excluded from rankings (degraded/unknown language)`
      : undefined,
    top: views.top,
    divergenceA: views.divergenceA.length,
    divergenceB: views.divergenceB.length,
    suspects: views.suspects,
    degradedCount: views.degraded.length,
    degradedExts: [...new Set(views.degraded.map((r) => path.extname(r.path).slice(1).toLowerCase()))].sort(),
    languages: views.languages,
  }, null, 2);
}

/** CLI entry. Always exits 0 — this is advisory. */
function handleCognition(argv = []) {
  const opts = parseCognitionArgs(argv);
  const lizard = resolveLizard();
  if (!lizard) {
    const reason = 'lizard is not installed; install with `pip install lizard`';
    console.log(opts.json ? formatJson(emptyViews(), 'not_measurable', reason) : `NOT MEASURABLE — ${reason}.`);
    return 0;
  }
  const csv = collectCsv(lizard, opts.targets);
  if (csv === null) {
    const reason = 'lizard failed to scan the requested paths';
    console.log(opts.json ? formatJson(emptyViews(), 'not_measurable', reason) : `NOT MEASURABLE — ${reason}.`);
    return 0;
  }
  if (!validateCogcSchema(csv)) {
    const reason = 'lizard output has no cognitive column (expected -Ecognitive CSV with 12 columns)';
    console.log(opts.json ? formatJson(emptyViews(), 'not_measurable', reason) : `NOT MEASURABLE — ${reason}.`);
    return 0;
  }
  let rows = parseCognitiveCsv(csv);
  if (!opts.includeMirrors) {
    rows = rows.filter((r) => !/src[/\\]npm-package[/\\]/.test(r.path) && !/plugins[/\\][^/\\]+[/\\]src[/\\]/.test(r.path));
  }
  if (opts.lang) rows = rows.filter((r) => path.extname(r.path).slice(1).toLowerCase() === opts.lang.replace(/^\./, ''));
  const views = cognitionViews(rows, { top: Number.isFinite(opts.top) ? opts.top : DEFAULT_TOP });
  console.log(opts.json ? formatJson(views, 'ok') : formatText(views));
  return 0;
}

/** Empty result shape for NOT MEASURABLE output. */
function emptyViews() {
  return {
    scanned: 0, top: [], divergenceA: 0, divergenceB: 0, suspects: [],
    degraded: [], unknown: [], languages: {}, rankedCount: 0, excludedCount: 0,
  };
}

module.exports = {
  parseCognitiveCsv, cognitionViews, formatText, tierOf, handleCognition,
  validateCogcSchema, splitCsv,
  TRUSTED_EXT, DEGRADED_EXT,
};
