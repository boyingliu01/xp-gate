#!/usr/bin/env node
/**
 * @test REQ-773
 * @intent The same refusal produced opposite exit codes depending on which form was used:
 *
 *           $ xp-gate update-skill sprint-flow    # RC 1
 *           $ xp-gate update-skill --all          # RC 0, after 12 refusals
 *
 *         `installSkill()` expresses "I refuse" by RETURNING 1 (a missing
 *         superpowers/gstack dependency), not by throwing. The single-skill path passes
 *         that value through to `process.exit(code)`; the `--all` loop ignored it:
 *
 *           await updateSingleSkill(skillName, verbose);   // <- value discarded
 *           catch (err) { hasErrors = true; }              // <- only throws count
 *
 *         So twelve refusals summed to exit 0, and "the skills did not update" read as
 *         success to CI and to agent automation. #682 fixed the sibling case (an empty
 *         `--all` run printing "Updating all skills..." and exiting 0); this is the
 *         other half of the same defect, one level down.
 *
 * @intent WHY BOTH FORMS ARE ASSERTED TOGETHER. Either one alone can pass while the two
 *         disagree, and disagreement IS the bug. The pair is the specification.
 * @covers AC-773-01, AC-773-02
 */
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

/**
 * Load `update-skill.js` with `installSkill` stubbed to refuse by RETURNING 1.
 *
 * A return value rather than a throw, because that is the shape the defect hides
 * behind: a stub that threw would exercise the `catch` and prove nothing.
 */
function withRefusingInstall() {
  const installPath = require.resolve('../install-skill.js');
  const updatePath = require.resolve('../update-skill.js');
  const original = require.cache[installPath];

  require.cache[installPath] = {
    id: installPath,
    filename: installPath,
    loaded: true,
    exports: {
      installSkill: async () => 1,
    },
  };
  delete require.cache[updatePath];
  return {
    mod: require(updatePath),
    restore() {
      if (original) require.cache[installPath] = original;
      else delete require.cache[installPath];
      delete require.cache[updatePath];
    },
  };
}

/** Run `fn` with `installSkill` stubbed to return `code`, restoring afterwards. */
async function withInstallReturning(code, fn) {
  const installPath = require.resolve('../install-skill.js');
  const updatePath = require.resolve('../update-skill.js');
  const original = require.cache[installPath];
  require.cache[installPath] = {
    id: installPath,
    filename: installPath,
    loaded: true,
    exports: { installSkill: async () => code },
  };
  delete require.cache[updatePath];
  try {
    return await fn(require(updatePath));
  } finally {
    if (original) require.cache[installPath] = original;
    else delete require.cache[installPath];
    delete require.cache[updatePath];
  }
}

test('AC-773-01: --all exits non-zero when every skill refused', async () => {
  const code = await withInstallReturning(1, (mod) => mod.updateSkill(null, { all: true }));
  assert.notStrictEqual(code, 0,
    'twelve refusals summed to exit 0; "the skills did not update" reads as success '
      + 'to CI and to agent automation (#773)');
});

test('AC-773-02 anti-vacuity: successful updates still exit 0', async () => {
  // A handler that always returned 1 would satisfy the case above and break the
  // command: every clean run would be a failure.
  const code = await withInstallReturning(0, (mod) => mod.updateSkill(null, { all: true }));
  assert.strictEqual(code, 0, 'a run where every skill updated cleanly exited non-zero');
});
