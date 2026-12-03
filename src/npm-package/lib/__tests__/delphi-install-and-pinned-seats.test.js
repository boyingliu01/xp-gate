/**
 * @test REQ-712 Delphi must be verifiable at install time, and a project must be
 *       able to declare PINNED seats
 * @intent #712: the Delphi chain had no execution point in the install path --
 *         `install-cmd.js` runs `init` then `doctor --fix`, and `doctorDelphi()`
 *         was reachable only from `xp-gate doctor delphi`. So "after installing,
 *         are the three seats still distinct / local / hosting what we expect"
 *         was nobody's job; you found out when the next review failed.
 *
 *         Three separate defects in the report, and this file pins all three:
 *
 *         1. install never ran the Delphi checks at all;
 *         2. a project could not DECLARE "these three seats must be these three
 *            models" -- the local-only rule was a fixed WARN, so every consumer
 *            re-implemented the constraint in its own script;
 *         3. the remediation hint named `python scripts/check_delphi_local_models.py
 *            --probe`, a file that is NOT in the npm package. On any machine but
 *            this repository that command cannot work, so the hint sent people
 *            somewhere that does not exist.
 *
 * @covers AC-712-01 install reports the Delphi chain instead of staying silent
 * @covers AC-712-02 a project's pinned_models that match produce a PASS
 * @covers AC-712-03 a pinned seat that drifted is a FAIL naming the difference
 * @covers AC-712-04 without pinned_models the behaviour is unchanged (WARN, not FAIL)
 * @covers AC-712-05 the remediation hint names something that exists in the package
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const PKG_DIR = path.join(REPO_ROOT, 'src', 'npm-package');

function repoRoot() {
  return REPO_ROOT;
}

function bundledSkillDir() {
  return path.join(PKG_DIR, 'skills', 'delphi-review');
}

/**
 * A HOME that passes the agent and skill-parity checks, so the cases below are
 * about the Delphi seat verdict and not about a missing install.
 */
