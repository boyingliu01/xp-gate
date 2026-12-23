#!/usr/bin/env node
/**
 * Normalize the path separators in a detect-secrets baseline (issue #735).
 *
 * WHY THIS EXISTS
 * ---------------
 * On Windows, `detect-secrets scan --baseline .secrets.baseline` writes
 * backslash paths (`src\\a.ts`) where a Linux run writes forward slashes
 * (`src/a.ts`). The baseline is committed, so the two forms fight each other:
 * a Windows scan rewrites ~322 lines, a Linux scan rewrites them back, and the
 * diff is pure formatting. That permanently poisons the one signal the baseline
 * carries — "did a NEW secret appear?" — because a real new entry is now
 * indistinguishable from separator churn without reading every line.
 *
 * The fix is to canonicalize on forward slashes, which is what every
 * detect-secrets release on every platform already produces for paths that did
 * not come from a Windows walk. This is not a re-interpretation of the data:
 * `src\\a.ts` and `src/a.ts` name the same file, and treating them as two
 * entries is the bug.
 *
 * WHAT IT TOUCHES
 * ---------------
 * ONLY top-level `results` keys and each entry's `filename` field. Nothing else
 * is read, reordered, re-indented or recomputed — notably `hashed_secret`,
 * `line_number`, `type` and the `is_*` flags are carried through untouched, so
 * an entry that allowed a specific secret on a specific line keeps meaning
 * exactly that.
 *
 * USAGE
 *   node scripts/normalize-secrets-baseline.cjs [path]   # default .secrets.baseline
 *   node scripts/normalize-secrets-baseline.cjs --check  # exit 1 if it WOULD change
 *
 * `--check` is the idempotency gate: running the normalizer twice must leave the
 * second diff empty, and that property is asserted by a test rather than assumed.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATH = '.secrets.baseline';
/** ASCII code for carriage return, the CR in a CRLF terminator. */
const CARRIAGE_RETURN_CODE = 13;

/** True when `p` contains a Windows path separator. */
function hasBackslash(p) {
  return typeof p === 'string' && p.includes('\\');
}

/**
 * Normalize one path string. Backslashes become forward slashes and repeated
 * separators collapse, so `.\src\\a.ts` and `src/a.ts` compare equal. A leading
 * `./` is dropped for the same reason detect-secrets itself does not emit one.
 */
function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.\//, '');
}

/**
 * A stable identity for one baseline entry, safe on a non-object entry.
 *
 * `null`/`undefined`/primitives can appear in a hand-edited or partially
 * written baseline. They cannot be deduplicated meaningfully, so each gets a
 * unique identity and survives the merge — losing an entry is always worse than
 * keeping a malformed one, which the human review of the diff will catch.
 */
function entryId(entry) {
  if (!entry || typeof entry !== 'object') return `\u0001${String(entry)}`;
  return `${entry.type}\u0000${entry.hashed_secret}\u0000${entry.line_number}`;
}

/**
 * Assert that the value recorded under a file key really is an array.
 *
 * A non-array value is malformed. Coercing it to `[]` silently DELETES every
 * entry recorded for that file — the precise outcome ("losing an entry is
 * always worse than keeping a malformed one") the merge below is written to
 * avoid. Refusing is the honest response: the caller reports exit 2 and the
 * gate compares against the untouched original rather than against a baseline
 * that lost findings.
 */
function requireEntryArray(rawKey, entries) {
  if (Array.isArray(entries)) return entries;
  throw new TypeError(
    `baseline entry for ${JSON.stringify(rawKey)} is ${entries === null ? 'null' : typeof entries}, expected an array`
  );
}

/**
 * Normalize every `filename` field inside one file's entry list, in place.
 * Returns the number of fields rewritten.
 */
function normalizeEntryFilenames(list) {
  let changed = 0;
  for (const entry of list) {
    if (entry && typeof entry === 'object' && hasBackslash(entry.filename)) {
      entry.filename = normalizePath(entry.filename);
      changed++;
    }
  }
  return changed;
}

