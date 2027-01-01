/**
 * CCN ratchet for the TypeScript gate-3 path (#936).
 *
 * The shell gate-3 has always honored `.ccn-baseline.json`: a recorded function
 * is judged against its own recorded value (it may improve, never worsen), and
 * only NEW functions face the absolute warn/block thresholds. The TS rewrite
 * ignored the baseline entirely, so the same commit BLOCKED under `check --all`
 * and PASSED under the pre-commit hook. This module ports the shell semantics
 * as pure functions so both paths can be tested against the same contract.
 *
 * Shell reference: githooks/lib/ccn-ratchet.sh `evaluate_ccn_ratchet()`.
 * Verdict lines: BLOCK / LOWER / OK / WARN / UNVERIFIED — the caller turns
 * BLOCK rows into a FAIL verdict; WARN and LOWER are advisory.
 */
import fs from 'fs';
import path from 'path';
import * as childProcess from 'node:child_process';

/** Default thresholds, matching the shell gate's CCN_WARN/CCN_BLOCK defaults. */
export const RATCHET_WARN_THRESHOLD = 5;
export const RATCHET_BLOCK_THRESHOLD = 10;
const CSV_FILE_COLUMN = 6;
const CSV_LINE_COLUMN = 9;

/** A single graded function row. */
export interface RatchetRow {
  readonly key: string;
  readonly name: string;
  readonly ccn: number;
  readonly file: string;
  readonly line: number;
}

/** Verdict for one function. */
export interface RatchetVerdict {
  readonly kind: 'BLOCK' | 'WARN' | 'LOWER' | 'OK' | 'UNVERIFIED';
  readonly name: string;
  readonly ccn: number;
  readonly baseline?: number;
  readonly line: string;
}

/** Names lizard emits for anonymous callbacks (keyed by position). */
const ANONYMOUS_NAMES = new Set(['(anonymous)', '(anon)']);

const TEST_PATH =
  /(^|[\\/])__tests?__[\\/]|(^|[\\/])(tests?)[\\/]|\.test\.[cm]?[jt]sx?$|(^|[\\/])test_[^\\/]*\.py$|_test\.(py|go)$|Test\.java$|Tests\.java$/i;
const MIRROR_PREFIX = /^src\/npm-package\//;
const PLUGIN_BUNDLE_PREFIX = /^plugins\/[^/]+\/src\//;
const HOST_CLOSURE_PREFIX = /^plugins\/[^/]+\/client\/client\.js$/;

/** Whether a path is production code under the same buckets ccn-report uses. */
export function isProductionRatchetPath(file: string): boolean {
  const p = file.replace(/\\/g, '/');
  return !TEST_PATH.test(p) && !MIRROR_PREFIX.test(p)
    && !PLUGIN_BUNDLE_PREFIX.test(p) && !HOST_CLOSURE_PREFIX.test(p);
}

/**
 * Read `.ccn-baseline.json` `entries` into a Map. A missing or unparseable
 * baseline returns an empty map — the caller must announce that no function is
 * protected (the shell path warns on stderr) rather than silently grading as
 * if every function were new.
 */
function isEntryMap(entries: unknown): boolean {
  return Boolean(entries && typeof entries === 'object');
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function addBaselineEntries(parsed: unknown, out: Map<string, number>): void {
  const entries = parsed && (parsed as { entries?: unknown }).entries;
  if (!isEntryMap(entries)) return;
  for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
    if (isFiniteNumber(value)) out.set(key, value);
  }
}

/** Parsed baseline document: entries plus the optional standing-debt marker. */
export interface BaselineDocument {
  readonly entries: Map<string, number>;
  readonly standing?: number;
}

/** Parse a baseline JSON string into entries + standing. Invalid input yields empty. */
export function parseBaselineDocument(raw: string): BaselineDocument {
  const entries = new Map<string, number>();
  try {
    const parsed: unknown = JSON.parse(raw);
    addBaselineEntries(parsed, entries);
    const standing = (parsed as { standing?: unknown } | null)?.standing;
    if (typeof standing === 'number' && Number.isFinite(standing)) return { entries, standing };
  } catch {
    /* empty/unparseable baseline is reported by the caller, not here */
  }
  return { entries };
}

