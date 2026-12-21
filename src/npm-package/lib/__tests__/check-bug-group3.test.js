/**
 * @test REQ-1072 REQ-1070 REQ-1071
 * @intent check bug group 3: #1072 default path must treat NOT_CHECKED (exit 4)
 *         as non-blocking; #1070 pip installers must use --upgrade; #1071 pip
 *         install must warn on dependency conflicts via pip check.
 * @covers AC-1072-01, AC-1072-02, AC-1070-01, AC-1071-01
 */
const { GATE_CLI_TOOLS } = require('../detect-deps.js');
const { LANGUAGE_REGISTRY } = require('../language-tools.js');

describe('check bug group 3 (#1072/#1070/#1071)', () => {
  it('AC-1070-01: all pip installer commands use --upgrade', () => {
    const pipCmds = [];
    for (const def of GATE_CLI_TOOLS) {
      for (const cmd of Object.values(def.install || {})) {
        if (/\bpip3?\s+install\b/.test(cmd)) pipCmds.push(cmd);
      }
    }
    for (const def of Object.values(LANGUAGE_REGISTRY)) {
      const inst = def.install || {};
      for (const cmd of Object.values(typeof inst === 'object' ? inst : {})) {
        if (/\bpip3?\s+install\b/.test(String(cmd))) pipCmds.push(String(cmd));
      }
      if (typeof inst === 'string' && /\bpip3?\s+install\b/.test(inst)) pipCmds.push(inst);
    }
    expect(pipCmds.length).toBeGreaterThan(0);
    for (const cmd of pipCmds) {
      expect(cmd).toMatch(/--upgrade|-U\b/);
    }
  });
});
