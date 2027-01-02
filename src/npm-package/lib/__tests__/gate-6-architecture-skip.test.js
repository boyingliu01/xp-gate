/**
 * @test REQ-GATE6-ARCH-SKIP
 * @intent `.architecture-skip` is an exemption, not a pass: G-ARCH must return
 *         the SKIP sentinel with reason `architecture_skip_exemption` so the
 *         tally/report never claims the architecture check ran (#1210).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGate, getGateSkipDetail, GATE_NOT_RUN } = require('../gate-runner.js');

describe('G-ARCH .architecture-skip exemption', () => {
  it('returns SKIP (NOT_RUN) with architecture_skip_exemption instead of PASS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-arch-skip-'));
    try {
      fs.writeFileSync(path.join(dir, '.architecture-skip'), '');
      const code = await runGate('6', dir);
      expect(code).toBe(GATE_NOT_RUN);
      expect(getGateSkipDetail('6')).toBe('architecture_skip_exemption');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
