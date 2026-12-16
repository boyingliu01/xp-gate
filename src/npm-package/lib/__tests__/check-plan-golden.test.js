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
      'version-consistency/incremental@version-consistency',
      'sprint-flow/incremental@sprint-flow',
      'file-hygiene/incremental@file-hygiene',
      'mirror-parity/incremental@mirror-parity',
      'probe-discipline/incremental@probe-discipline',
      'secret-scanning/incremental@secret-scanning',
      'eslint/incremental@code-quality',
      'tsc/incremental@code-quality',
      'tests/incremental@tests',
      'duplicate-code/incremental@duplicate-code',
      'complexity/incremental@complexity',
    ]);
  });

  it('AC-CHECKPLAN-GOLDEN-01: pre-push golden with consumed dependencies', () => {
    expect(golden('pre-push')).toEqual([
      'tsc/full@code-quality',
      'tests/full@tests-coverage',
      'coverage/full@tests-coverage<-tests/full',
      'mutation/incremental@mutation',
      'duplicate-code/full@duplicate-code',
      'complexity/full@complexity',
      'principles/full@principles',
      'architecture/full@architecture',
      'sast/full@sast',
      'iac-security/full@iac-security',
      'build-integrity/full@build-integrity<-tsc/full',
      'compiler-strictness/full@compiler-strictness<-tsc/full',
      'code-walkthrough/full@code-walkthrough',
      'mock-layering/full@mock-layering',
      'ui-sprint/full@ui-sprint',
      'prepush-sprint/full@prepush-sprint',
      'mirror-parity-hook/full@mirror-parity-hook',
    ]);
  });
});
