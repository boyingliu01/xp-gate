/**
 * Shared glob→regex matcher for critical-path classification.
 *
 * Gate M (src/mutation/gate-m.ts) and diff-coverage (githooks/lib/diff-coverage.sh)
 * must agree on what a path pattern like `src/payment/**` matches. Before #606
 * each had its own copy of the three-token glob translation; this module is the
 * single canonical implementation so the two gates cannot drift.
 *
 * Token rules (in priority order): ** -> .*, * -> [^/]*, ? -> [^/].
 * Other regex metacharacters are escaped. Pure CJS, zero dependencies — loaded
 * by tsx (Gate M) and by plain `node -e` (diff-coverage) alike.
 */
'use strict';

const GLOB_TOKEN_RULES = [
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
];
const GLOB_ESCAPES = '.[]{}()|^$+\\';

/** Convert one glob token starting at `i` to a regex fragment; advance `i`. */
function globTokenAt(pattern, i) {
  const c = pattern[i];
  const rule = GLOB_TOKEN_RULES.find(([token]) => pattern.startsWith(token, i));
  if (rule) return { regex: rule[1], next: i + rule[0].length };
  if (GLOB_ESCAPES.includes(c)) return { regex: '\\' + c, next: i + 1 };
  return { regex: c, next: i + 1 };
}

/** Compile one glob to an anchored RegExp. */
function globToRegex(pattern) {
  let regexStr = '';
  let i = 0;
  while (i < pattern.length) {
    const { regex, next } = globTokenAt(pattern, i);
    regexStr += regex;
    i = next;
  }
  return new RegExp(`^${regexStr}$`);
}

/** True when `file` matches any of the glob `patterns`. */
function isGlobMatch(file, patterns) {
  return patterns.some((pattern) => globToRegex(pattern).test(file));
}

module.exports = { globToRegex, isGlobMatch };
