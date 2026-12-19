/**
 * Lizard CSV row collection for one source file.
 *
 * Split out of `ccn-report.cjs`, which sits at its 1050-line bound -- a size that
 * leaves no room for any new helper in that file. The row loop has its own
 * branches (header/skip/unverified/duplicate) that are unrelated to discovery or
 * resolution; keeping them here lets the reporter stay under its ceiling.
 *
 * Dependencies are injected rather than required: they live in ccn-report.cjs
 * (or its own helpers) and requiring them back would create a cycle. Passing them
 * in also makes the row loop unit-testable without loading the whole CLI.
 */
'use strict';

/**
 * Collect verified lizard rows for one file into the shared accumulators.
 *
 * @param {object} args collection inputs plus injected helpers
 * @returns {{ dataRows: number, sawHeader: boolean }}
 */
function parseCcn(f) {
  const ccn = parseInt(f[1], 10);
  return Number.isFinite(ccn) ? ccn : null;
}

function headerOrSkip(kind) {
  return kind === 'header' || kind === 'skip';
}

function truthyOrUndefined(v) {
  return v || undefined;
}

function n0(v) {
  return parseInt(v, 10) || 0;
}
function pushRow(line, ctx) {
  const { rel, bucket, srcLines, functions, byRowKey, unverifiedRows, deps } = ctx;
  const { parseCsvLine, parseLongName, verifyRowCcn, noteUnverifiedRow, mergeDuplicateRow } = deps;
  const f = parseCsvLine(line);
  const ccn = parseCcn(f);
  if (ccn === null) return;
  const { name, lineNo, endNo } = parseLongName(f);
  const verified = verifyRowCcn({ srcLines, name, ccn, lineNo, endNo });
  noteUnverifiedRow({ verified, bucket, name, srcLines, lineNo, ccn, rel, unverifiedRows });
  const { inflated } = verified;
  const verifiedCcn = verified.ccn;
  const rowKey = `${rel.replace(/\\/g, '/')}::${name}::${lineNo}`;
  const nloc = n0(f[0]);
  if (mergeDuplicateRow({ functions, byRowKey, rowKey, ccn: verifiedCcn, nloc })) return;
  byRowKey.set(rowKey, functions.length);
  functions.push({ _rowKey: rowKey, file: rel.replace(/\\/g, '/'), bucket, name, ccn: verifiedCcn, nloc, line: n0(lineNo), span_inflated: truthyOrUndefined(inflated) });
}

function collectCsvRows({ csv, rel, bucket, srcLines, functions, byRowKey, unverifiedRows, deps }) {
  const { classifyCsvLine } = deps;
  const ctx = { rel, bucket, srcLines, functions, byRowKey, unverifiedRows, deps };
  let dataRows = 0;
  let sawHeader = false;
  for (const line of csv.split(/\r?\n/)) {
    const kind = classifyCsvLine(line);
    if (headerOrSkip(kind)) { sawHeader ||= kind === 'header'; continue; }
    dataRows++;
    pushRow(line, ctx);
  }
  return { dataRows, sawHeader };
}

module.exports = { collectCsvRows };
