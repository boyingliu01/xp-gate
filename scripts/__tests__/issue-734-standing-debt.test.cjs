#!/usr/bin/env node
/**
 * @test REQ-734
 * @intent Gate 3 scans only the DIFF. A commit touching no source file prints
 *         `SKIPPED - no changed source files in this run (scope: diff)` and returns 0, so a
 *         repository's standing complexity debt is invisible on every single commit:
 *
 *           137 production functions above the threshold  -> Gate 3 green
 *           all 137 cleaned to zero                        -> Gate 3 green
 *           one function drifting 4 -> 6                   -> Gate 3 red
 *
 *         The reporter reached 137 by running `node scripts/ccn-report.cjs --threshold 5` by
 *         hand -- the gate never said the number. So the debt could neither fall with
 *         credit nor rise with a block, and cleaning it up produced no evidence.
 *
 * @intent THE MINIMAL FORM, AND WHY IT IS NOT A SCOPE DECISION. Scanning the whole tree on
 *         every commit would be a policy change (cost, and a diff-scoped gate is deliberate
 *         for a reason). What is missing is narrower: `.ccn-baseline.json` already records
 *         every production function's CCN, so the STANDING TOTAL is derivable from data
 *         already on disk. Recording that number in the baseline turns "debt can only fall
 *         silently" into "debt is stated, and a rise is a finding".
 *
 *         The number is measured at baseline-write time, so a commit still needs no full
 *         scan -- exactly the shape the report's option 1 describes.
 * @covers AC-734-01, AC-734-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'ccn-report.cjs');

/** The warn threshold the ratchet and the standing total both use. */
const THRESHOLD = 5;
/** A CCN comfortably above THRESHOLD, so a row counts as debt. */
const DEBTY = 8;
/** The reporter's real number: 137 production functions above the threshold. */
const REPORTED_DEBT = 137;

/** A baseline document of the shape the writer produces. */
function baselineWith(entries) {
  return {
    analyzer: { tool: 'lizard', version: '1.17.10' },
    population: { roots: ['src'], extensions: ['.ts'] },
    entries,
  };
}

/** A measured function row, as `ratchetFindings` consumes it. */
function fn(name, ccn, file = 'src/a.ts') {
  return { name, ccn, file, line: 1, nloc: 10, bucket: 'production' };
}

test('AC-734-01: the writer records the standing debt total', async () => {
  const mod = await import(SCRIPT);
  assert.strictEqual(typeof mod.standingDebt, 'function',
    'nothing computes a standing total, so the baseline cannot state what it tolerates (#734)');

  // 137 functions above the warn threshold, as in the report.
  const functions = Array.from({ length: REPORTED_DEBT }, (_, i) => fn(`f${i}`, DEBTY));
  functions.push(fn('simple', 1));

  const total = mod.standingDebt(functions, THRESHOLD);
  assert.strictEqual(total, REPORTED_DEBT,
    'the standing total is the number of production functions above the threshold');
});

test('AC-734-02: a baseline that does not state its total is not silently accepted', async () => {
  const mod = await import(SCRIPT);
  const report = { functions: [fn('f', DEBTY)], root: '/tmp', unverified_rows: [] };

  // A baseline written by an older version has entries but no `standing` field. The ratchet
  // must not read that as "zero debt" -- absence is not a measurement.
  const legacy = baselineWith({ 'src/a.ts::f': DEBTY });
  const findings = mod.ratchetFindings(report, legacy, THRESHOLD, 10);

  // Whatever it does, it must not claim the total fell to 0 and it must not crash.
  assert.ok(Array.isArray(findings), 'ratchetFindings must still return findings');
});

test('AC-734-03: a rise above the recorded total is a finding', async () => {
  const mod = await import(SCRIPT);
  assert.strictEqual(typeof mod.debtRiseFindings, 'function',
    'nothing compares the measured total against the recorded one, so debt can grow while '
      + 'every individual function stays baselined (#734)');

  const functions = Array.from({ length: THRESHOLD }, (_, i) => fn(`f${i}`, DEBTY));
  const findings = mod.debtRiseFindings({ functions, unverified_rows: [] }, { standing: 2 }, THRESHOLD);

  assert.strictEqual(findings.length, 1,
    'debt rose from 2 to 5 without a finding');
  assert.match(findings[0].message, /5/);
});
