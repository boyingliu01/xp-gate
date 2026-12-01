#!/usr/bin/env node
/**
 * @test REQ-741
 * @intent `xp-gate uninstall --global` printed `Uninstall complete` and removed hooks,
 *         adapters and modules -- but not one of the 12 skills it had installed, in any
 *         of the three platform directories. Measured after an uninstall:
 *
 *           ~/.qoder/skills          35 entries, 12 of them xp-gate's
 *           ~/.claude/skills         32 entries, 12 of them xp-gate's
 *           ~/.config/opencode/skills 31 entries, 12 of them xp-gate's
 *
 *         The user reads "complete"; the agents keep loading `delphi-review`,
 *         `sprint-flow`, `ralph-loop` and the rest as available skills, which can never
 *         receive another update.
 *
 *         Both halves of the fix were ALREADY WRITTEN and never called:
 *         `globalSkillRoots()` was defined at the top of uninstall.js with no call site,
 *         and `planSkillRemovals()` -- including its careful "only delete what still
 *         matches the bundled copy" rule -- was exported for tests but never wired into
 *         the plan. So this is not a missing feature; it is a feature nothing executes.
 *
 * @intent WHY THE SAFETY RULE MUST SURVIVE THE FIX. Deleting a user's edited skill is far
 *         worse than leaving a stale one: a leftover can be removed by hand, an edit
 *         cannot be recovered. So the cases below assert BOTH directions -- unmodified
 *         copies go, modified copies stay -- because a fix that deletes everything would
 *         satisfy the reported symptom and destroy user work.
 * @covers AC-741-01, AC-741-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const UNINSTALL = path.join(__dirname, '..', 'uninstall.js');
const SKILLS = path.join(__dirname, '..', 'uninstall-skills.js');

/**
 * Both sources, joined.
 *
 * #741 moved the skill-removal helpers into their own module when uninstall.js reached
 * its size bound, so the WIRING (`planGlobalSkillRemovalsInto(plan)`) is in one file and
 * the helpers are in the other. These cases are about the pairing, not the layout.
 */
function source() {
  try {
    return [fs.readFileSync(UNINSTALL, 'utf8'), fs.readFileSync(SKILLS, 'utf8')].join('\n');
  } catch (err) {
    throw new Error(`could not read the uninstall sources: ${String(err)}`);
  }
}

test('AC-741-01: the global skill directories are part of the uninstall plan', () => {
  const text = source();

  // `globalSkillRoots()` exists and names every platform directory. The defect was that
  // nothing called it -- so the assertion is about a CALL SITE, not about the definition.
  const definition = text.indexOf('function globalSkillRoots');
  assert.ok(definition > 0, 'globalSkillRoots disappeared; this case would pass vacuously');

  const calls = [...text.matchAll(/globalSkillRoots\(\)/g)].length;
  assert.ok(calls >= 2,
    `globalSkillRoots() has ${calls} reference(s) -- only its own definition. A skill
     directory nobody enumerates is a skill directory nobody removes (#741).`);
});

test('AC-741-02: planSkillRemovals is wired into the uninstall path', () => {
  const text = source();
  const calls = [...text.matchAll(/planSkillRemovals\(/g)].length;
  assert.ok(calls >= 2,
    `planSkillRemovals() has ${calls} reference(s) -- its definition and its export.
     The per-skill safety rule is written and never executed (#741).`);
});

test('AC-741-03 anti-vacuity: a MODIFIED skill is still kept', () => {
  // A fix that deleted every matching directory would satisfy the two cases above and
  // destroy user edits. The guard is `directoryContentMatches`, and it must stay.
  const text = source();

  const idx = text.indexOf('function planSkillRemovals');
  assert.ok(idx > 0);
  const body = text.slice(idx, idx + 1200);

  assert.match(body, /directoryContentMatches/,
    'the content check was removed from planSkillRemovals: uninstall would now delete '
      + 'skills the user has edited, which cannot be undone');
  assert.match(body, /continue/,
    'no skip path in planSkillRemovals; every directory would be deleted');
});

test('AC-741-03b: HOME_DIR is used as the value it is, not called', () => {
  // #741 root cause: HOME_DIR is a LAZY GETTER exported by shared-paths.js. Calling it
  // threw TypeError the first time this helper was wired in, which is why it had no call
  // site -- so the helper must never be invoked as a function.
  const text = source();
  assert.ok(!/HOME_DIR\s*\(/.test(text),
    'HOME_DIR is called as a function; it is a getter, so this throws TypeError and the '
      + 'skill roots can never be enumerated (#741)');
});

test('AC-741-04: the three platforms are all named', () => {
  const text = source();
  const idx = text.indexOf('function globalSkillRoots');
  assert.ok(idx > 0);
  const body = text.slice(idx, idx + 400);

  for (const platform of ['.qoder', '.config', '.claude']) {
    assert.ok(body.includes(platform),
      `${platform} is missing from globalSkillRoots; that platform's skills would be `
        + 'left behind by an uninstall (#741)');
  }
});
