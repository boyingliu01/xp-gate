/**
 * @test REQ-1072 REQ-1071
 * @intent check bug group 3: #1072 default path must treat NOT_CHECKED (exit 4)
 *         as non-blocking; #1071 pip install must warn on dependency conflicts.
 * @covers AC-1072-01, AC-1072-02, AC-1071-01
 */
const fs = require('fs');
const path = require('path');
const { tallyGateCodes, formatGateTally, runDefaultChecks } = require('../check.js');
const { applyPlanActions } = require('../language-tools.js');

describe('check bug group 3 — #1072 default path tally', () => {
  it('AC-1072-01: NOT_CHECKED (exit 4) is non-blocking in the tally', () => {
    const t = tallyGateCodes([0, 4]);
    expect(t.passed).toBe(1);
    expect(t.notChecked).toBe(1);
    expect(t.failed).toBe(0);
    expect(formatGateTally(t)).toContain('not-checked');
    expect(formatGateTally(t)).toContain('partial');
  });

  it('AC-1072-01: runDefaultChecks is exported and uses tallyGateCodes', () => {
    expect(typeof runDefaultChecks).toBe('function');
    const src = fs.readFileSync(path.join(__dirname, '..', 'check.js'), 'utf8');
    const body = src.slice(src.indexOf('async function runDefaultChecks'), src.indexOf('/**', src.indexOf('async function runDefaultChecks')));
    expect(body).toContain('tallyGateCodes(codes)');
    expect(body).toContain('tally.failed === 0 ? 0 : 1');
  });

  it('AC-1072-02: a real failure (exit 1) is still blocking', () => {
    const t = tallyGateCodes([0, 1]);
    expect(t.failed).toBe(1);
  });
});

describe('check bug group 3 — #1071 pip conflict warning', () => {
  function capture(fn) {
    const out = [];
    const orig = console.log;
    console.log = (...a) => out.push(a.join(' '));
    try { fn(); } finally { console.log = orig; }
    return out.join('\n');
  }

  it('AC-1071-01: pip install + conflicting pip check emits a warning', () => {
    const cmds = [];
    const run = (cmd) => {
      cmds.push(cmd);
      if (cmd === 'pip check') return { status: 1, stdout: 'fastapi 0.115 requires starlette<0.39' };
      return { status: 0 };
    };
    const out = capture(() => applyPlanActions([
      { kind: 'install', tool: 'semgrep', command: 'pip install --upgrade semgrep' },
    ], { run, removeFile: () => true }));
    expect(cmds).toContain('pip check');
    expect(out).toContain('pip dependency conflict detected');
    expect(out).toContain('starlette');
  });

  it('AC-1071-01: clean pip check emits no warning', () => {
    const run = (cmd) => (cmd === 'pip check' ? { status: 0 } : { status: 0 });
    const out = capture(() => applyPlanActions([
      { kind: 'install', tool: 'semgrep', command: 'pip install --upgrade semgrep' },
    ], { run, removeFile: () => true }));
    expect(out).not.toContain('pip dependency conflict');
  });

  it('AC-1071-01: non-pip install does not run pip check', () => {
    const cmds = [];
    const run = (cmd) => { cmds.push(cmd); return { status: 0 }; };
    capture(() => applyPlanActions([
      { kind: 'install', tool: 'gitleaks', command: 'go install gitleaks' },
    ], { run, removeFile: () => true }));
    expect(cmds).not.toContain('pip check');
  });
});