export function readBaselineDocument(root: string): BaselineDocument {
  const file = path.join(root, '.ccn-baseline.json');
  try {
    return parseBaselineDocument(fs.readFileSync(file, 'utf8'));
  } catch {
    return { entries: new Map() };
  }
}

export function readBaseline(root: string): Map<string, number> {
  return readBaselineDocument(root).entries;
}

/** One way a refreshed baseline can absorb new complexity debt. */
export interface BaselineGrowthFinding {
  readonly key: string;
  readonly kind: 'new' | 'increased';
  readonly previous?: number;
  readonly current: number;
}

/**
 * #1211: a baseline refresh must not launder new high-CCN debt. New entries
 * above the block threshold and any entry whose recorded CCN rose are growth.
 * New medium-complexity functions (<= block) are deliberately allowed: they are
 * WARN-level and normal code should not be forced into the baseline.
 */
export function baselineGrowthFindings(
  previous: Map<string, number>,
  current: Map<string, number>,
  blockThreshold: number = RATCHET_BLOCK_THRESHOLD,
): BaselineGrowthFinding[] {
  const out: BaselineGrowthFinding[] = [];
  for (const [key, value] of current) {
    const old = previous.get(key);
    if (old === undefined) {
      if (value > blockThreshold) out.push({ key, kind: 'new', current: value });
    } else if (value > old) {
      out.push({ key, kind: 'increased', previous: old, current: value });
    }
  }
  return out;
}

/**
 * Compare the working-tree baseline against HEAD's baseline. Returns [] when
 * git/HEAD is unavailable (fresh repo, unit tests) or either file is unreadable.
 * Lazy child_process access keeps tests that mock child_process without
 * execFileSync from breaking on this advisory comparison.
 */
