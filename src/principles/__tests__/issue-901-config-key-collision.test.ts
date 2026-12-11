/**
 * @test REQ-901 One configuration key spelled two ways is a finding; two keys that
 *       merely mean the same thing is NOT, and the rule says so.
 * @intent #901 records a consumer project where `whale.audit.dbtype` and
 *         `whale.audit.explain.dialect` both express the database dialect. The
 *         operator set one and not the other, so two layers disagreed about the
 *         same fact. Code duplication saw nothing: separate readers, separate
 *         purposes, passing tests.
 *
 *         The obvious response — "detect keys that mean the same thing" — is not
 *         implementable, and this file pins that boundary as deliberately as it
 *         pins the detection. Measuring it changed the design: the lexical
 *         comparison below is run against the issue's own pair and is expected to
 *         find NOTHING, because `dbtype` and `explain.dialect` share no characters
 *         that matter.
 *
 *         What is mechanically decidable is narrower and still real: one key
 *         written in two styles (`cacheMaxEntries` / `cache-max-entries`), which
 *         is what happens when two subsystems grow independently.
 * @covers AC-901-01, AC-901-02, AC-901-03
 */
import { describe, it, expect } from 'vitest';

import { findKeyCollisions, normaliseConfigKey } from '../rules/clean-code/config-key-collision';

describe('#901 configuration keys spelled two ways', () => {
  it('AC-901-01: camelCase and kebab-case of one key are reported together', () => {
    const groups = findKeyCollisions([
      { key: 'whale.audit.cacheMaxEntries', where: 'src/rules.ts:12' },
      { key: 'whale.audit.cache-max-entries', where: 'src/explain.ts:31' },
    ]);

    expect(groups.length).toBe(1);
    expect(groups[0].map((r) => r.key).sort()).toEqual([
      'whale.audit.cache-max-entries',
      'whale.audit.cacheMaxEntries',
    ]);
  })

  it('AC-901-02: the issue\'s own pair is NOT found — the boundary, stated', () => {
    // `dbtype` and `explain.dialect` are the same fact in the real defect, and no
    // lexical comparison can say so. Pinning the miss keeps anyone from "fixing"
    // this rule with a similarity threshold that would match everything.
    const groups = findKeyCollisions([
      { key: 'whale.audit.dbtype', where: 'src/rules.ts:1' },
      { key: 'whale.audit.explain.dialect', where: 'src/explain.ts:1' },
    ]);

    expect(groups).toEqual([]);
  })

  it('AC-901-03: one key written one way is not a collision', () => {
    const groups = findKeyCollisions([
      { key: 'whale.audit.cacheMaxEntries', where: 'src/a.ts:1' },
      { key: 'whale.audit.cacheMaxEntries', where: 'src/b.ts:2' },
    ]);

    expect(groups).toEqual([]);
  })

  it('AC-901-04: dots are kept, so a nested key is not a collision with its prefix', () => {
    // Folding `.` would report `a.b` against `ab`, and every nested key against
    // some flattened sibling -- noise that would bury the real finding.
    expect(normaliseConfigKey('a.b')).not.toBe(normaliseConfigKey('ab'));
  })

  it('AC-901-05: underscore and hyphen are the same key (reverse judgement)', () => {
    const groups = findKeyCollisions([
      { key: 'audit.time_out', where: 'src/a.ts:1' },
      { key: 'audit.time-out', where: 'src/b.ts:1' },
    ]);

    expect(groups.length).toBe(1);
  })
})
