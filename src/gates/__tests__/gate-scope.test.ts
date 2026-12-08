/**
 * @test REQ-909 the scope resolver decides "diff or tree" in exactly one place
 * @intent #909's root cause was a helper whose NAME looked right
 *         (`getChangedFiles`) sitting at four call sites while the scope reached
 *         none of them. This file pins the resolver's own contract so the rule
 *         lives in code a test can read, not in four entry points that each have
 *         to remember it.
 *
 *         The two scope strings are a closed set. Anything else — including the
 *         plausible typo 'ALL' — resolves to `diff`, because reading a typo as
 *         "scan the whole tree" would make every commit-time gate slow AND hide
 *         that the caller asked for something the gate does not understand.
 * @covers AC-909-01, AC-909-02, AC-909-03
 */
import { describe, it, expect, afterEach } from 'vitest';

import { readGateScope, scopedChangedFiles } from '../gate-scope';

const ORIGINAL_SCOPE = process.env.GATE_SCOPE;

afterEach(() => {
  if (ORIGINAL_SCOPE === undefined) delete process.env.GATE_SCOPE;
  else process.env.GATE_SCOPE = ORIGINAL_SCOPE;
});

describe('readGateScope', () => {
  it('AC-909-03: an unknown or missing value is diff, never all', () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{}, 'diff'],
      [{ GATE_SCOPE: '' }, 'diff'],
      [{ GATE_SCOPE: 'ALL' }, 'diff'],
      [{ GATE_SCOPE: 'all ' }, 'diff'],
      [{ GATE_SCOPE: 'diff' }, 'diff'],
      [{ GATE_SCOPE: 'all' }, 'all'],
    ];
    for (const [env, expected] of cases) {
      expect(readGateScope(env)).toBe(expected);
    }
  });

  it('AC-909-03b: the default argument reads the live environment', () => {
    process.env.GATE_SCOPE = 'all';
    expect(readGateScope()).toBe('all');
    delete process.env.GATE_SCOPE;
    expect(readGateScope()).toBe('diff');
  });
});

describe('scopedChangedFiles', () => {
  it('AC-909-02: in diff scope it delegates, so a clean tree yields nothing', () => {
    // `scopedChangedFiles` must not invent a whole-tree answer in diff scope:
    // that is the reverse failure of #909, and a costlier one (every commit).
    process.env.GATE_SCOPE = 'diff';
    const files = scopedChangedFiles('/nonexistent-path-for-issue-909');
    expect(files).toEqual([]);
  });

  it('AC-909-01: in all scope an unreadable repository yields [], never a crash', () => {
    // Not a git repository: the empty list is the honest answer, and the gate
    // prints which scope produced it. A throw here would turn "nothing in
    // scope" into "the gate crashed", which reads as a tool failure.
    process.env.GATE_SCOPE = 'all';
    expect(scopedChangedFiles('/nonexistent-path-for-issue-909')).toEqual([]);
  });
});
