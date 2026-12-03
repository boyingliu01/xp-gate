#!/usr/bin/env node
// ============================================================================
// meta-gate recall history (#898)
//
// WHY THIS EXISTS
//   The meta-gate answers "did the gates catch the defects we know about, TODAY".
//   That is a point value, and the question that actually matters is whether
//   recall is DEGRADING: a gate gets touched by a refactor, stops seeing the
//   defect it was built for, and 4/4 quietly becomes 3/4 — with nobody able to
//   say which change started it, because the run that produced the number was
//   thrown away when it finished.
//
//   Every value is in the series, and the series must survive two things:
//
//   1. THE DENOMINATOR CHANGES. #897 requires the corpus to grow with every
//      fail-open fix. "4/4" and "8/8" are the same ratio and opposite news: a
//      record that stored only the ratio cannot tell them apart, and adding
//      fixtures would read as a recall regression.
//
//   2. THE ANSWER IS PER FIXTURE. "recall fell by one" is not actionable.
//      "fixture 03-extension-blind went CAUGHT -> MISS on 2026-12-01" is.
//
//   This is the same shape as `.quality-history.jsonl`: one JSONL record per run,
//   append-only, parsed defensively. `.quality-history.jsonl` tracks whether the
//   gates RAN; this tracks whether they still SEE anything.
//
// USAGE
//   node tests/meta-gate/history.mjs --append <file> --json <result.json> --version <v>
//   node tests/meta-gate/history.mjs --trend <file>
//
//   `--json` takes the meta-gate runner's own `--json` payload (a file path, or
//   `-` for stdin), so the CI step is a pipe rather than a second computation.
//
// EXIT CODE
//   --append: 0 recorded, 1 could not record (a missing history is never assumed).
//   --trend:  0 every fixture is still caught at its latest observation,
//             1 at least one fixture regressed or is currently MISS,
//             2 the history could not be read at all.
// ============================================================================

import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** How many records the trend prints before summarising the rest. */
const TREND_TAIL = 10;

/**
 * Parse a JSONL history, reporting how many lines could not be read.
 *
 * A corrupt line must never enter the series as "no misses" — that would turn an
 * unreadable record into a clean one. The count is returned so the report can say
 * the series is incomplete instead of silently shrinking.
 *
 * @param {string} text
 * @returns {{records: Array<object>, skipped: number}}
 */
function parseHistory(text) {
  const records = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      // A record without a date cannot be placed in the series, and a record
      // without a denominator cannot be compared with the next one. Both are
      // unusable rather than merely incomplete.
      if (!parsed || typeof parsed.date !== 'string' || typeof parsed.total !== 'number') {
        skipped++;
        continue;
      }
      records.push(parsed);
    } catch {
      skipped++;
    }
  }
  return { records, skipped };
}

/**
 * Turn one runner result into a history record.
 *
 * `cases` is stored as `{name: CAUGHT|MISS}` rather than a list of misses,
 * because the per-fixture comparison below needs to know about fixtures that were
 * ABSENT from the previous run — a fixture that disappears is a coverage loss, not
 * a pass.
 *
 * @param {{cases?: Array<{name: string, caught: boolean}>}} result runner --json payload
 * @param {{date?: string, version?: string}} meta
 * @returns {object}
 */
function buildRecord(result, meta = {}) {
  const cases = Array.isArray(result?.cases) ? result.cases : [];
  const perCase = {};
  for (const c of cases) perCase[c.name] = c.caught ? 'CAUGHT' : 'MISS';
  const misses = cases.filter((c) => !c.caught).map((c) => c.name);
  return {
    date: meta.date ?? new Date().toISOString(),
    version: meta.version ?? 'unknown',
    total: cases.length,
    caught: cases.length - misses.length,
    misses,
    cases: perCase,
  };
}

/**
 * Compare consecutive records and name every fixture that changed state.
 *
 * Only transitions INTO MISS are regressions. CAUGHT after MISS is the fixture
 * being fixed, which is the point of the work, and is reported separately so the
 * series reads as a story rather than a list of complaints.
 *
 * A fixture present in the older record and absent from the newer one is
 * reported as DROPPED: the corpus lost a case, and silence would make that look
 * like the fixture was never there.
 *
 * @param {Array<object>} records oldest first
 * @returns {Array<{fixture: string, from: string, to: string, date: string}>}
 */
function transitions(records) {
  const events = [];
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1];
    const cur = records[i];
    for (const [fixture, before] of Object.entries(prev.cases ?? {})) {
      const after = (cur.cases ?? {})[fixture];
      if (after === undefined) {
        events.push({ fixture, from: before, to: 'DROPPED', date: cur.date });
      } else if (after !== before) {
        events.push({ fixture, from: before, to: after, date: cur.date });
      }
    }
  }
  return events;
}

/**
 * The fixture's state at its most recent observation.
 *
 * A fixture dropped from the corpus keeps its last known state rather than being
 * forgotten: "we stopped measuring it" is not evidence that it is fixed.
 *
 * @param {Array<object>} records oldest first
 * @returns {Map<string, {state: string, date: string}>}
 */