export function baselineGrowthForRoot(root: string): BaselineGrowthFinding[] {
  if (typeof childProcess.execFileSync !== 'function') return [];
  let previousRaw: string;
  try {
    previousRaw = childProcess.execFileSync('git', ['show', 'HEAD:.ccn-baseline.json'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  const previous = parseBaselineDocument(previousRaw).entries;
  const current = readBaselineDocument(root).entries;
  if (current.size === 0) return [];
  return baselineGrowthFindings(previous, current);
}

/**
 * Whether `.ccn-baseline.json` is present. An empty entries map is a valid
 * baseline under the block-threshold policy, so callers cannot infer absence
 * from `readBaseline(root).size === 0`.
 *
 * Existence is checked with `stat`, not by reading the file: an existing but
 * unreadable or unparseable baseline must keep the ratchet ACTIVE (fail closed
 * with an empty map), never make it look absent and fall back to the legacy
 * threshold path. Only a proven ENOENT means "no baseline".
 */
export function hasBaselineFile(root: string): boolean {
  try {
    fs.statSync(path.join(root, '.ccn-baseline.json'));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Compute the baseline key for a function row, mirroring baselineKey() in
 * scripts/ccn-report.cjs: `file::name`, with `@line` for anonymous or duplicate
 * names so two rows cannot share one entry and regress against each other.
 */
export function ratchetKey(
  file: string,
  name: string,
  line: number,
  nameCounts: Map<string, number>,
): string {
  const base = `${file}::${name}`;
  if (ANONYMOUS_NAMES.has(name)) return `${base}@${line}`;
  const seen = nameCounts.get(base) ?? 1;
  return seen > 1 ? `${base}@${line}` : base;
}

/** Count how many rows carry each `${file}::${name}` pair. */
export function countRatchetNames(rows: readonly RatchetRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const base = `${r.file}::${r.name}`;
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  return counts;
}

/**
 * Parse lizard `--csv` output into ratchet rows.
 *
 * Columns: NLOC, CCN, tokens, params, location-size, fn@start-end@path,
 * path, name, signature, start, end. Only numeric CCN rows count; an empty
 * result means UNVERIFIED, never a clean pass.
 */
function parseCsvCell(v: string | undefined): string {
  return (v ?? '').replace(/^"|"$/g, '');
}

function parseCcnText(cols: string[]): number | null {
  const ccnText = cols[1]?.trim() ?? '';
  return /^\d+$/.test(ccnText) ? parseInt(ccnText, 10) : null;
}

function parseRatchetRow(line: string): RatchetRow | null {
  const cols = line.split(',');
  if (cols.length < 7) return null;
  const ccn = parseCcnText(cols);
  if (ccn === null) return null;
  const file = parseCsvCell(cols[CSV_FILE_COLUMN]).replace(/\\/g, '/');
  const name = parseCsvCell(cols[7]);
  const lineNo = parseInt(cols[CSV_LINE_COLUMN] ?? '0', 10) || 0;
  return { key: '', name, ccn, file, line: lineNo };
}

export function parseRatchetRows(csv: string): RatchetRow[] {
  const rows: RatchetRow[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const row = parseRatchetRow(line);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Grade every function row against the baseline and thresholds.
 * Returns one verdict per row, plus a single UNVERIFIED row when no row carried
 * a numeric CCN (a gate that graded nothing must not look clean).
 */
function gradeAgainstRecorded(r: RatchetRow, recorded: number): RatchetVerdict {
  if (r.ccn > recorded) {
    return {
      kind: 'BLOCK', name: r.name, ccn: r.ccn, baseline: recorded,
      line: `BLOCK ${r.name} CCN=${r.ccn} baseline=${recorded} (ratchet: worse than recorded)`,
    };
  }
  if (r.ccn < recorded) {
    return {
      kind: 'LOWER', name: r.name, ccn: r.ccn, baseline: recorded,
      line: `LOWER ${r.name} CCN=${r.ccn} baseline=${recorded} (improved)`,
    };
  }
  return {
    kind: 'OK', name: r.name, ccn: r.ccn, baseline: recorded,
    line: `OK ${r.name} CCN=${r.ccn} at baseline`,
  };
}

function gradeAsNew(r: RatchetRow, warn: number, block: number): RatchetVerdict {
  if (r.ccn > block) {
    return {
      kind: 'BLOCK', name: r.name, ccn: r.ccn,
      line: `BLOCK ${r.name} CCN=${r.ccn} (${r.file} exceeds block threshold)`,
    };
  }
  if (r.ccn > warn) {
    return {
      kind: 'WARN', name: r.name, ccn: r.ccn,
      line: `WARN ${r.name} CCN=${r.ccn} (${r.file} new/over warn threshold)`,
    };
  }
  return { kind: 'OK', name: r.name, ccn: r.ccn, line: `OK ${r.name} CCN=${r.ccn}` };
}

function gradeOneRow(
  r: RatchetRow,
  counts: Map<string, number>,
  baseline: Map<string, number>,
  warn: number,
  block: number,
): RatchetVerdict {
  const key = ratchetKey(r.file, r.name, r.line, counts);
  const recorded = baseline.get(key);
  if (recorded !== undefined && recorded > block) return gradeAgainstRecorded(r, recorded);
  return gradeAsNew(r, warn, block);
}

export function gradeRatchet(
  rows: readonly RatchetRow[],
  baseline: Map<string, number>,
  warn = RATCHET_WARN_THRESHOLD,
  block = RATCHET_BLOCK_THRESHOLD,
): RatchetVerdict[] {
  if (rows.length === 0) {
    return [{ kind: 'UNVERIFIED', name: '', ccn: 0, line: 'UNVERIFIED no parsable CCN row' }];
  }
  const counts = countRatchetNames(rows);
  return rows.map((r) => gradeOneRow(r, counts, baseline, warn, block));
}