/**
 * Union `list` into `rebuilt[key]` rather than overwriting it.
 *
 * Two keys can collide after normalization (a file recorded once with each
 * separator). Dropping entries would silently un-allowlist a finding, which is
 * the exact failure this whole issue is about, so the lists are merged and
 * deduplicated on the fields that identify an entry.
 *
 * The identity is built through `entryId`, which tolerates a non-object entry.
 * The old code dereferenced `entry.type` directly, so a baseline holding a
 * `null` in a colliding array threw a TypeError — and the gate's `|| true`
 * swallowed it, leaving the file un-normalized while the comparison ran on
 * mixed separators. Measured before the guard:
 * `normalizeBaseline({results:{'a\\b.ts':[null],'a/b.ts':[...]}})` threw.
 */
function mergeEntryList(rebuilt, key, list) {
  const seen = new Set(rebuilt[key].map(entryId));
  for (const entry of list) {
    const id = entryId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    rebuilt[key].push(entry);
  }
}

/**
 * Rewrite a parsed baseline in place, returning the number of fields changed.
 * Exported for the idempotency test.
 */
/** Whether this looks like a detect-secrets baseline. */
function hasResultsMap(parsed) {
  return Boolean(parsed) && typeof parsed === 'object'
    && Boolean(parsed.results) && typeof parsed.results === 'object';
}

/**
 * Rebuild one `results` entry under its normalised key.
 *
 * @returns how many things changed for this entry
 */
function rebuildEntry(rebuilt, rawKey, entries) {
  const key = normalizePath(rawKey);
  const list = requireEntryArray(rawKey, entries);
  const changed = (key === rawKey ? 0 : 1) + normalizeEntryFilenames(list);
  // Two keys can normalise to the SAME one (`a\b` and `a/b`), so a collision merges
  // rather than overwriting -- overwriting would silently drop findings.
  if (Object.prototype.hasOwnProperty.call(rebuilt, key)) mergeEntryList(rebuilt, key, list);
  else rebuilt[key] = list;
  return changed;
}

function normalizeBaseline(parsed) {
  if (!hasResultsMap(parsed)) return 0;
  let changed = 0;
  const rebuilt = {};
  for (const [rawKey, entries] of Object.entries(parsed.results)) {
    changed += rebuildEntry(rebuilt, rawKey, entries);
  }
  parsed.results = rebuilt;
  return changed;
}

/**
 * Serialize with detect-secrets' own formatting: 2-space indent, trailing
 * newline, and — critically — THE SAME LINE ENDING the file already had.
 *
 * Emitting LF into a CRLF baseline rewrites every line. That is the exact
 * failure #735 is about (a pure-formatting diff that hides real findings), just
 * with a different trigger, and it was caught by measuring rather than trusting:
 * a 63307-byte CRLF baseline came back 61411 bytes, all 1896 lines changed, while
 * the parsed content compared equal. Preserving the original ending is what makes
 * a second run a true no-op on Windows as well as on Linux.
 */
function serialize(parsed, eol = '\n') {
  return JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + eol;
}

/** The line ending a file already uses; LF for a file without any. */
/**
 * Count CRLF and bare-LF line terminators.
 *
 * A terminator is an LF optionally PRECEDED by a CR, so the CR itself is never counted.
 * Counting raw characters instead is the defect this guards: `includes('\r\n')` also
 * matches a CRLF embedded inside a JSON string VALUE, and then rewrote the whole file
 * with CRLF while the parsed JSON still compared EQUAL -- a silent mass rewrite.
 */
function countTerminators(text, CR, LF) {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = text.indexOf(LF); i !== -1; i = text.indexOf(LF, i + 1)) {
    if (i > 0 && text[i - 1] === CR) crlf++;
    else lfOnly++;
  }
  return { crlf, lfOnly };
}

function detectEol(text) {
  // Count line TERMINATORS, not raw occurrences. `text.includes('\r\n')` also
  // matched a CRLF embedded inside a JSON string value, and then rewrote the
  // WHOLE file with CRLF while the parsed JSON still compared EQUAL — the same
  // silent mass-rewrite shape as emitting LF into a CRLF baseline.
  //
  // A line terminator is a `\n` optionally preceded by `\r`; the `\r` itself is
  // not a terminator and must not be counted, which is exactly the "preceded by
  // CR" test below. (An earlier attempt required a CRLF to sit at the start of
  // the text or after another newline — that counted ZERO terminators in a pure
  // CRLF file, because a CRLF is preceded by the line's last character.)
  const CR = String.fromCharCode(CARRIAGE_RETURN_CODE);
  const LF = String.fromCharCode(10);
  const { crlf, lfOnly } = countTerminators(text, CR, LF);
  if (crlf === 0) return LF;
  // Whichever terminator dominates; a tie goes to CRLF so a pure-CRLF file is
  // never silently converted.
  return crlf >= lfOnly ? CR + LF : LF;
}

