// @no-test-required: spec/AC parsing helpers and scoring constants are exercised through test-alignment.test.ts.
/** Spec/AC parsing helpers split from test-alignment.ts to keep it under the file-size ceiling. */
import type { Requirement, DesignDecision, ApiContract, TestAlignmentReportFile } from './test-alignment.js';
import * as fs from 'fs';
import * as path from 'path';

/** Scoring weights for the five alignment dimensions. */
const WEIGHT_REQUIREMENT_COVERAGE = 30;
const WEIGHT_AC_COVERAGE = 25;
const WEIGHT_TEST_INTENT = 20;
const WEIGHT_EDGE_CASE_COVERAGE = 15;
const WEIGHT_DATA_VALIDITY = 10;
/** Average-assertion thresholds and their data-validity factors. */
const STRONG_ASSERTION_AVERAGE = 5;
const MEDIUM_ASSERTION_AVERAGE = 3;
const MEDIUM_ASSERTION_FACTOR = 0.75;
const LOW_ASSERTION_FACTOR = 0.5;
/** Score deductions for critical and major alignment issues. */
const CRITICAL_ISSUE_PENALTY = 5;
const MAJOR_ISSUE_PENALTY = 2;
/** Minimum score that can yield PASS. */
const PASS_SCORE_THRESHOLD = 80;
/** How far before a Go test declaration an @intent comment may sit. */
const GO_INTENT_LOOKBACK_CHARS = 500;



/** Parse REQ blocks into requirements with their AC ids. */
function parseRequirements(blocks: string[], blockPrefix: string): Requirement[] {
  const requirements: Requirement[] = [];
  for (let i = 1; i < blocks.length; i++) {
    const fullBlock = blockPrefix + blocks[i]!;
    const reqMatch = fullBlock.match(/- id: (REQ-[\w-]+)/);
    if (!reqMatch) continue;
    const reqId = reqMatch[1]!;
    const acRegex = /- id: (AC-[\w-]+)/g;
    const acIds: string[] = [];
    let acMatch: RegExpExecArray | null;
    while ((acMatch = acRegex.exec(fullBlock)) !== null) acIds.push(acMatch[1]!);
    requirements.push({ id: reqId, acceptanceCriteria: acIds });
  }
  return requirements;
}

