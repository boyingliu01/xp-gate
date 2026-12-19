#!/usr/bin/env node
/**
 * Find gate verdicts built as object literals instead of via `gateVerdict()`.
 *
 * ## Why an AST and not a grep
 *
 * The review of this design measured the three forms that actually occur:
 *
 *     return { status: 'SKIP', messages, exitCode: 0 };   // one line
 *         status: 'WARN',                                 // wrapped
 *     writeCache(..., { status: "current" })              // double quotes
 *
 * A regex catches the first and misses the rest. The TypeScript compiler API
 * already parses all three, and is already a dependency of this repo.
 *
 * ## Why the whole tree, not just the diff
 *
 * Every gate that builds its verdict by hand is a place where the verdict
 * protocol can drift. Reporting only files touched since a base commit would let
 * an untouched file keep a stale literal while the report showed no debt -- the
 * migration status has to describe the repository, not the commit.
 *
 * ## What this is NOT
 *
 * It does not detect "the same logic in two places" in general. #927 records four
 * routes for that which were measured and rejected; "the same behaviour" has no
 * mechanical definition. What IS mechanical is "this file constructs a verdict
 * outside the one constructor", and that is the shape 11 of the last 15 issues
 * shared.
 *
 * Usage:
 *   node scripts/check-verdict-literals.cjs           # report, exit 0
 *   node scripts/check-verdict-literals.cjs --verify  # exit 1 when any remain
 */
const { execFileSync } = require('node:child_process');
const { enumerateTracked } = require('../src/npm-package/lib/enumerate-tracked.cjs');
const fs = require('node:fs');
const path = require('node:path');

const VERDICT_STATUSES = new Set(['PASS', 'FAIL', 'SKIP', 'WARN', 'BLOCK', 'NOT_CHECKED']);

/** The text a computed property name denotes: a string literal or a plain template. */
function computedNameText(n, ts) {
  if (!ts.isComputedPropertyName(n)) return null;
  const e = n.expression;
  return (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : null;
}

/** The literal key a property name denotes, or null when it is dynamic. */
function nameTextOf(prop, ts) {
  const n = prop.name;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n)) return n.text;
  return computedNameText(n, ts);
}

/** Whether a property name is `status`, in any of the three spellings. */
function isStatusKey(prop, ts) {
  if (!ts.isPropertyAssignment(prop)) return false;
  return nameTextOf(prop, ts) === 'status';
}

/** Whether the initializer is a verdict literal (not a variable being forwarded). */
function isVerdictLiteral(prop, ts) {
  if (!ts.isPropertyAssignment(prop)) return false;
  const value = prop.initializer;
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    return VERDICT_STATUSES.has(value.text);
  }
  return false;
}

/** The property name of a field assignment/shorthand, or null for other nodes. */
function verdictFieldName(p, ts) {
  if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return null;
  if (ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isStringLiteral(p.name)) return p.name.text;
  return null;
}

/**
 * Whether an object literal is shaped like a gate verdict.
 *
 * Used to decide whether a spread is worth reporting: `{...row}` inside a report
 * table is not a verdict, while `{...base, messages}` is.
 *
 * @param node the object literal
 * @param ts the TypeScript module
 * @returns true when the literal has a verdict-shaped field
 */
function hasVerdictShape(node, ts) {
  return node.properties.some((p) => {
    const name = verdictFieldName(p, ts);
    return name === 'messages' || name === 'exitCode';
  });
}

/** Record a verdict-shaped object literal (or spread) into `found`. */
function classifyObjectLiteral(node, ts, source, found) {
  const literal = node.properties.some((p) => isStatusKey(p, ts) && isVerdictLiteral(p, ts));
  const line = source.getLineAndCharacterOfPosition(node.pos).line + 1;
  if (literal) { found.push({ line, kind: 'literal' }); return; }
  // A spread is only suspicious when the object ALSO carries verdict-shaped
  // fields (messages/exitCode), i.e. it looks like a GateOutput. Reporting
  // every spread produced 130+ hits across unrelated code, which is how a
  // check stops being read.
  if (hasVerdictShape(node, ts) && node.properties.some((p) => ts.isSpreadAssignment(p))) {
    found.push({ line, kind: 'spread' });
  }
}

/**
 * Offending line numbers in one file.
 *
 * @param {object} ts the TypeScript module
 * @param {string} file path to parse
 * @returns {Array<{line: number, kind: string}>}
 */
function scanFile(ts, file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) classifyObjectLiteral(node, ts, source, found);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Source files to scan: canonical TS/JS, never the byte-identical mirrors. */
function sourceFiles() {
  // #937: one enumerator owns the buffer, the timeout and the NUL separator.
  // Relative paths, as the filters below expect; the script is run from the root.
  return (enumerateTracked(process.cwd()) ?? [])
    .filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f))
    .filter((f) => !f.startsWith('src/npm-package/'))
    .filter((f) => !/\.test\.|\.spec\.|__tests__/.test(f))
    .filter((f) => fs.existsSync(f));
}

/** Every verdict hit across all source files, tagged with its file. */
function collectOffenders(ts) {
  const offenders = [];
  for (const file of sourceFiles()) {
    for (const hit of scanFile(ts, file)) offenders.push({ file, ...hit });
  }
  return offenders;
}

/** Group offenders by their file, preserving insertion order. */
function groupByFile(offenders) {
  const byFile = new Map();
  for (const o of offenders) {
    if (!byFile.has(o.file)) byFile.set(o.file, []);
    byFile.get(o.file).push(o);
  }
  return byFile;
}

function main() {
  let ts;
  try {
    ts = require('typescript');
  } catch {
    // No compiler, no check. Say so instead of reporting a clean tree.
    console.error('check-verdict-literals: typescript is not installed — NOT verified');
    return 0;
  }

  const offenders = collectOffenders(ts);

  if (offenders.length === 0) {
    console.log('✅ No gate verdicts constructed outside gateVerdict().');
    return 0;
  }

  // Group by file so the output reads as a migration status, not a wall.
  const byFile = groupByFile(offenders);
  console.log(`⚠️  ${offenders.length} verdict(s) built outside gateVerdict() in ${byFile.size} file(s):`);
  for (const [file, hits] of [...byFile.entries()].sort()) {
    const lines = hits.map((h) => `${h.line}${h.kind === 'spread' ? '(spread)' : ''}`).join(', ');
    console.log(`   ${file}: ${lines}`);
  }
  console.log('\nMigrate by calling gateVerdict(status, messages) — it derives exitCode, so a');
  console.log('gate cannot pair WARN with 1 or BLOCK with 0.');

  if (process.argv.includes('--verify')) return 1;
  return 0;
}

process.exit(main());
