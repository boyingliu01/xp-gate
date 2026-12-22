#!/usr/bin/env node
/**
 * gate-timing-report.cjs — per-gate duration statistics from the audit journal.
 *
 * WHY THIS EXISTS
 *
 * The efficiency half of the quality standard says a gate's p90 must be
 * proportionate to its value. Before this script there was no timing baseline at
 * all, so any claim that a gate was slow was an impression, not a measurement.
 *
 * THE DATA IS ALREADY THERE
 *
 * pre-commit records `duration_ms` on every audit line through
 * `record_gate_audit`. Nothing needs instrumenting; it only needed reading.
 *
 * WHY p90 AND MEDIAN ARE BOTH PRINTED, AND WHY p90 IS THE HEADLINE
 *
 * Measured 2026-11-22 over 12 hours: gate-10's median is 0.3 s and its p90 is
 * 132.6 s. A mean would call that gate "almost free" while one commit in ten waits
 * over two minutes. A distribution that bimodal is a fact about the gate, and a
 * single number hides it, so both columns are shown and the slowest samples are
 * listed too.
 *
 * SAMPLE SIZE IS REPORTED, NOT HIDDEN
 *
 * A p90 over 14 samples is "the worst couple of runs", not a percentile. The
 * report prints N for every row and warns when it is small, because a confident
 * p90 from 14 points is exactly the kind of number that drives a wrong decision.
 *
 * USAGE
 *   node scripts/gate-timing-report.cjs
 *   node scripts/gate-timing-report.cjs --hours 24
 *   node scripts/gate-timing-report.cjs --json
 *   node scripts/gate-timing-report.cjs --journal path/to/audit.jsonl
 */

const fs = require('fs');
const path = require('path');

/** Default look-back window (hours) and quantiles reported per gate. */
const DEFAULT_HOURS = 12;
const SECONDS_PER_HOUR = 3600;
const MS_PER_HOUR = SECONDS_PER_HOUR * 1000;
const P50_QUANTILE = 0.5;
const P90_QUANTILE = 0.9;
const ROOT = path.resolve(__dirname, '..');
const RULE_WIDTH = 78;

/** Below this many samples a p90 is the worst few runs, not a percentile. */
const MIN_SAMPLES_FOR_PERCENTILE = 30;

function parseArgs(argv) {
  const opts = { hours: DEFAULT_HOURS, json: false, journal: path.join(ROOT, '.xp-gate', 'audit.jsonl') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--hours') opts.hours = Number(argv[(i += 1)]);
    else if (a === '--journal') opts.journal = argv[(i += 1)];
  }
  return opts;
}

function readJournal(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        // A truncated final line is normal for a journal appended to during a run.
        return null;
      }
    })
    .filter(Boolean);
}

