#!/usr/bin/env node
/**
 * @test REQ-777
 * @intent `xp-gate doctor`'s global timeout (#348) names the surfaces that did not report
 *         in time, so a partial run cannot read as clean (#495). The names were a
 *         hardcoded list:
 *
 *           const pending = ['Hooks', 'Adapters', 'Skills', 'Gate env', 'OpenCode TUI']
 *             .filter((name) => !reported.has(name));
 *
 *         None of those five is a real check name. `Hooks` is a LABEL passed to
 *         `checkSingleHook` (the check is `pre-commit`, `pre-push`, ...), `Adapters`
 *         is recorded as `Adapters directory`, and the rest do not appear at all. A
 *         name that is never in `reported` is therefore always "pending".
 *
 *         Measured by the reporter over four consecutive runs: one printed
 *
 *           ⚠ Diagnosis: Timed out after 10s — did not report in time:
 *             Hooks, Adapters, Skills, Gate env, OpenCode TUI
 *
 *         in the SAME output where `✓ Adapters directory: 24 file(s)` and twelve
 *         `✓ Skill: ...` lines had already succeeded. The notice contradicted the
 *         report it was attached to.
 *
 * @intent WHY THIS IS WORSE THAN A COSMETIC BUG. The whole point of naming what is
 *         missing is that the reader trusts the list and ignores the rest. A list that
 *         is always all five tells the reader nothing, and it also destroys the signal
 *         for the checks that genuinely did not finish -- which is the case the timeout
 *         report exists for.
 *
 *         So the fix must DERIVE the pending set from what the run actually did, and
 *         this test checks the derivation rather than the wording: a check that
 *         completed must not be named, and a check that did not complete must be.
 * @covers AC-777-01, AC-777-02
 */
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const doctor = require('../doctor.js');

/** The Diagnosis notice's detail line out of a merged result. */
function diagnosisDetail(result) {
  const found = result.checks.filter((c) => c.name === 'Diagnosis');
  assert.strictEqual(found.length, 1, `expected one Diagnosis notice, got ${found.length}`);
  return String(found[0].detail);
}

test('AC-777-01: a completed check is never named as pending', () => {
  // The exact contradiction reported: `Adapters directory` completed, `Adapters` was
  // still named. Deriving the pending set means a completed name cannot appear.
  const completedNames = ['Adapters directory', 'Gate scripts', 'Skill: delphi-review'];
  const partial = {
    checks: completedNames.map((name) => ({ name, status: 'PASS', detail: 'ok' })),
    issues: 0,
  };

  const result = doctor.mergeTimedOutDiagnosis(partial, [
    'Hooks',
    'Adapters',
    'Skills',
    'Gate env',
    'OpenCode TUI',
  ]);
  const detail = diagnosisDetail(result);

  for (const wrong of ['Adapters', 'Skills']) {
    assert.ok(!new RegExp(`\\b${wrong}\\b`).test(detail),
      `"${wrong}" is a label, not a check name, and was named as pending: ${detail}`);
  }
});

test('AC-777-02 anti-vacuity: a genuinely missing surface is still named', () => {
  // A fix that simply stopped naming anything would satisfy the case above and destroy
  // the feature -- the reader would no longer know which conclusions are missing.
  const result = doctor.mergeTimedOutDiagnosis(
    { checks: [{ name: 'Adapters directory', status: 'PASS', detail: '24 file(s)' }], issues: 0 },
    ['pre-push hook'],
  );
  const detail = diagnosisDetail(result);

  assert.match(detail, /pre-push hook/,
    `a surface that really did not report was not named: ${detail}`);
  assert.ok(!detail.includes('Adapters directory'),
    'a check that completed was listed as pending');
});

test('AC-777-03: the pending list is derived from the run, not from a constant', () => {
  // The failure mode is a fixed list drifting from the real check names. Two different
  // `partial` shapes must therefore produce two different lists.
  const withA = doctor.mergeTimedOutDiagnosis(
    { checks: [{ name: 'check-alpha', status: 'PASS', detail: '' }], issues: 0 },
    ['check-beta'],
  );
  const withB = doctor.mergeTimedOutDiagnosis(
    { checks: [{ name: 'check-beta', status: 'PASS', detail: '' }], issues: 0 },
    ['check-alpha'],
  );

  assert.notStrictEqual(diagnosisDetail(withA), diagnosisDetail(withB),
    'the same pending list came out of two different runs; it is not derived');
});
