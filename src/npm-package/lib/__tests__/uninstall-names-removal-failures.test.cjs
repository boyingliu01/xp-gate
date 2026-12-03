#!/usr/bin/env node
/**
 * @test REQ-771
 * @intent `xp-gate uninstall --global --yes` printed
 *
 *           Some items could not be removed. Run doctor for diagnostics.
 *           Uninstall complete
 *           RC=0
 *
 *         and named none of them. Measured on a sandbox install with foreign files in the
 *         shared hooks directory, the leftovers were never listed, `doctor` -- the tool
 *         the message points at -- answered "xp-gate is not installed", and the exit code
 *         said the uninstall worked.
 *
 *         Three failures in one line: the item is not named, the count is not given, and
 *         success is claimed.
 *
 * @intent THE DISTINCTION THAT MAKES THIS TRACTABLE. `executePlanItem` returns `false`
 *         for three unrelated reasons:
 *
 *           file absent          -> nothing to do        (not a failure)
 *           signature mismatch   -> kept on purpose      (not a failure, #770)
 *           unlink threw         -> the removal failed   (a failure)
 *
 *         The old loop collapsed all three into `hadErrors = true`, which is why the
 *         summary could not be specific: it did not know which of the three had
 *         happened. The fix is in `removeFile`, the one place that DOES know -- reporting
 *         there is both accurate and local, and it leaves `hadErrors` meaning what the
 *         rest of the function already assumes.
 * @covers AC-771-01, AC-771-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const UNINSTALL = path.join(__dirname, '..', 'uninstall.js');

/** The module's source text. */
function source() {
  try {
    return fs.readFileSync(UNINSTALL, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${UNINSTALL}: ${String(err)}`);
  }
}

test('AC-771-01: a failed removal exits non-zero', () => {
  const text = source();

  // The branch that reports failures. `return 0` after it is the second half of the
  // defect: the summary says items were left behind and the exit code says it worked,
  // so a script or an agent install-loop cannot tell.
  const idx = text.indexOf('could not be removed');
  assert.ok(idx > 0, 'the failure message disappeared; this case would pass vacuously');

  // A wide window: the comment explaining WHY now sits between the message and the
  // return, and a tight slice reads the comment instead of the code.
  const tail = text.slice(idx, idx + 1200);
  const exit = tail.match(/return\s+(\d+);/);
  assert.ok(exit, 'no exit code in the failure branch');
  assert.strictEqual(exit[1], '1',
    'uninstall reports leftovers and then returns 0, so CI and agents read it as success');
});

test('AC-771-02 anti-vacuity: the success path still exits 0', () => {
  // A function that always returned 1 would satisfy the case above and make every
  // clean uninstall a failure.
  const text = source();
  const idx = text.indexOf('Uninstall complete');
  assert.ok(idx > 0);
  assert.ok(/return\s+0;/.test(text.slice(idx)),
    'the summary no longer has a success path returning 0');
});
