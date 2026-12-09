/**
 * @test REQ-923 A stock `large-file` debt must not make a file impossible to
 *       modify — and must not become a licence to add warnings.
 * @intent Two rules combine into a lock, not a check:
 *
 *           large-file   "this file is 4 437 lines" -> 1 warning, recorded in
 *                        .warnings-baseline.json when the debt was accepted
 *           Boy Scout    "files with <=5 warnings must clear to zero"
 *
 *         So a file carrying ONE accepted `large-file` warning BLOCKs on any
 *         touch at all, no matter how small the touch. Measured 2026-12-08: `boy
 *         -scout --modified-files src/npm-package/lib/doctor.js` returned BLOCK
 *         for the file **without modifying a byte of it**. The same thing
 *         happened to `gate-runner.js` three separate times in this session.
 *
 *         The only ways out were "split a 4 400-line module", which is a project
 *         of its own and unrelated to whatever change was being made, or a
 *         workaround that hides the warning. Both are worse than the debt.
 *
 *         The `// allow: SIZE_OK - <reason>` convention already exists in this
 *         repository (`gate-runner.js:669`), but it was only ever read by the CCN
 *         ratchet; the principles engine ignored it, so the comment documented an
 *         exemption that did not exist.
 *
 *         Rules of the fix:
 *           - the exemption needs a REASON, so it cannot be a bare opt-out;
 *           - it exempts `large-file` ONLY. Every other warning on that file
 *             still counts, and a NEW one still blocks -- an accepted size is not
 *             an accepted bug.
 * @covers AC-923-01, AC-923-02, AC-923-03, AC-923-04
 */
import { describe, it, expect } from 'vitest';

import { largeFileRule } from '../../clean-code/large-file';

/**
 * An adapter stub reporting a file of the given size and a given header.
 *
 * @param lines how many lines the file has
 * @param header the file's first lines, as the adapter would expose them
 * @returns the adapter stub the rule consumes
 */
function adapterFor(lines: number, header: string) {
  return {
    countLines: () => lines,
    fileContent: header,
    content: header,
  };
}

/** Run the rule and return the violations it produced. */
function violationsFor(lines: number, header: string) {
  return (largeFileRule.check as unknown as (
    file: string,
    adapter: unknown,
  ) => Array<{ ruleId: string; message: string }>)('probe.ts', adapterFor(lines, header));
}

describe('#923 an accepted size debt does not block every edit', () => {
  it('AC-923-01: a file with `allow: SIZE_OK - <reason>` is not reported', () => {
    const header = '// allow: SIZE_OK - this module is the declarative gate registry.\nexport {};\n';
    expect(violationsFor(2000, header)).toEqual([]);
  });

  it('AC-923-02: the same file WITHOUT the annotation is still reported', () => {
    // Reverse judgement: the debt is real and must stay visible by default.
    const out = violationsFor(2000, 'export {};\n');
    expect(out.length).toBe(1);
    expect(out[0].ruleId).toBe('clean-code.large-file');
  });

  it('AC-923-03: an annotation without a REASON is refused', () => {
    // A bare opt-out is how a rule loses its meaning. The convention elsewhere in
    // this repo (`gate-runner.js:669`) always carries a reason after the dash.
    const header = '// allow: SIZE_OK\nexport {};\n';
    expect(violationsFor(2000, header).length).toBe(1);
  });

  it('AC-923-04: the annotation must match THIS rule, not any rule', () => {
    // A blanket `allow:` would exempt the file from every clean-code judgement.
    const header = '// allow: SOMETHING_ELSE - unrelated\nexport {};\n';
    expect(violationsFor(2000, header).length).toBe(1);
  });

  it('AC-923-05: a file under the threshold is unaffected either way', () => {
    expect(violationsFor(10, 'export {};\n')).toEqual([]);
    expect(violationsFor(10, '// allow: SIZE_OK - x\nexport {};\n')).toEqual([]);
  });
});