/** Exit code for "there is no usable evidence", never 0 and never 1. */
const NO_EVIDENCE = 2;

/**
 * Read and parse the baseline.
 *
 * Invalid JSON is exit 2 ("no evidence"), never 1: under `--check`, 1 means "needs
 * normalizing", and reporting a BROKEN file that way sends the caller looking for a
 * rewrite instead of a fix.
 */
function loadBaseline(target) {
  const original = fs.readFileSync(target, 'utf8');
  try {
    return { original, parsed: JSON.parse(original) };
  } catch (err) {
    console.error(`FAIL — baseline is not valid JSON: ${err.message}`);
    process.exit(NO_EVIDENCE);
  }
}

/**
 * Normalize in place, reporting the change count.
 *
 * The guard exists because the TypeError from `normalizeBaseline` used to escape as an
 * uncaught exception: exit 1 plus a raw stack trace, which under `--check` reads as
 * "needs normalizing" -- the same wrong verdict as invalid JSON.
 */
function countChanges(parsed) {
  // A baseline with no usable `results` map is NOT "already normalized" -- it is a file
  // that cannot answer the question. `normalizeBaseline` returns 0 for it, which `main`
  // would print as "OK, 0 fields changed" and `--check` would exit 0 on, so a truncated
  // or hand-broken baseline passed the check that exists to protect it (review FC-02).
  //
  // Checked here rather than inside `normalizeBaseline`: that function is exported and
  // its 0 return is a legitimate answer for a caller that only counts, while exit codes
  // are this script's business.
  if (!hasResultsMap(parsed)) {
    console.error('FAIL — baseline has no usable results map; cannot tell whether paths are normalized');
    process.exit(NO_EVIDENCE);
  }
  try {
    return normalizeBaseline(parsed);
  } catch (err) {
    console.error(`FAIL — baseline is malformed: ${err.message}`);
    process.exit(NO_EVIDENCE);
  }
}

/** The CLI arguments: check-only mode and the baseline path. */
function parseArgs(argv) {
  return {
    checkOnly: argv.includes('--check'),
    target: argv.find((a) => !a.startsWith('--')) || DEFAULT_PATH,
  };
}

function main(argv) {
  const { checkOnly, target } = parseArgs(argv);

  if (!fs.existsSync(target)) {
    console.error(`FAIL — baseline not found: ${path.resolve(target)}`);
    // Exit 2 ("no evidence"), never 0: a missing baseline must not read as
    // "already normalized" (same discipline as ccn-report's missing root, #737).
    process.exit(2);
  }

  const { original, parsed } = loadBaseline(target);
  const changed = countChanges(parsed);
  const next = serialize(parsed, detectEol(original));

  if (next === original) {
    console.log(`OK — ${target} is already normalized (0 fields changed).`);
    return;
  }

  if (checkOnly) {
    console.error(`FAIL — ${target} has ${changed} non-normalized path field(s).`);
    console.error('Run: node scripts/normalize-secrets-baseline.cjs ' + target);
    process.exit(1);
  }

  // A write that fails must say so: reporting NORMALIZED for a file that was not
  // written would send the caller on to commit an unchanged baseline.
  try {
    fs.writeFileSync(target, next);
  } catch (err) {
    console.error(`FAIL — cannot write ${target}: ${err.message}`);
    process.exit(NO_EVIDENCE);
  }
  console.log(`NORMALIZED — ${target}: ${changed} path field(s) rewritten to forward slashes.`);
  console.log('Review before committing: this must contain no new secrets.');
}

module.exports = { normalizeBaseline, normalizePath, serialize, detectEol };

if (require.main === module) {
  main(process.argv.slice(2));
}
