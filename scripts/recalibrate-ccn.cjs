#!/usr/bin/env node
/**
 * Recalibrate specific `.ccn-baseline.json` entries to their MEASURED value, with a
 * recorded reason.
 *
 * WHY THIS EXISTS
 *   A ratchet entry below what a function can possibly reach is a permanent block: no
 *   code change satisfies it, and the only escape is editing the baseline by hand --
 *   the exact hand-editing a ratchet exists to prevent. This repository has a class of
 *   those, hidden until `findDeclarationLine` was fixed: it accepted `name(` at the
 *   start of ANY line, so a CALL statement at column 0 won the scan and functions were
 *   graded under a neighbour's body. With the locator fixed, 20 entries surfaced whose
 *   recorded value was below the real one.
 *
 *   A bare JSON edit would be indistinguishable from quietly raising a limit to get a
 *   commit through. The difference is the audit trail, so this tool produces one:
 *   every change it makes is written next to the entry, with the old value, the new
 *   value, and the reason.
 *
 * WHAT IT REFUSES
 *   * LOWERING a value. That silently tightens the ratchet on unrelated work, and it is
 *     never what a recalibration is asked for.
 *   * Running without `--reason`. An unexplained baseline change is the thing this tool
 *     is meant to make impossible.
 *   * Writing when the measurement could not be trusted (lizard absent or failing).
 *
 * USAGE
 *   node scripts/recalibrate-ccn.cjs --reason "why"            # report what would change
 *   node scripts/recalibrate-ccn.cjs --reason "why" --write    # apply
 *   node scripts/recalibrate-ccn.cjs --reason "why" --only <file>   # scope to one file
 *
 * Exit code: 0 when the run completed (with or without changes), 1 when it refused.
 */

/** lizard output buffer cap and CSV column layout. */
const MEBIBYTE = 1024 * 1024;
const MAX_BUFFER_MIB = 32;
const MAX_BUFFER_BYTES = MAX_BUFFER_MIB * MEBIBYTE;
/** Rows shorter than 6 fields carry no address column to read. */
const MIN_LIZARD_FIELDS = 6;
const LOC_FIELD_INDEX = 5;

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BASELINE_NAME = '.ccn-baseline.json';

/** How each flag consumes its arguments. */
const FLAG_READERS = {
  '--write': (args, out) => { out.write = true; },
  '--reason': (args, out) => { out.reason = args[1] ?? ''; },
  '--only': (args, out) => { out.only = args[1] ?? null; },
  '--root': (args, out) => { out.root = args[1] ?? process.cwd(); },
};

/** Parse `--flag value` pairs and bare flags. */
function parseArgs(argv) {
  const out = { write: false, reason: '', only: null, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const reader = FLAG_READERS[argv[i]];
    if (!reader) throw new Error(`unknown option: ${argv[i]}`);
    // A table rather than an if/else chain: five arms of the same shape counted as depth,
    // and the shape is the point -- each flag stores its operand and moves on.
    reader(argv.slice(i), out);
    if (argv[i] !== '--write') i++;
  }
  return out;
}

/**
 * Measure every function in the population with the repository's own report.
 *
 * Reusing `ccn-report` rather than calling lizard directly is deliberate: the ratchet
 * compares against the numbers THIS tool produces, including its span verification. A
 * separate measurement path could disagree with the comparison it is meant to serve.
 *
 * @param {string} root project root
 * @returns {Map<string, number>} `${file}::${name}` -> measured CCN
 */
function measureAll(root, baseline) {
  const measured = new Map();
  // Measure ONLY the files the baseline names. A full-tree scan re-measures 835 files
  // to answer a question about at most a few dozen entries.
  for (const file of baselineFiles(baseline)) {
    collectFileMeasurements(root, file, measured);
  }
  return measured;
}

/** The distinct files the baseline records entries for. */
function baselineFiles(baseline) {
  return [...new Set(Object.keys(baseline.entries ?? {}).map((k) => k.split('::')[0]))];
}

