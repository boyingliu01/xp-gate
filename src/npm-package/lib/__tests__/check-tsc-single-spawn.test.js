/**
 * @test REQ-CHECK-TSC-SINGLE-SPAWN
 * @intent End-to-end "tsc compiles at most once per run" over a scenario plan:
 *         the orchestrator invokes `tsc` once, and its consumers
 *         (build-integrity, compiler-strictness) receive the same result file
 *         instead of spawning the compiler again. The counting runner plays the
 *         role of the tool subprocess: every spawn is recorded; total spawns
 *         for the distinct (check,mode) set must equal 1.
 * @covers AC-CHECKTSCSINGLE-01
 */
'use strict';

const { CHECK_MODES } = require('../check-catalog.js');
const { buildCheckPlan, executeCheckPlan } = require('../check-orchestrator.js');

const CATALOG = {
  tsc: { modes: CHECK_MODES },
  tests: { modes: CHECK_MODES },
  coverage: { modes: CHECK_MODES, consumes: [{ check: 'tests', mode: 'same', options: { coverage: true } }] },
  'build-integrity': { modes: CHECK_MODES, consumes: [{ check: 'tsc', mode: 'same' }] },
  'compiler-strictness': { modes: CHECK_MODES, consumes: [{ check: 'tsc', mode: 'same' }] },
};

const config = {
  version: 1,
  gates: { g: { policy: { blocking: 'block' } } },
  scenarios: {
    'pre-commit': [{ check: 'tsc', mode: 'incremental', gate: 'g' }],
    'pre-push': [
      { check: 'tsc', mode: 'full', gate: 'g' },
      { check: 'tests', mode: 'full', gate: 'g' },
      { check: 'coverage', mode: 'full', gate: 'g' },
      { check: 'build-integrity', mode: 'full', gate: 'g' },
      { check: 'compiler-strictness', mode: 'full', gate: 'g' },
    ],
  },
};

function clean(check, mode) {
  return { check, mode, status: 'clean', errors: 0, warnings: 0, findings: [], duration_ms: 1, detail: 'ok' };
}

describe('REQ-CHECK-TSC-SINGLE-SPAWN one tsc compile per scenario run', () => {
  it('AC-CHECKTSCSINGLE-01: pre-push spawns tsc once and shares the result file with both consumers', async () => {
    const plan = buildCheckPlan({ scenario: 'pre-push', config, catalog: CATALOG });
    const spawns = [];
    const sharedFiles = {};
    const out = await executeCheckPlan(
      plan,
      async (args) => {
        if (args.check === 'tsc') spawns.push('tsc');
        sharedFiles[args.check] = args.sharedResultEnv ? args.sharedResultEnv.file : null;
        return clean(args.check, args.mode);
      },
      { runDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'xp-gate-tsc-')) },
    );

    expect(spawns).toEqual(['tsc']); // exactly one tsc invocation
    expect(sharedFiles['build-integrity']).toBe(sharedFiles.tsc);
    expect(sharedFiles['compiler-strictness']).toBe(sharedFiles.tsc);
    expect(sharedFiles['build-integrity']).toMatch(/tsc_full\.json$/);
    expect(sharedFiles.tsc).toBeTruthy();
    expect(out.invocations['tsc/full']).toBe(1);
  });

  it('AC-CHECKTSCSINGLE-01: pre-commit (incremental) also spawns tsc once', async () => {
    const plan = buildCheckPlan({ scenario: 'pre-commit', config, catalog: CATALOG });
    let spawns = 0;
    const out = await executeCheckPlan(plan, async (args) => {
      if (args.check === 'tsc') spawns += 1;
      return clean(args.check, args.mode);
    }, { runDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'xp-gate-tsc-')) });
    expect(spawns).toBe(1);
    expect(out.invocations['tsc/incremental']).toBe(1);
  });
});
