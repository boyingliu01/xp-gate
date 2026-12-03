#!/usr/bin/env node
/**
 * @test REQ-720D
 * @intent `REQ-670` held 122 acceptance criteria, 53 of which were not its own. Measured:
 *
 *           17 were defined a second time under their real requirement -- safe to delete
 *           12 named a requirement that EXISTS but does not list them -- return them home
 *           24 named a `REQ-<n>` that does not exist at all -- cannot be decided mechanically
 *
 *         Deleting all 53 was tried and reverted: 33 of those ids are referenced by real
 *         `@covers` tags, and under the current spec those copies were the only DEFINED home
 *         they had, so the removal broke 33 references at once.
 *
 * @intent WHAT THIS FIXES AND WHAT IT DELIBERATELY LEAVES. The 17 + 12 have somewhere to go
 *         that requires no judgement: either the criterion is already there, or the
 *         requirement is. The 24 orphans name requirements that were never created; giving
 *         them a home means writing seven requirement descriptions, which is authoring
 *         requirements rather than repairing a document. They stay in REQ-670 and are
 *         asserted to still be there, so a later cleanup cannot delete them by accident.
 * @covers AC-720D-01, AC-720D-02, AC-720D-03
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const SPEC = path.join(__dirname, '..', '..', 'specification.yaml');

/** The parsed specification. */
function spec() {
  const yaml = require('js-yaml');
  try {
    return yaml.load(fs.readFileSync(SPEC, 'utf8'));
  } catch (err) {
    throw new Error(`could not parse ${SPEC}: ${String(err)}`);
  }
}

/** Every requirement id, and which requirement defines each AC id. */
function index() {
  const reqs = spec().specification.requirements;
  const byId = new Map(reqs.map((r) => [r.id, r]));
  const acOwners = new Map();
  for (const r of reqs) {
    for (const a of r.acceptance_criteria || []) {
      if (!acOwners.has(a.id)) acOwners.set(a.id, []);
      acOwners.get(a.id).push(r.id);
    }
  }
  return { reqs, byId, acOwners };
}

test('AC-720D-01: REQ-670 no longer duplicates a criterion another requirement defines', () => {
  const { byId } = index();
  const r670 = byId.get('REQ-670');
  assert.ok(r670, 'REQ-670 disappeared');

  const redundant = [];
  for (const a of r670.acceptance_criteria || []) {
    if (String(a.id).startsWith('AC-670-')) continue;
    const m = /^AC-(\d+[A-Z]?)-\d+$/.exec(String(a.id));
    if (!m) continue;
    const home = byId.get(`REQ-${m[1]}`);
    if (!home) continue;                                   // orphan: not this case
    if ((home.acceptance_criteria || []).some((x) => x.id === a.id)) redundant.push(a.id);
  }

  assert.deepStrictEqual(redundant, [],
    `REQ-670 still repeats criteria their own requirement already defines: ${redundant.join(', ')}`);
});

test('AC-720D-02: a criterion whose requirement EXISTS is filed under it', () => {
  const { byId } = index();
  const r670 = byId.get('REQ-670');

  const misplaced = [];
  for (const a of r670.acceptance_criteria || []) {
    if (String(a.id).startsWith('AC-670-')) continue;
    const m = /^AC-(\d+[A-Z]?)-\d+$/.exec(String(a.id));
    if (!m) continue;
    const home = byId.get(`REQ-${m[1]}`);
    if (!home) continue;                                   // orphan: no home to move to
    misplaced.push(a.id);
  }

  assert.deepStrictEqual(misplaced, [],
    `REQ-670 still holds criteria whose own requirement exists: ${misplaced.join(', ')}`);
});

test('AC-720D-03: the orphans are still recorded, not quietly deleted', () => {
  // 24 criteria name a requirement that was never created. Their home is a decision, not a
  // cleanup, so this case fails if a future edit drops them without answering it -- and at
  // least one of them (`AC-661-01`) is referenced by a real bats test.
  const { byId } = index();
  const r670 = byId.get('REQ-670');
  const orphans = (r670.acceptance_criteria || [])
    .map((a) => a.id)
    .filter((id) => {
      const m = /^AC-(\d+[A-Z]?)-\d+$/.exec(String(id));
      return m && !byId.has(`REQ-${m[1]}`);
    });

  assert.ok(orphans.length > 0,
    'no orphans remain: if they were given a home, update this case and close the issue note');
  assert.ok(orphans.includes('AC-661-01'),
    'AC-661-01 is referenced by issue-661-gate4-tool-fault.test.bats and must not disappear');
});
