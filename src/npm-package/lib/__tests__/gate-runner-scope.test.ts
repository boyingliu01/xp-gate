/**
 * @test REQ-820 the TypeScript gates must know WHICH SCOPE asked for the file list
 * @intent Gate 3/7/8/9 are TypeScript modules. Their file list comes from
 *         `git diff --cached`, which is the right answer for a commit and the
 *         wrong one for `xp-gate check . --all`: on a clean tree the index is
 *         empty, so `--all` scanned NOTHING and reported nothing.
 *
 *         The bash fragments solved this with GATE_SCOPE, injected by
 *         buildPreamble(). The TS side never received it -- runTsGate spawned the
 *         module with `[entry, '--run', '--cwd', target]` and no environment, so
 *         a TS gate could not tell `--all` from a commit even when it wanted to.
 *
 *         #589/#616 fixed this for the bash path and it regressed on the TS path,
 *         which is the shape that keeps recurring here: the same question answered
 *         twice, with only one copy maintained.
 *
 *         The assertions below are about the CONTRACT rather than about a scan
 *         result: running a real `--all` needs a whole repository, while the
 *         defect is that the scope never arrives. If the scope arrives, a gate
 *         can act on it; if it does not, no gate can, however it is written.
 *
 * @covers AC-820-01 a TS gate is told the scope when one was requested
 * @covers AC-820-02 the scope value is 'all' or 'diff', never absent silently
 * @covers AC-820-03 anti-vacuity: a diff-scope run still reports 'diff'
 */
import { describe, it, expect } from 'vitest';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { buildTsGateEnv } from '../gate-runner';

describe('TypeScript gate scope negotiation', () => {
  it('AC-820-01: --all reaches the TS module as GATE_SCOPE=all', () => {
    const env = buildTsGateEnv({ all: true }, {});
    expect(env.GATE_SCOPE).toBe('all');
  });

  it('AC-820-02: a commit-scope run says diff rather than staying silent', () => {
    const env = buildTsGateEnv({ all: false }, {});
    expect(env.GATE_SCOPE).toBe('diff');
  });

  it('AC-820-03 anti-vacuity: the caller environment is preserved', () => {
    // The function must not replace the child environment: the TS gates read
    // PATH, HOME and their own XP_* switches, and stripping those would turn a
    // scope fix into a tool-resolution defect.
    const env = buildTsGateEnv({ all: true }, { XP_GATE_NPX_PROBE: '0', KEEP_ME: 'yes' });
    expect(env.XP_GATE_NPX_PROBE).toBe('0');
    expect(env.KEEP_ME).toBe('yes');
    expect(env.GATE_SCOPE).toBe('all');
  });

  it('AC-820-04: an explicit GATE_SCOPE in the options is honoured', () => {
    // Callers that resolved a scope themselves pass it through options; the
    // function must not overwrite a decision the caller already made.
    const env = buildTsGateEnv({ scope: 'all' }, {});
    expect(env.GATE_SCOPE).toBe('all');
  });
});

describe('every TS gate handler can receive the scope', () => {
  it('AC-820-05: a handler that passes opts must DECLARE it', () => {
    // Found by walkthrough review of this very change: three handlers were
    // rewritten from `(targetPath)` to `runTsGate(..., opts)` without adding the
    // parameter. `node --check` passes -- it validates syntax, not scope -- and
    // the unit cases above exercise buildTsGateEnv as a PURE function, so nothing
    // executed the closures. At runtime each of those gates would throw
    // ReferenceError: opts is not defined, turning three working gates into
    // crashes.
    //
    // Reading the source is the only way to pin this without invoking every gate
    // against a real repository, and the property is structural: a reference to
    // `opts` inside a handler whose parameter list omits it can never work.
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, '..', 'gate-runner.js'), 'utf8');
    const offenders: string[] = [];
    const re = /run:\s*\(([^)]*)\)\s*=>\s*\{([^}]*runTsGate\([^)]*opts\)[^}]*)\}/g;
    for (const m of src.matchAll(re)) {
      const params = m[1] ?? '';
      if (!/\bopts\b/.test(params)) offenders.push(params);
    }
    expect(offenders).toEqual([]);
  });
});

describe('scope normalisation', () => {
  it('AC-820-06: an empty scope is not forwarded as an empty string', () => {
    // Delphi round-1 (feasibility seat): `typeof opts.scope === 'string'` treats
    // `''` as a decision, so the child received GATE_SCOPE="" -- a value no gate
    // defines. Measured: buildTsGateEnv({ scope: '' }).GATE_SCOPE === ''. A gate
    // comparing against 'all' or 'diff' would match neither and silently keep its
    // default, which is the "nothing was scanned" shape this issue closes.
    expect(buildTsGateEnv({ scope: '' }, {}).GATE_SCOPE).toBe('diff');
    expect(buildTsGateEnv({ scope: '', all: true }, {}).GATE_SCOPE).toBe('all');
  });

  it('AC-820-07: an unrecognised scope value is not forwarded verbatim', () => {
    // A closed set, for the same reason: a typo ('All', 'ALL ') must not reach the
    // gate as a third value that matches nothing.
    expect(buildTsGateEnv({ scope: 'ALL' }, {}).GATE_SCOPE).toBe('diff');
    expect(buildTsGateEnv({ scope: 'all' }, {}).GATE_SCOPE).toBe('all');
    expect(buildTsGateEnv({ scope: 'diff' }, {}).GATE_SCOPE).toBe('diff');
  });
});