function latestState(records) {
  const state = new Map();
  for (const r of records) {
    for (const [fixture, value] of Object.entries(r.cases ?? {})) {
      state.set(fixture, { state: value, date: r.date });
    }
  }
  return state;
}

/**
 * Print the series and its transitions.
 *
 * @param {Array<object>} records oldest first
 * @param {number} skipped unreadable lines
 * @returns {number} exit code
 */
function printTrend(records, skipped) {
  for (const r of records.slice(-TREND_TAIL)) {
    console.log(`  ${r.date}  v${r.version}  ${r.caught}/${r.total} caught${r.misses.length ? `  misses: ${r.misses.join(', ')}` : ''}`);
  }
  if (records.length > TREND_TAIL) console.log(`  (${records.length - TREND_TAIL} earlier run(s) not shown)`);
  if (skipped > 0) console.log(`\n  SKIPPED ${skipped} unreadable history line(s) — the series is incomplete, not clean.`);

  const events = transitions(records);
  console.log('');
  for (const e of events) {
    const kind = e.to === 'MISS' ? 'REGRESSED' : e.to === 'DROPPED' ? 'DROPPED' : 'RECOVERED';
    console.log(`  ${kind.padEnd(9)} ${e.fixture}  ${e.from} -> ${e.to}  (observed ${e.date})`);
  }
  if (events.length === 0) console.log('  no fixture has changed state across the recorded runs.');

  const state = latestState(records);
  const broken = [...state.entries()].filter(([, v]) => v.state === 'MISS');
  if (broken.length > 0) {
    console.log('');
    for (const [fixture, v] of broken) console.log(`  MISS      ${fixture}  still not caught as of ${v.date}`);
  }
  return broken.length > 0 || events.some((e) => e.to === 'MISS') ? 1 : 0;
}

/**
 * Parse `--flag value` pairs.
 * @param {string[]} argv
 * @returns {Record<string,string|boolean>}
 */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch (error) {
    throw new Error(`cannot read stdin: ${String(error.message).slice(0, 200)}`);
  }
}

/**
 * Read a JSON payload from `-` (stdin), an inline JSON string, or a file path.
 *
 * All three shapes occur in practice: CI pipes the runner's output, a test hands
 * over a literal, and an operator points at a saved artifact. Trying them in that
 * order means the caller never has to convert.
 *
 * @param {string} source
 * @returns {object}
 */
function readPayload(source) {
  if (source === '-') return JSON.parse(readStdin());
  if (source.trimStart().startsWith('{')) return JSON.parse(source);
  // `appendMode` turns a throw here into a named failure; the read is wrapped so
  // a missing file and a malformed one are equally non-silent.
  try {
    return JSON.parse(readFileSync(source, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${source}: ${String(error.message).slice(0, 200)}`);
  }
}

/**
 * `--append`: add one record built from the runner's `--json` payload.
 * @param {Record<string,string|boolean>} args
 * @returns {number}
 */
function appendMode(args) {
  const target = args.append;
  const source = args.json;
  if (typeof target !== 'string' || typeof source !== 'string') {
    console.error('history: --append <file> and --json <file|-> are both required');
    return 1;
  }
  let payload;
  try {
    payload = readPayload(source);
  } catch (error) {
    console.error(`history: cannot read the runner result: ${String(error.message).slice(0, 200)}`);
    return 1;
  }
  // A runner that could not produce a verdict must not be recorded as a run: an
  // empty `cases` array would enter the series as "0/0 caught", which reads as a
  // clean day.
  if (!Array.isArray(payload?.cases) || payload.cases.length === 0) {
    console.error(`history: refusing to record a run with no fixtures${payload?.error ? `: ${payload.error}` : ''}`);
    return 1;
  }
  const record = buildRecord(payload, { date: typeof args.date === 'string' ? args.date : undefined, version: typeof args.version === 'string' ? args.version : undefined });
  try {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    console.error(`history: cannot write ${target}: ${String(error.message).slice(0, 200)}`);
    return 1;
  }
  console.log(`history: recorded ${record.caught}/${record.total} caught -> ${target}`);
  return 0;
}

/**
 * `--trend`: print the series and name every fixture that changed state.
 * @param {string} path
 * @returns {number}
 */
function trendMode(path) {
  if (!existsSync(path)) {
    console.error(`history: no history at ${path} — nothing has been recorded yet, so there is no trend to read.`);
    return 2;
  }
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    console.error(`history: cannot read ${path}: ${String(error.message).slice(0, 200)}`);
    return 2;
  }
  const { records, skipped } = parseHistory(text);
  if (records.length === 0) {
    console.error(`history: ${path} holds no readable record (${skipped} line(s) skipped) — an unreadable history is not an empty one.`);
    return 2;
  }
  return printTrend(records, skipped);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.append === 'string') return appendMode(args);
  if (typeof args.trend === 'string') return trendMode(args.trend);
  console.error('usage: history.mjs --append <file> --json <file|-> [--version v] [--date iso]');
  console.error('       history.mjs --trend <file>');
  return 2;
}

process.exit(main());
