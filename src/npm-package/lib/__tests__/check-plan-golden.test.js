/**
 * @test REQ-CHECK-PLAN-GOLDEN
 * @intent Golden of the execution set (AC-9 support): the scenario plan for the
 *         shipped default config is deterministic — every check runs exactly
 *         once with its declared mode, bound to its declared gate, and the
 *         expanded `consumes` dependencies appear once with the right order.
 *         A migration that silently adds/drops a check or flips a mode turns
 *         this golden red.
 * @covers AC-CHECKPLAN-GOLDEN-01
 */
'use strict';

const { buildCheckPlan } = require('../check-orchestrator.js');
const { DEFAULT_CHECK_CONFIG } = require('../check-config.js');

function golden(scenario) {
  return buildCheckPlan({ scenario, config: DEFAULT_CHECK_CONFIG }).nodes.map(
    (n) => `${n.key}@${n.gate || '-'}${n.dependsOn && n.dependsOn.length ? '<-' + n.dependsOn.join(',') : ''}`,
  );
}

describe('REQ-CHECK-PLAN-GOLDEN default execution-set golden', () => {
  it('AC-CHECKPLAN-GOLDEN-01: pre-commit golden', () => {
    expect(golden('pre-commit')).toEqual([
      'version-consistency/incremental@G-VERSION',
      'sprint-flow/incremental@G-SPRINT',
      'file-hygiene/incremental@G-HYGIENE',
      'mirror-parity/incremental@G-MIRROR',
      'probe-discipline/incremental@G-PROBE',
      'secret-scanning/incremental@G-SECRET',
      'eslint/incremental@G-LINT',
      'tsc/incremental@G-LINT',
      'tests/incremental@G-TEST',
      'duplicate-code/incremental@G-DUPLICATE',
      'complexity/incremental@G-CCN',
    ]);
  });

  it('AC-CHECKPLAN-GOLDEN-01: pre-push golden with consumed dependencies', () => {
    expect(golden('pre-push')).toEqual([
      'tsc/full@G-LINT',
      'tests/full@G-COVERAGE',
      'coverage/full@G-COVERAGE<-tests/full',
      'mutation/incremental@G-MUTATION',
      'duplicate-code/full@G-DUPLICATE',
      'complexity/full@G-CCN',
      'principles/full@G-PRINCIPLES',
      'architecture/full@G-ARCH',
      'sast/full@G-SAST',
      'iac-security/full@G-IAC',
      'build-integrity/full@G-BUILD<-tsc/full',
      'compiler-strictness/full@G-COMPILER<-tsc/full',
      'code-walkthrough/full@G-WALKTHROUGH',
      'mock-layering/full@G-MOCK',
      'ui-sprint/full@G-UI',
      'prepush-sprint/full@G-PREPUSH-SPRINT',
      'mirror-parity-hook/full@G-MIRROR-HOOK',
    ]);
  });
});
