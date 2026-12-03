/**
 * @test REQ-711 project-level `channels` must not be silently ignored
 * @intent #711 layer 3: `delphi-channel.js` read ONLY
 *         `~/.config/xp-gate/.delphi-config.json`. A project that commits
 *         `{"channels": ["external"]}` into its own `.delphi-config.json` — to
 *         express "this team does not run Delphi against native agents" — had no
 *         effect at all: the file looked authoritative, the preference resolved
 *         to the machine default, and nothing said the field was ignored.
 *
 *         Measured 2026-12-02 on current main with an isolated HOME and no
 *         machine config:
 *
 *             project: {"channels": ["external"]}
 *             resolved: {"channels":["native","external"],"source":"default"}
 *
 *         That is the worst shape for a security-adjacent preference: the
 *         operator believes native channels are off and the tool quietly leaves
 *         them on. Of the two fixes the issue offers, this implements **B for the
 *         resolution order plus a loud WARN** — the machine-wide file stays the
 *         only source of TRUTH, but a project that declares the field is never
 *         left believing it took effect.
 *
 *         B and not A deliberately: A (intersect project with machine) changes
 *         what a commit can do to a machine-wide setting, and a checked-out
 *         repository would then be able to narrow enforcement for anyone who
 *         clones it. That is a design decision beyond this defect — the defect is
 *         the SILENCE.
 *
 * @covers AC-711-01 a project-level `channels` field produces a warning naming it
 * @covers AC-711-02 the machine-level value still wins; the project cannot widen it
 * @covers AC-711-03 a project-aware resolution does not invent a warning when no project field exists
 * @covers AC-711-04 a malformed project config is reported, never swallowed
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

/** Build an isolated HOME (machine config) plus a separate project dir. */
function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-711-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  try {
    fs.mkdirSync(path.join(home, '.config', 'xp-gate'), { recursive: true });
    fs.mkdirSync(project, { recursive: true });
  } catch (err) {
    throw new Error(`cannot build the isolated HOME/project under ${root}: ${err.message}`);
  }
  return { root, home, project };
}

function writeMachine(env, value) {
  try {
    fs.writeFileSync(path.join(env.home, '.config', 'xp-gate', '.delphi-config.json'), JSON.stringify(value));
  } catch (err) {
    throw new Error(`cannot write the machine config: ${err.message}`);
  }
}

function writeProject(env, value) {
  try {
    fs.writeFileSync(path.join(env.project, '.delphi-config.json'), JSON.stringify(value));
  } catch (err) {
    throw new Error(`cannot write the project config: ${err.message}`);
  }
}

describe('delphi channel preference (#711)', () => {
  let env;
  let resolveChannels;

  beforeEach(() => {
    env = makeEnv();
    delete process.env.XP_GATE_DELPHI_CHANNEL;
    // The module reads env at call time, but re-requiring keeps a test from
    // inheriting the previous one's module-level state.
    delete require.cache[require.resolve('../delphi-channel.js')];
    resolveChannels = require('../delphi-channel.js').resolveChannels;
  });

  afterEach(() => {
    delete process.env.XP_GATE_DELPHI_CHANNEL;
    fs.rmSync(env.root, { recursive: true, force: true });
  });

  test('AC-711-01: a project-level channels field is reported, not silently dropped', () => {
    writeProject(env, { channels: ['external'] });

    const resolved = resolveChannels({ home: env.home, projectDir: env.project });

    expect(resolved.warning).toBeDefined();
    expect(resolved.warning).toMatch(/project/i);
    expect(resolved.warning).toContain('channels');
  });

  test('AC-711-02: the machine-level value still decides', () => {
    // The project asks for external-only; the machine says native. The MACHINE
    // wins -- a cloned repository must not be able to narrow enforcement for
    // everyone who checks it out.
    writeMachine(env, { channels: ['native'] });
    writeProject(env, { channels: ['external'] });

    const resolved = resolveChannels({ home: env.home, projectDir: env.project });

    expect(resolved.channels).toEqual(['native']);
    expect(resolved.nativeEnabled).toBe(true);
    // ...and the operator is still told the project field was ignored.
    expect(resolved.warning).toMatch(/project/i);
  });

  test('AC-711-03: no project field means no warning', () => {
    // Anti-vacuity: a warning on every resolution would be noise and would train
    // people to ignore it.
    writeProject(env, { profiles: {} });
    writeMachine(env, { channels: ['external'] });

    const resolved = resolveChannels({ home: env.home, projectDir: env.project });

    expect(resolved.channels).toEqual(['external']);
    expect(resolved.warning).toBeUndefined();
  });

  test('AC-711-04: a malformed project config is reported, never swallowed', () => {
    fs.writeFileSync(path.join(env.project, '.delphi-config.json'), '{ not json');

    const resolved = resolveChannels({ home: env.home, projectDir: env.project });

    expect(resolved.warning).toMatch(/project/i);
  });

  test('AC-711-05: without projectDir the behaviour is unchanged', () => {
    // Callers that only know about the machine (the existing ones) must not gain
    // a warning they cannot act on.
    writeProject(env, { channels: ['external'] });
    writeMachine(env, { channels: ['external'] });

    const resolved = resolveChannels({ home: env.home });

    expect(resolved.channels).toEqual(['external']);
    expect(resolved.warning).toBeUndefined();
  });
});