/** Keep entries newer than the cutoff. An unparseable timestamp is dropped. */
function within(rows, hours) {
  const cutoff = Date.now() - hours * MS_PER_HOUR;
  return rows.filter((r) => {
    const t = Date.parse(r.timestamp);
    return Number.isFinite(t) && t >= cutoff;
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

/** Rows that carry a MEASURED duration; anything else cannot contribute to a statistic. */
function measuredRows(rows, keyOf) {
  return rows
    .filter((r) => typeof r.duration_ms === 'number')
    .map((r) => ({ key: keyOf(r), duration: r.duration_ms }));
}

/**
 * Group durations by a key.
 *
 * A row without a numeric `duration_ms` is dropped, never defaulted to zero: an
 * unmeasured gate would otherwise drag every median toward zero, and "instant" and
 * "not measured" must not look alike in a timing report.
 */
function groupDurations(rows, keyOf) {
  const groups = new Map();
  for (const { key, duration } of measuredRows(rows, keyOf)) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(duration);
  }
  return groups;
}

/** The gate a row belongs to, with a placeholder for rows that name none. */
function gateIdOf(row) {
  return row.gate_id || '(unknown)';
}

/** The total of a sorted duration list. */
function sumOf(values) {
  return values.reduce((a, b) => a + b, 0);
}

/** Descending by median, so the slowest gate comes first. */
function byMedianDescending(a, b) {
  return b.median - a.median;
}

function summarise(rows) {
  const byGate = groupDurations(rows, gateIdOf);
  const out = [];
  for (const [gate, durations] of byGate) {
    const sorted = [...durations].sort((a, b) => a - b);
    out.push({
      gate,
      samples: sorted.length,
      median: percentile(sorted, P50_QUANTILE),
      p90: percentile(sorted, P90_QUANTILE),
      max: sorted[sorted.length - 1],
      sum: sumOf(sorted),
    });
  }
  // Descending by median: the slowest gate is the one worth investigating.
  out.sort(byMedianDescending);
  return out;
}

/**
 * Per-gate breakdown by VERDICT, which the combined table cannot show.
 *
 * A gate that skips almost every commit and does real work on the rest has one
 * median that describes neither path. Measured 2026-11-22: gate-3 reported a
 * 0.9 s median and a 46.7 s p90, and the median was simply the SKIP path --
 * the gate's ACTUAL cost on a source-touching commit was 25-51 s. Reading the
 * combined row as "gate-3 is cheap" was wrong, and it was wrong in the direction
 * that stops an investigation.
 *
 * Splitting by verdict makes the two populations visible instead of leaving the
 * reader to infer them from a p90/median ratio.
 */
/** The verdict a row records, with a placeholder for rows that name none. */
function statusOf(row) {
  return row.gate_status || '(none)';
}

/** The grouping key of a row: one population per gate AND verdict. */
function gateStatusKey(row) {
  return `${gateIdOf(row)}|${statusOf(row)}`;
}

/** One row's sample entry, adding it to the map if this is its first appearance. */
function collectStatusSample(byKey, row) {
  const key = gateStatusKey(row);
  if (!byKey.has(key)) {
    byKey.set(key, { gate: gateIdOf(row), status: statusOf(row), durations: [] });
  }
  byKey.get(key).durations.push(row.duration_ms);
}

/** The statistics for one gate-and-verdict population. */
function statusSummary(entry) {
  const sorted = [...entry.durations].sort((a, b) => a - b);
  return {
    gate: entry.gate,
    status: entry.status,
    samples: sorted.length,
    median: percentile(sorted, P50_QUANTILE),
    max: sorted[sorted.length - 1],
  };
}

/**
 * Compare two populations: same gate first, then slowest verdict first.
 *
 * Keeping one gate's rows TOGETHER is what lets the reader compare its SKIP cost with
 * its real-work cost -- the whole point of splitting them.
 */
function byGateThenMedian(a, b) {
  return a.gate === b.gate ? b.median - a.median : a.gate.localeCompare(b.gate);
}

function summariseByStatus(rows) {
  const byKey = new Map();
  for (const row of rows.filter((r) => typeof r.duration_ms === 'number')) {
    collectStatusSample(byKey, row);
  }
  return [...byKey.values()].map(statusSummary).sort(byGateThenMedian);
}

function pad(s, n) {
  const str = String(s);
  return str.length >= n ? str : str + ' '.repeat(n - str.length);
}

/**
 * A bimodal gate's median share is not a share of anything.
 *
 * The share column divides by the sum of per-gate medians. When a gate skips
 * most commits and does the real work on the rest, its median describes the
 * cheap path -- measured on gate-3 before the fix: median 1.0s, p90 59.1s,
 * share 0.9%, while that gate cost more than every other gate combined. The
 * number is small and wrong in the one direction that stops an investigation.
 *
 * The marker keeps the number visible (it is not wrong, it answers a different
 * question than the header promises) and stops it being read as "cheap".
 */
function markBimodalShare(row, share) {
  const bimodal = row.median > 0 && row.p90 / row.median >= 10;
  return bimodal ? `${share}!` : share;
}

function printTable(rows, hours) {
  const medianTotal = rows.reduce((a, b) => a + b.median, 0);
  console.log('');
  console.log('='.repeat(RULE_WIDTH));
  console.log(`  GATE TIMING — last ${hours}h`);
  console.log('='.repeat(RULE_WIDTH));
  console.log('');
  console.log(
    `  ${pad('GATE', 12)}${pad('N', 5)}${pad('MEDIAN', 10)}${pad('P90', 10)}${pad('MAX', 10)}MEDIAN SHARE`
  );
  console.log(
    `  ${'-'.repeat(11)} ${'-'.repeat(4)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(9)} ${'-'.repeat(12)}`
  );
  for (const r of rows) {
    const share = medianTotal === 0 ? '0.0%' : `${((100 * r.median) / medianTotal).toFixed(1)}%`;
    const flag = r.samples < MIN_SAMPLES_FOR_PERCENTILE ? ' *' : '';
    const shareCell = markBimodalShare(r, share);
    console.log(
      `  ${pad(r.gate, 12)}${pad(r.samples, 5)}${pad(`${(r.median / 1000).toFixed(1)}s`, 10)}${pad(
        `${(r.p90 / 1000).toFixed(1)}s`,
        10
      )}${pad(`${(r.max / 1000).toFixed(1)}s`, 10)}${shareCell}${flag}`
    );
  }
  console.log('');
  console.log(`  median total across gates: ${(medianTotal / 1000).toFixed(1)}s`);
  console.log('  (a sum of per-gate medians, NOT one commit wall clock)');
  if (rows.some((r) => r.median > 0 && r.p90 / r.median >= 10)) {
    console.log('');
    console.log('  ! share is meaningless for a bimodal gate: the median describes its');
    console.log('    cheap path, not its cost. Read the verdict split below.');
  }
}

function printStatusTable(rows) {
  // Only gates with more than one verdict shape are interesting here; a gate
  // that always passes would just repeat the row above.
  const gates = new Set(rows.map((r) => r.gate));
  const multi = [...gates].filter((g) => rows.filter((r) => r.gate === g).length > 1);
  if (multi.length === 0) return;
  console.log('');
  console.log('-'.repeat(RULE_WIDTH));
  console.log('  SPLIT BY VERDICT — what the gate costs when it ACTUALLY RUNS');
  console.log('-'.repeat(RULE_WIDTH));
  console.log('');
  console.log(
    `  ${pad('GATE', 12)}${pad('VERDICT', 10)}${pad('N', 5)}${pad('MEDIAN', 10)}MAX`
  );
  console.log(
    `  ${'-'.repeat(11)} ${'-'.repeat(9)} ${'-'.repeat(4)} ${'-'.repeat(9)} ${'-'.repeat(9)}`
  );
  for (const r of rows) {
    if (!multi.includes(r.gate)) continue;
    console.log(
      `  ${pad(r.gate, 12)}${pad(r.status, 10)}${pad(r.samples, 5)}${pad(`${(r.median / 1000).toFixed(1)}s`, 10)}${(r.max / 1000).toFixed(1)}s`
    );
  }
  console.log('');
  console.log('  The combined table above reports ONE median per gate. When a gate');
  console.log('  mostly skips, that median describes the SKIP path, not the work.');
}

function printFindings(rows) {
  console.log('');
  console.log('-'.repeat(RULE_WIDTH));
  console.log('  FINDINGS');
  console.log('-'.repeat(RULE_WIDTH));
  console.log('');

  // Bimodality: a p90 far above the median means two execution paths, not noise.
  const bimodal = rows
    .filter((r) => r.median > 0 && r.p90 / r.median >= 10)
    .map((r) => `${r.gate} (median ${(r.median / 1000).toFixed(1)}s, p90 ${(r.p90 / 1000).toFixed(1)}s, ${Math.round(
      r.p90 / r.median
    )}x)`);
  if (bimodal.length > 0) {
    console.log('  Bimodal runtime — two execution paths, not tail noise:');
    for (const b of bimodal) console.log(`    ${b}`);
  } else {
    console.log('  No gate shows a bimodal distribution (p90 < 10x median).');
  }
  console.log('');

  const small = rows.filter((r) => r.samples < MIN_SAMPLES_FOR_PERCENTILE);
  if (small.length > 0) {
    console.log(`  * fewer than ${MIN_SAMPLES_FOR_PERCENTILE} samples: p90 is "the worst few runs",`);
    console.log(`    not a percentile. ${small.length} of ${rows.length} gates are in that state.`);
  }
  console.log('');
  console.log('  SLOW IS NOT A REASON TO DELETE. It is a reason to investigate.');
  console.log('  A gate that spends time verifying earns that time back when it works.');
  console.log('');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rows = within(readJournal(opts.journal), opts.hours);
  const summary = summarise(rows);

  if (opts.json) {
    console.log(JSON.stringify({ hours: opts.hours, gates: summary }, null, 2));
    return;
  }
  if (summary.length === 0) {
    console.log(`No timing records in ${opts.journal} within ${opts.hours}h.`);
    return;
  }
  printTable(summary, opts.hours);
  const byStatus = summariseByStatus(rows);
  printStatusTable(byStatus);
  printFindings(summary);
}


// Exported for the pinning test. summariseByStatus is the part that was wrong to
// omit: a gate whose median is dominated by its SKIP path reports a cost it does
// not have, and the split is what makes that visible.
module.exports = { summarise, summariseByStatus, percentile };

if (require.main === module) main();
