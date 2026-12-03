#!/usr/bin/env node
/**
 * @test REQ-720C
 * @intent `specification.yaml` defined four requirement ids TWICE: `REQ-711`, `REQ-844`,
 *         `REQ-837` and `REQ-734`. Two of those pairs were byte-identical copies; the other
 *         two were DIFFERENT requirements sharing one number --
 *
 *           REQ-711 (a): pre-commit report fields must be single-line ...
 *           REQ-711 (b): with channels=["external"], delphi-setup must not write agents ...
 *
 *         A duplicate id makes `byid[id]` silently pick one of the two, so every consumer
 *         that looks a requirement up by id gets an arbitrary answer: the AC guard, the
 *         traceability checks, and anything a human greps.
 *
 * @intent WHY THIS IS SEPARATE FROM #720. #720 is about 53 acceptance criteria copied into
 *         REQ-670. Removing them was tried and reverted: 33 of those ids are referenced by
 *         real `@covers` tags, and under the current spec those copies were the only DEFINED
 *         home they had -- deleting them broke 33 references at once. Fixing that properly
 *         means deciding where the orphans live, which is a decision, not a cleanup.
 *
 *         A duplicate REQUIREMENT id has no such entanglement: it is one definition too many,
 *         and the fix is to remove or rename, never to relocate criteria. This case is
 *         therefore safe to assert on its own.
 *
 *         Measured before the fix: 298 requirement entries, 294 unique ids.
 * @covers AC-720C-01, AC-720C-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const SPEC = path.join(__dirname, '..', '..', 'specification.yaml');

/** Far below the 300 the file currently holds; a parse that lost the list would fail here. */
const MIN_REQUIREMENTS = 200;

/** The parsed specification. */
function spec() {
  const yaml = require('js-yaml');
  try {
    return yaml.load(fs.readFileSync(SPEC, 'utf8'));
  } catch (err) {
    throw new Error(`could not parse ${SPEC}: ${String(err)}`);
  }
}

test('AC-720C-01: no requirement id is defined twice', () => {
  const ids = spec().specification.requirements.map((r) => r.id);
  const seen = new Map();
  for (const id of ids) seen.set(id, (seen.get(id) || 0) + 1);
  const duplicated = [...seen].filter(([, n]) => n > 1).map(([id, n]) => `${id} x${n}`);

  assert.deepStrictEqual(duplicated, [],
    `these requirement ids are defined more than once: ${duplicated.join(', ')}\n`
      + 'A lookup by id silently picks one of them, so the AC guard, the traceability checks '
      + 'and a human grep all get an arbitrary answer.');
});

test('AC-720C-02 anti-vacuity: the requirements are still readable and non-trivial', () => {
  // A parse that silently produced nothing would satisfy the case above.
  const reqs = spec().specification.requirements;
  assert.ok(reqs.length > MIN_REQUIREMENTS, `only ${reqs.length} requirements parsed`);
  // Not every requirement uses the `REQ-` prefix: `DD-001..004` are design decisions and are
  // legitimate entries in the same list. What matters is that every entry HAS an id.
  assert.ok(reqs.every((r) => typeof r.id === 'string' && r.id.length > 0),
    'a requirement without an id survived the parse');
});
