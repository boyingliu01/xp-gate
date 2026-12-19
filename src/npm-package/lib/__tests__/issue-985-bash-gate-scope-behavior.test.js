/**
 * @test REQ-985
 * @intent #985: `check --all` called runBashGate without a scope, so the bash
 *         gate body built its change set from `git diff --cached` and a clean
 *         tree read as "no changed code files (scope: diff)" — a gate that
 *         analysed nothing was counted as passed. This is a BEHAVIORAL test:
 *         it calls runBashGate and inspects the child environment it actually
 *         hands to bash, rather than grepping source text for a flag.
 * @covers AC-985-01
 */
'use strict';

// CJS modules destructure child_process at load time; patch the shared module
// object BEFORE requiring gate-runner / enumerate-tracked (same pattern as
// install-tool-guard.test.js).
const childProcess = require('node:child_process');
const realExecFileSync = childProcess.execFileSync;
const realSpawnSync = childProcess.spawnSync;
let spawnStub = () => ({ status: 0, stdout: '', stderr: '' });
childProcess.execFileSync = (cmd, args, opts) => {
  if (cmd === 'git' && Array.isArray(args) && args[0] === 'ls-files') {
    return 'src/a.ts\nsrc/b.ts\nREADME.md\n';
  }
  return realExecFileSync(cmd, args, opts);
};
childProcess.spawnSync = (...args) => spawnStub(...args);

const { runBashGate } = require('../gate-runner.js');

describe('#985 runBashGate hands bash gates the whole tree under --all', () => {
  let calls;
  beforeEach(() => {
    calls = [];
    delete process.env.XP_GATE_CONTEXT_READY;
    spawnStub = (...args) => {
      calls.push(args);
      return { status: 0, stdout: '', stderr: '' };
    };
  });

  afterEach(() => {
    childProcess.spawnSync = realSpawnSync;
    childProcess.execFileSync = realExecFileSync;
  });

  it('AC-985-01: scope=all injects the whole tracked tree as XP_STAGED_ACM', () => {
    runBashGate('1', process.cwd(), { scope: 'all' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_GATE_SCOPE).toBe('all');
    expect(env.XP_STAGED_ACM).toContain('src/a.ts');
    expect(env.XP_STAGED_ACM).toContain('src/b.ts');
  });

  it('AC-985-02 (reverse): diff scope does NOT inject the whole tree', () => {
    runBashGate('1', process.cwd(), { scope: 'diff' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_STAGED_ACM).toBeUndefined();
    expect(env.XP_GATE_SCOPE).toBeUndefined();
  });
});