function healthyHome(tmpHome) {
  try {
    fs.mkdirSync(path.join(tmpHome, '.qoder', 'agents'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.qoder', 'skills', 'delphi-review'), { recursive: true });
    for (const role of ['architecture', 'technical', 'feasibility']) {
      fs.copyFileSync(
        path.join(repoRoot(), 'plugins', 'qoder', 'agents', `delphi-${role}.md`),
        path.join(tmpHome, '.qoder', 'agents', `delphi-${role}.md`),
      );
    }
    for (const entry of fs.readdirSync(bundledSkillDir(), { withFileTypes: true })) {
      const src = path.join(bundledSkillDir(), entry.name);
      const dest = path.join(tmpHome, '.qoder', 'skills', 'delphi-review', entry.name);
      if (entry.isDirectory()) {
        fs.cpSync(src, dest, { recursive: true });
      } else {
        fs.copyFileSync(src, dest);
      }
    }
  } catch (err) {
    throw new Error(`cannot build a healthy HOME under ${tmpHome}: ${err.message}`);
  }
}

/**
 * Write a Delphi config. `seats` controls the three model ids; extra fields are
 * merged in so a case can add `pinned_models` without rebuilding the shape.
 */
function writeConfig(configPath, seats, extra = {}) {
  try {
    fs.writeFileSync(configPath, JSON.stringify({
      active_profile: 'default',
      profiles: {
        default: {
          providers: { gw: { base_url: 'https://gw.example/v1', api_key: 'k' } },
          experts: {
            architecture: { provider: 'gw', model: seats.architecture },
            technical: { provider: 'gw', model: seats.technical },
            feasibility: { provider: 'gw', model: seats.feasibility },
          },
        },
      },
      ...extra,
    }));
  } catch (err) {
    throw new Error(`cannot write the Delphi config: ${err.message}`);
  }
  return configPath;
}

const LOCAL_SEATS = {
  architecture: 'local-deepseek-v4-flash',
  technical: 'local-qwen3.8-flash',
  feasibility: 'local-qwen3.8-27b',
};

describe('Delphi install-time verification and pinned seats (#712)', () => {
  let tmpHome;
  let originalHome;

  beforeEach(() => {
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-712-'));
    process.env.HOME = tmpHome;
    delete require.cache[require.resolve('../doctor')];
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (tmpHome && fs.existsSync(tmpHome)) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  /** Run doctorDelphi with console.log captured. */
  async function runWithOutput(configPath) {
    const logs = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    const { doctorDelphi } = require('../doctor');
    let code;
    try {
      code = await doctorDelphi({ projectDir: tmpHome, configPath, npmLatest: null });
    } finally {
      logSpy.mockRestore();
    }
    return { code, output: logs.join('\n') };
  }

  test('AC-712-02: a project whose pinned_models match gets a PASS', async () => {
    healthyHome(tmpHome);
    const configPath = writeConfig(path.join(tmpHome, '.delphi-config.json'), LOCAL_SEATS, {
      pinned_models: LOCAL_SEATS,
    });

    const { output } = await runWithOutput(configPath);

    expect(output).toMatch(/pinned/i);
    // "pinned seats verified" is the message a consumer needs after an upgrade.
    expect(output).toMatch(/pinned seat.*(match|verif|ok)/i);
  });

  test('AC-712-03: a drifted pinned seat is a FAIL naming the difference', async () => {
    healthyHome(tmpHome);
    // The machine drifted: technical now points somewhere else than declared.
    const drifted = { ...LOCAL_SEATS, technical: 'local-some-other-model' };
    const configPath = writeConfig(path.join(tmpHome, '.delphi-config.json'), drifted, {
      pinned_models: LOCAL_SEATS,
    });

    const { code, output } = await runWithOutput(configPath);

    expect(code).not.toBe(0);
    expect(output).toMatch(/technical/);
    // Both sides of the difference must be visible, or the operator cannot tell
    // what to change.
    expect(output).toContain('local-some-other-model');
    expect(output).toContain('local-qwen3.8-flash');
  });

  test('AC-712-04: without pinned_models the hosted-seat rule stays a WARN, not a FAIL', async () => {
    // Anti-vacuity for the pinning change: adding a declaration must not change
    // what happens for projects that do not use it.
    healthyHome(tmpHome);
    const configPath = writeConfig(path.join(tmpHome, '.delphi-config.json'), {
      architecture: 'model-a',
      technical: 'model-b',
      feasibility: 'model-c',
    });

    const { code, output } = await runWithOutput(configPath);

    expect(code).toBe(0);
    expect(output).toMatch(/local-model guard/i);
    expect(output).not.toMatch(/pinned seat/i);
  });

  test('AC-712-05: the remediation hint names something that exists in the package', async () => {
    healthyHome(tmpHome);
    const configPath = writeConfig(path.join(tmpHome, '.delphi-config.json'), {
      architecture: 'model-a',
      technical: 'model-b',
      feasibility: 'model-c',
    });

    const { output } = await runWithOutput(configPath);

    const hintLine = output.split('\n').find((l) => /local-model guard/i.test(l)) ?? '';
    // The hint must not point outside the published package: a path that only
    // exists in the xp-gate repository is a dead end for every consumer.
    expect(hintLine).not.toMatch(/scripts\/check_delphi_local_models\.py/);
    // It must name a command the installed CLI actually provides.
    expect(hintLine).toMatch(/xp-gate doctor delphi/i);
  });
});

describe('install runs the Delphi chain (#712)', () => {
  let tmpHome;
  let originalHome;

  beforeEach(() => {
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-712i-'));
    process.env.HOME = tmpHome;
    delete require.cache[require.resolve('../install-cmd')];
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (tmpHome && fs.existsSync(tmpHome)) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test('AC-712-01: the install path prints the Delphi chain output', async () => {
    // Asserted on the printed output rather than on a mock call count: the defect
    // was that the user saw NOTHING, and `0` hits in a grep is what the issue
    // recorded. A spy on doctorDelphi would pass even if its output were discarded.
    const logs = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    const { reportDelphiChain } = require('../install-cmd');
    try {
      await reportDelphiChain();
    } finally {
      logSpy.mockRestore();
    }
    const output = logs.join('\n');
    expect(output).toMatch(/Delphi Review Chain/);
    // ...and it actually checked something, rather than printing a bare banner.
    expect(output).toMatch(/Delphi config|Qoder Delphi agent bindings/);
  });

  test('AC-712-01b: the shell-out paths cannot abort reportDelphiChain', async () => {
    // `reportDelphiChain` is awaited unconditionally inside install(), so a throw
    // would take the whole install down. The check shells out and reads the
    // network, which is exactly where a throw is possible. Rather than mock the
    // module (require-by-path inside the function makes doMock unreliable), drive
    // it in an environment where the peripheral checks fail on their own: no
    // Qoder install, no config, no skill. The call must still return and print.
    const logs = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    const { reportDelphiChain } = require('../install-cmd');
    let threw = null;
    try {
      await reportDelphiChain();
    } catch (err) {
      threw = err;
    } finally {
      logSpy.mockRestore();
    }
    expect(threw, 'reportDelphiChain must never throw into the install path').toBeNull();
    expect(logs.join('\n')).toMatch(/Delphi Review Chain/);
  });
});