/** Parse the design_decisions section. */
function parseDesignDecisions(content: string): DesignDecision[] {
  const designDecisions: DesignDecision[] = [];
  const ddRegex = /- id: ([\w-]+)/g;
  const ddSection = content.match(/design_decisions:\n([\s\S]*?)(?=\n[^\s#-])/);
  if (ddSection) {
    let ddMatch: RegExpExecArray | null;
    while ((ddMatch = ddRegex.exec(ddSection[1]!)) !== null) designDecisions.push({ id: ddMatch[1]! });
  }
  return designDecisions;
}

/** Parse the api_contracts section. */
function parseApiContracts(content: string): ApiContract[] {
  const apiContracts: ApiContract[] = [];
  const apiRegex = /- endpoint: (.+)/g;
  const apiSection = content.match(/api_contracts:\n([\s\S]*?)(?=\n[^\s#-])/);
  if (apiSection) {
    let apiMatch: RegExpExecArray | null;
    while ((apiMatch = apiRegex.exec(apiSection[1]!)) !== null) apiContracts.push({ endpoint: apiMatch[1]!.trim() });
  }
  return apiContracts;
}

const AC_ID = /^AC-[A-Z0-9]+-(?:[A-Z0-9]+-)?\d+[a-z]?$/;

/**
 * Ceiling for `AC-X-## through AC-X-N` expansion.
 *
 * Why 200: this repo's largest AC block is 19 criteria (REQ-670), and the spec
 * has never exceeded two digits per requirement. 200 is ~10x the observed
 * maximum, so no genuine annotation can reach it, while a mistyped bound
 * (`AC-X-1 through a 9-digit bound`) is rejected in constant time instead of
 * allocating until the worker dies. Deliberately NOT configurable: the value
 * only needs to separate "a real range" from "a typo", and a per-project knob
 * would be one more thing to get wrong. Widen it only with evidence of a real
 * requirement block approaching it.
 */
const MAX_AC_RANGE_SPAN = 200;

/**
 * Normalise a raw `@covers` token list into concrete AC ids.
 *
 * Two things happen here:
 *   - Non-AC tokens are dropped. Some headers list a function or module name
 *     (`@covers mock-policy-config-loader`) instead of criteria ids.
 *   - Range notation is expanded. Eight files in this repo write
 *     `AC-TDD-###-01 through AC-TDD-###-14`; reading only the two endpoints
 *     reported the twelve criteria in between as uncovered even though the file
 *     was explicitly annotated for all of them.
 */
function expandAcCovers(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const rangeMatch = tokens[i + 1] === 'through' && AC_ID.test(token) && AC_ID.test(tokens[i + 2] || '');
    if (!rangeMatch) {
      if (AC_ID.test(token)) out.push(token);
      continue;
    }
    const from = token;
    const to = tokens[i + 2]!;
    const prefix = from.slice(0, from.lastIndexOf('-') + 1);
    const startNum = Number(from.slice(prefix.length).replace(/[a-z]$/, ''));
    const endNum = Number(to.slice(prefix.length).replace(/[a-z]$/, ''));
    if (!to.startsWith(prefix) || Number.isNaN(startNum) || Number.isNaN(endNum) || endNum < startNum) {
      out.push(from, to);
      i += 2;
      continue;
    }
    // A range is a convenience, not a data-transport format: real annotations
    // span a handful of criteria. Without a ceiling, one mistyped digit
    // (`AC-X-1 through a 9-digit bound`) allocates until the worker dies with
    // ERR_WORKER_OUT_OF_MEMORY -- measured, not hypothetical. Past the ceiling
    // keep only the two literal endpoints: they are genuine references, and
    // silently dropping them would lose the only real signal in the line.
    const span = endNum - startNum + 1;
    if (span > MAX_AC_RANGE_SPAN) {
      // Report the refusal. Returning quietly would present "two ACs" as the
      // whole annotation, and a reader comparing that against the report has no
      // way to tell a deliberate ceiling from an annotation that lists two ids.
      console.warn(
        `[test-alignment] refused to expand a ${span}-criterion range ` +
        `(${from} through ${to}); keeping only the endpoints. ` +
        `If this is a real range it is too wide to be an AC annotation -- check for a typo.`,
      );
      out.push(from, to);
      i += 2;
      continue;
    }
    for (let n = startNum; n <= endNum; n++) {
      out.push(prefix + String(n).padStart(from.slice(prefix.length).length, '0'));
    }
    i += 2;
  }
  return out;
}

function extractAllTags(text: string, tag: string): string[] {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A tag's value runs until the NEXT tag or the end of the block -- not merely
  // to the first newline. JSDoc in this repo wraps long `@covers` lists across
  // lines, and stopping at the first newline read only line one, so every AC on
  // a continuation line was reported uncovered.
  const regex = new RegExp('@' + escapedTag + '\\s+([\\s\\S]*?)(?=\\n\\s*\\*\\s*@|\\n\\s*\\*\\/|$)', 'g');
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    // Split on commas AND whitespace: this repo uses both `@covers A, B` and
    // `@covers A B`, and commas alone dropped every id in the spaced form.
    const items1 = match[1]!
      .replace(/\n\s*\*?/g, ' ')
      .split(/[,\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    results.push(...items1);
  }
  return results;
}

/**
 * Count assertions in a shell/BATS file.
 *
 * Shell has no `expect()`, so the JS patterns all report zero -- and a parsed
 * test with zero assertions drags the data-validity dimension down as if the
 * suite were empty. These are the constructs that actually fail a BATS test.
 */
function countBashAssertions(content: string): number {
  const patterns = [
    // `[ ... ]` as a statement OR as a guard (`[ x ] || { ... }`, `[ x ] && ...`).
    // Requiring the bracket to be the last thing on the line counted zero for
    // every `[ ... ] || { echo ...; return 1; }` guard, which is how most BATS
    // assertions in this repo are written — those files then looked assertion-
    // free and were reported as low-quality tests.
    /^[ \t]*\[[^\]\n]*\](?:[ \t]*(?:\|\||&&).*)?$/gm,
    /^[ \t]*\[\[[^\]\n]*\]\](?:[ \t]*(?:\|\||&&).*)?$/gm,
    /assert_(?:success|failure|output|line|equal|not_equal|regex|file_exists)/g,
    /grep\s+-[qa-z]*q/g,
  ];
  let count = 0;
  for (const pattern of patterns) {
    const matches = content.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

function countAssertions(content: string): number {
  // Count common assertion patterns.
  //
  // #702: the JUnit 5 family was absent, so a parsed Java test would have been
  // recorded as zero-assertion — the same "detector that never fires" shape as
  // the missing branch itself. A test with assertions that reports 0 is worse
  // than no test at all: it drags the coverage dimension down without any hint
  // that the number is unmeasured.
  const patterns = [
    /expect\(/g,
    /assert\./g,
    /assert\(/g,
    /\.should\./g,
    /expect\./g,
    /toEqual\(/g,
    /toBe\(/g,
    // JUnit 5 / Jupiter assertions (Java, Kotlin). Matched by the assert-prefix
    // family rather than an enumeration of every overload, so assertAll,
    // assertThat, assertThrows, assertDoesNotThrow etc. are all counted.
    /\bassert[A-Z]\w*\s*\(/g,
    // AssertJ fluent style, common in the same test suites.
    /\bassertThat\s*\(/g,
    // Node's own `assert` module and assert-like guards. `throw new Error` is how
    // the script-style suites under plugins/*/skills signal a failed expectation;
    // counting only framework assertions made those suites look assertion-free.
    /\bassert\.(?:ok|equal|strictEqual|deepEqual|notEqual|throws|fail)\s*\(/g,
    /throw\s+new\s+(?:Error|AssertionError)\s*\(/g,
  ];
  let count = 0;
  for (const pattern of patterns) {
    const matches = content.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

/**
 * Given a content string and the index where the test callback arrow/function
 * begins (the position of `() =>` or `function() {`), scan forward with brace
 * matching to return the full callback body (including the outer braces).
 * Skips single/double quoted strings, backtick template literals, and line/block
 * comments so braces inside them do not throw off matching.
 */

/** Scoring constants bundled so the module stays within the export limit. */
const ALIGNMENT_SCORING = {
  WEIGHT_REQUIREMENT_COVERAGE, WEIGHT_AC_COVERAGE, WEIGHT_TEST_INTENT,
  WEIGHT_EDGE_CASE_COVERAGE, WEIGHT_DATA_VALIDITY,
  STRONG_ASSERTION_AVERAGE, MEDIUM_ASSERTION_AVERAGE, MEDIUM_ASSERTION_FACTOR, LOW_ASSERTION_FACTOR,
  CRITICAL_ISSUE_PENALTY, MAJOR_ISSUE_PENALTY, PASS_SCORE_THRESHOLD, GO_INTENT_LOOKBACK_CHARS,
};

export { parseRequirements, parseDesignDecisions, parseApiContracts, expandAcCovers, extractAllTags, countBashAssertions, countAssertions, ALIGNMENT_SCORING };

export function writeReport(report: TestAlignmentReportFile, outputPath: string): boolean {
  try {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    report.errors.push(`Failed to write report to ${outputPath}: ${reason}`);
    process.stderr.write(`⚠️  Failed to write alignment report to ${outputPath}: ${reason}
`);
    return false;
  }
}

// ============================================================================
// Orchestrator: runFullAlignment()
// ============================================================================

/**
 * Whether a file name looks like a test file (#702).
 *
 * There were TWO silent gates, and fixing only the parser would have left the
 * outer one closed: this walker previously matched only
 * `\.(test|spec)\.(ts|tsx|js|jsx|py|go)$`. A JUnit file is conventionally
 * `ProbeTest.java` — no `.test.` infix at all — so it was excluded before
 * parseTestFiles ever saw it, and no amount of parser work could help.
 *
 * Two accepted shapes:
 *  - the JS/Python convention:  `<name>.test.<ext>` / `<name>.spec.<ext>`
 *  - the Java/C#/Kotlin convention: `*Test.<ext>` / `*Tests.<ext>` / `*Spec.<ext>`
 *
 * Both are matched against the same extension lists as the parser, so a file
 * can never be collected but unparseable, or parseable but never collected.
 */