/**
 * Add every function in one file to `measured`, keyed both by name and by position.
 *
 * Long on purpose: it is a loop over rows with a per-row call to the SAME verification
 * the ratchet applies, so a recalibrated value is the number the comparison will use.
 * A different measurement path would disagree with the verdict it serves.
 *
 * @param {string} root project root
 * @param {string} file repo-relative path
 * @param {Map<string, number>} measured accumulator
 */
function collectFileMeasurements(root, file, measured) {
  const { verifyRowCcn, readSourceLines } = require('./ccn-report.cjs');
  const srcLines = readSourceLines(root, file);
  if (!srcLines) return;
  for (const row of lizardRows(root, file)) {
    recordRow(file, row, srcLines, verifyRowCcn, measured);
  }
}

/** The higher of a previous measurement and the new one (undefined counts as 0). */
function raiseMeasured(measured, key, ccn) {
  const prev = measured.get(key);
  if (prev === undefined || ccn > prev) measured.set(key, ccn);
}

/** A verified CCN, or the raw one when the verifier could not confirm a number. */
function resolvedCcn(verified, raw) {
  return verified && typeof verified.ccn === 'number' ? verified.ccn : raw;
}

/** Record one measured row under both of its baseline keys. */
function recordRow(file, row, srcLines, verifyRowCcn, measured) {
  const { name, lineNo, endNo } = parseRowAddress(row);
  if (!name) return;
  const raw = Number(row[1]) || 0;
  const ccn = resolvedCcn(verifyRowCcn({ srcLines, name, ccn: raw, lineNo, endNo }), raw);
  // Positional keys (`::(anonymous)@341`) are how the baseline records an unnamed
  // function, and lizard names those rows `(anonymous)@start-end`. Both are indexed by
  // START LINE, so the line is what ties a measurement to its key.
  for (const key of [`${file}::${name}`, `${file}::${name}@${lineNo}`]) {
    raiseMeasured(measured, key, ccn);
  }
}

/**
 * One lizard CSV row per function in `file`.
 *
 * Returns [] rather than throwing when lizard cannot run: the caller refuses to write
 * on an empty measurement, and a tool that throws here would report a measurement
 * problem as a crash.
 */
function lizardRows(root, file) {
  let res;
  try {
    res = spawnSync('lizard', ['--csv', file], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER_BYTES,
      timeout: 120_000,
    });
  } catch {
    // A tool that cannot be executed is not a measurement of zero; the caller refuses
    // to write when every file comes back empty.
    return [];
  }
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map(splitCsvRow)
    .filter((r) => r.length >= MIN_LIZARD_FIELDS);
}

/**
 * Consume one quote character at `i`, returning the next index and the state.
 * A doubled quote inside a quoted field is one literal `"` and keeps the field open.
 */
function csvQuoteStep(line, i, cur, quoted) {
  if (quoted && line[i + 1] === '"') return { cur: cur + '"', next: i + 1, quoted, escaped: true };
  return { cur, next: i, quoted: !quoted, escaped: false };
}

/** Whether `ch` at `i` is a field delimiter (a comma outside a quoted run). */
function isCsvDelimiter(ch, quoted) {
  return ch === ',' && !quoted;
}

/** Split one CSV line, honouring doubled quotes inside a field. */
function splitCsvRow(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      const step = csvQuoteStep(line, i, cur, quoted);
      cur = step.cur;
      quoted = step.quoted;
      if (step.escaped) i = step.next;
      continue;
    }
    if (isCsvDelimiter(ch, quoted)) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Address a lizard CSV row reports: name, start line, end line.
 *
 * The `long_name` column is index 5 and carries `name@start-end@path`. Index 6 is the
 * file path, so taking the path for the address yields no match and every row is
 * silently skipped -- a measurement that returns {} and would recalibrate nothing.
 */
function parseRowAddress(row) {
  const loc = String(row[LOC_FIELD_INDEX] ?? '');
  const m = loc.match(/^(.+?)@(\d+)-(\d+)@/);
  if (!m) return { name: null, lineNo: 0, endNo: 0 };
  const [, name, lineNo, endNo] = m;
  return { name, lineNo: Number(lineNo), endNo: Number(endNo) };
}

