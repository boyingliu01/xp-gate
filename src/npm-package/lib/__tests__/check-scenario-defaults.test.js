/**
 * @test REQ-CHECK-SCENARIO-DEFAULTS
 * @intent The default scenario assignment is a contract (AC-3): pre-commit runs
 *         its own fast set, pre-push runs the full/mixed set, and a check that
 *         is not listed in a scenario has NO entry in that scenario's plan
 *         (no marker node exists for it). The tests pin the assignment from the
 *         shipped DEFAULT_CHECK_CONFIG so a drift in the built-in table is
 *         visible instead of silently changing what runs.
 * @covers AC-CHECKSCENARIO-DEFAULTS-01 AC-CHECKSCENARIO-DEFAULTS-02
 */
'use strict';

const { DEFAULT_CHECK_CONFIG } = require('../check-config.js');
const { buildCheckPlan } = require('../check-orchestrator.js');

function checksOf(plan) {
  return plan.nodes.map((n) => `${n.check}/${n.mode}`);
}

describe('REQ-CHECK-SCENARIO-DEFAULTS default assignment', () => {
  it('AC-CHECKSCENARIO-DEFAULTS-01: pre-commit contains the fast set and excludes pre-push-only checks', () => {
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: DEFAULT_CHECK_CONFIG });
    const keys = checksOf(plan);
    expect(keys).toEqual(expect.arrayContaining([
      'version-consistency/incremental', 'sprint-flow/incremental', 'file-hygiene/incremental',
      'mirror-parity/incremental', 'probe-discipline/incremental', 'secret-scanning/incremental',
      'eslint/incremental', 'tsc/incremental', 'tests/incremental',
      'duplicate-code/incremental', 'complexity/incremental',
    ]));
    for (const excluded of ['mutation', 'coverage', 'principles', 'architecture', 'sast', 'iac-security', 'build-integrity', 'compiler-strictness']) {
      expect(keys.some((k) => k.startsWith(`${excluded}/`)), `${excluded} must not be in pre-commit`).toBe(false);
    }
    expect(plan.nodes.every((n) => n.mode === 'incremental')).toBe(true);
  });

  it('AC-CHECKSCENARIO-DEFAULTS-02: pre-push is mixed (tsc/tests/coverage full, mutation incremental) and omits eslint', () => {
    const plan = buildCheckPlan({ scenario: 'pre-push', config: DEFAULT_CHECK_CONFIG });
    const keys = checksOf(plan);
    expect(keys).toEqual(expect.arrayContaining([
      'tsc/full', 'tests/full', 'coverage/full', 'mutation/incremental',
      'duplicate-code/full', 'complexity/full', 'principles/full', 'architecture/full',
      'sast/full', 'iac-security/full', 'build-integrity/full', 'compiler-strictness/full',
      'code-walkthrough/full', 'mock-layering/full', 'ui-sprint/full', 'prepush-sprint/full',
      'mirror-parity-hook/full',
    ]));
    expect(keys).not.toContain('mutation/full');
    expect(keys.some((k) => k.startsWith('eslint/'))).toBe(false);
    // coverage consumes tests(full): the plan has tests/full and the consumer depends on it
    const cov = plan.nodes.find((n) => n.key === 'coverage/full');
    expect(cov.dependsOn).toEqual(['tests/full']);
    // build-integrity and compiler-strictness consume tsc(full)
    expect(plan.nodes.find((n) => n.key === 'build-integrity/full').dependsOn).toEqual(['tsc/full']);
    expect(plan.nodes.find((n) => n.key === 'compiler-strictness/full').dependsOn).toEqual(['tsc/full']);
  });
});