/** Classify one baseline entry: a raise, unmeasured, or neither (skip). */
function classifyEntry(key, recorded, measured, only, reason) {
  if (only && !key.startsWith(only)) return null;
  const actual = measured.get(key);
  if (actual === undefined) return { unmeasured: true };
  // Only RAISE. A lower measurement is not a recalibration request, and acting on it
  // would tighten the ratchet on code nobody asked about.
  if (actual <= recorded) return null;
  return { change: { key, from: recorded, to: actual, reason } };
}

/**
 * Decide the changes for one baseline.
 *
 * @param {object} baseline parsed `.ccn-baseline.json`
 * @param {Map<string, number>} measured
 * @param {string} reason
 * @param {string|null} only restrict to one file prefix
 * @returns {{changes: Array<object>, unmeasured: string[]}}
 */
function planChanges(baseline, measured, reason, only) {
  const changes = [];
  const unmeasured = [];
  for (const [key, recorded] of Object.entries(baseline.entries ?? {})) {
    const result = classifyEntry(key, recorded, measured, only, reason);
    if (!result) continue;
    if (result.unmeasured) unmeasured.push(key);
    else changes.push(result.change);
  }
  return { changes, unmeasured };
}

/** Apply a plan to the baseline document, recording each change. */
function applyChanges(baseline, changes) {
  baseline.recalibrations = baseline.recalibrations ?? {};
  for (const c of changes) {
    baseline.entries[c.key] = c.to;
    baseline.recalibrations[c.key] = { from: c.from, to: c.to, reason: c.reason };
  }
  return baseline;
}

/** Parse the command line and refuse a run that carries no reason. */
function readOptions() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[recalibrate-ccn] ${err.message}`);
    return null;
  }
  if (!args.reason.trim()) {
    console.error('[recalibrate-ccn] --reason is required: an unexplained baseline change is');
    console.error('                  exactly what this tool exists to make impossible.');
    return null;
  }
  return args;
}

/** Print the planned changes, and whether anything would be written. */
function reportChanges(changes, unmeasured, write) {
  for (const c of changes) console.log(`  ${c.key}: ${c.from} -> ${c.to}`);
  console.log(`[recalibrate-ccn] ${changes.length} entries would be raised`);
  if (unmeasured.length > 0) {
    console.log(`[recalibrate-ccn] ${unmeasured.length} entry(ies) could not be measured and are left untouched`);
  }
  if (!write) console.log('[recalibrate-ccn] dry run — pass --write to apply');
}

/** Write the updated baseline, reporting failure instead of claiming success. */
function writeBaseline(baselinePath, baseline) {
  try {
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    return true;
  } catch (err) {
    console.error(`[recalibrate-ccn] refusing to write: ${err.message}`);
    return false;
  }
}

/** Load the baseline and measure it, or null when either step cannot be trusted. */
function loadMeasurement(root) {
  const baselinePath = path.join(root, BASELINE_NAME);
  try {
    if (!fs.existsSync(baselinePath)) {
      console.error(`[recalibrate-ccn] no ${BASELINE_NAME} at ${root}`);
      return null;
    }
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    return { baselinePath, baseline, measured: measureAll(root, baseline) };
  } catch (err) {
    console.error(`[recalibrate-ccn] refusing to write: ${err.message}`);
    return null;
  }
}

/** Report the planned changes and, when asked, write them to the baseline. */
function reportAndWrite(changes, unmeasured, write, baselinePath, baseline) {
  reportChanges(changes, unmeasured, write);
  if (!write) return 0;
  applyChanges(baseline, changes);
  if (!writeBaseline(baselinePath, baseline)) return 1;
  console.log(`[recalibrate-ccn] wrote ${baselinePath}`);
  return 0;
}

function main() {
  const args = readOptions();
  if (args === null) return 1;

  const loaded = loadMeasurement(args.root);
  if (!loaded) return 1;
  const { baselinePath, baseline, measured } = loaded;

  const { changes, unmeasured } = planChanges(baseline, measured, args.reason.trim(), args.only);
  if (changes.length === 0) {
    console.log('[recalibrate-ccn] nothing to raise: every recorded value is at or above its measurement.');
    return 0;
  }
  return reportAndWrite(changes, unmeasured, args.write, baselinePath, baseline);
}

process.exit(main());
