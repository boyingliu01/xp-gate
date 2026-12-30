/**
 * @test REQ-CHECK-GATE-MODEL
 * @intent The three-layer gate model needs one configuration source shared by
 *         hooks and CLI: checks declare incremental/full modes, gate policies
 *         decide thresholds/baselines, scenarios choose check + mode + gate.
 *         A silent fallback here turns "checked" into "checked nothing", so
 *         loading and validation must fail closed on every ambiguity: unknown
 *         top-level keys, unknown checks/modes/gates, empty or missing
 *         scenarios, out-of-scope thresholds and duplicate (check,mode)
 *         bindings to different gates.
 * @covers AC-CHECKMODEL-CONFIG-01 AC-CHECKMODEL-CONFIG-02 AC-CHECKMODEL-CONFIG-03 AC-CHECKMODEL-CONFIG-04
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CheckConfigError,
  DEFAULT_CHECK_CONFIG,
  DEFAULT_CHECK_MODES,
  loadCheckConfig,
  validateCheckConfig,
} = require('../check-config.js');

const KNOWN = {
  tsc: ['incremental', 'full'],
  eslint: ['incremental', 'full'],
  tests: ['incremental', 'full'],
  coverage: ['incremental', 'full'],
};

function baseConfig() {
  return {
    version: 1,
    gates: {
      a: { policy: { blocking: 'block' } },
      b: { policy: { blocking: 'block' } },
    },
    scenarios: {
      'pre-commit': [{ check: 'tsc', mode: 'incremental', gate: 'a' }],
      'pre-push': [{ check: 'tsc', mode: 'full', gate: 'a' }],
    },
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-check-config-'));
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  } catch (err) {
    throw new Error(`cannot write config fixture ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function expectConfigError(fn) {
  expect(fn).toThrow(CheckConfigError);
}

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir() {
  const dir = tempDir();
  tempDirs.push(dir);
  return dir;
}

describe('REQ-CHECK-GATE-MODEL configuration layer', () => {
  it('AC-CHECKMODEL-CONFIG-01: merges built-in < global < repo, replacing arrays and deep-merging objects', () => {
    const home = makeTempDir();
    const repo = makeTempDir();
    const globalPath = path.join(home, 'global-checks.json');
    const repoPath = path.join(repo, '.xp-gate', 'checks.json');

    writeJson(globalPath, {
      gates: { a: { policy: { blocking: 'warn' } }, b: { policy: { boyScout: true } } },
      scenarios: { 'pre-commit': [{ check: 'tsc', mode: 'incremental', gate: 'b' }] },
    });
    writeJson(repoPath, {
      gates: { a: { policy: { boyScout: true } } },
      scenarios: { 'pre-push': [{ check: 'tsc', mode: 'full', gate: 'b' }] },
    });

    const config = loadCheckConfig({
      defaults: baseConfig(),
      knownChecks: KNOWN,
      homeDir: home,
      repoRoot: repo,
      globalConfigPath: globalPath,
      repoConfigPath: repoPath,
    });

    expect(config.gates.a.policy).toEqual({ blocking: 'warn', boyScout: true });
    expect(config.gates.b.policy).toEqual({ blocking: 'block', boyScout: true });
    // Arrays are replaced wholesale, not concatenated.
    expect(config.scenarios['pre-commit']).toEqual([
      { check: 'tsc', mode: 'incremental', gate: 'b' },
    ]);
    expect(config.scenarios['pre-push']).toEqual([
      { check: 'tsc', mode: 'full', gate: 'b' },
    ]);
  });

  it('AC-CHECKMODEL-CONFIG-01: missing files fall back to defaults; bad JSON is a load error', () => {
    const home = makeTempDir();
    const repo = makeTempDir();
    const absentGlobal = path.join(home, 'no-global.json');
    const absentRepo = path.join(repo, '.xp-gate', 'no-checks.json');

    expect(
      loadCheckConfig({
        defaults: baseConfig(),
        knownChecks: KNOWN,
        homeDir: home,
        repoRoot: repo,
        globalConfigPath: absentGlobal,
        repoConfigPath: absentRepo,
      }),
    ).toEqual(baseConfig());

    const bad = path.join(repo, '.xp-gate', 'checks.json');
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(bad, '{ not json');
    expectConfigError(() =>
      loadCheckConfig({
        defaults: baseConfig(),
        knownChecks: KNOWN,
        homeDir: home,
        repoRoot: repo,
        globalConfigPath: absentGlobal,
        repoConfigPath: bad,
      }),
    );

    writeJson(bad, { version: 1, gates: {}, 'scenarios': [] });
    expectConfigError(() =>
      loadCheckConfig({
        defaults: baseConfig(),
        knownChecks: KNOWN,
        homeDir: home,
        repoRoot: repo,
        globalConfigPath: absentGlobal,
        repoConfigPath: bad,
      }),
    );
  });

  it('AC-CHECKMODEL-CONFIG-02: rejects unknown top-level keys and wrong versions', () => {
    expectConfigError(() => validateCheckConfig({ ...baseConfig(), extra: true }, { knownChecks: KNOWN }));
    expectConfigError(() => validateCheckConfig({ ...baseConfig(), version: 2 }, { knownChecks: KNOWN }));
    expectConfigError(() => validateCheckConfig({ ...baseConfig(), version: undefined }, { knownChecks: KNOWN }));
  });

  it('AC-CHECKMODEL-CONFIG-02: requires both scenarios and rejects empty, unknown or reserved scenario names', () => {
    expectConfigError(() => validateCheckConfig({ ...baseConfig(), scenarios: undefined }, { knownChecks: KNOWN }));
    expectConfigError(() =>
      validateCheckConfig({ ...baseConfig(), scenarios: { ...baseConfig().scenarios, 'pre-commit': [] } }, { knownChecks: KNOWN }),
    );
    expectConfigError(() =>
      validateCheckConfig({ ...baseConfig(), scenarios: { ...baseConfig().scenarios, all: [] } }, { knownChecks: KNOWN }),
    );
    expectConfigError(() =>
      validateCheckConfig({ ...baseConfig(), scenarios: { ...baseConfig().scenarios, 'pre-pushh': [] } }, { knownChecks: KNOWN }),
    );
  });

  it('AC-CHECKMODEL-CONFIG-02: rejects unknown fields inside scenario entries and gate policies', () => {
    const extraEntry = baseConfig();
    extraEntry.scenarios['pre-commit'][0].extra = true;
    expectConfigError(() => validateCheckConfig(extraEntry, { knownChecks: KNOWN }));

    const missingGate = baseConfig();
    delete missingGate.scenarios['pre-commit'][0].gate;
    expectConfigError(() => validateCheckConfig(missingGate, { knownChecks: KNOWN }));

    const extraPolicy = baseConfig();
    extraPolicy.gates.a.policy.unknown = 1;
    expectConfigError(() => validateCheckConfig(extraPolicy, { knownChecks: KNOWN }));

    const badBlocking = baseConfig();
    badBlocking.gates.a.policy.blocking = 'fail';
    expectConfigError(() => validateCheckConfig(badBlocking, { knownChecks: KNOWN }));

    const nonBoolBoyScout = baseConfig();
    nonBoolBoyScout.gates.a.policy.boyScout = 'yes';
    expectConfigError(() => validateCheckConfig(nonBoolBoyScout, { knownChecks: KNOWN }));

    const unknownCheckField = baseConfig();
    unknownCheckField.checks = { tsc: { extra: true } };
    expectConfigError(() => validateCheckConfig(unknownCheckField, { knownChecks: KNOWN }));
  });

  it('AC-CHECKMODEL-CONFIG-03: rejects unknown check, unimplemented mode and unknown/null gate', () => {
    const unknownCheck = baseConfig();
    unknownCheck.scenarios['pre-commit'][0].check = 'nope';
    expectConfigError(() => validateCheckConfig(unknownCheck, { knownChecks: KNOWN }));

    // A check that only declares incremental cannot be asked for full.
    expectConfigError(() =>
      validateCheckConfig(baseConfig(), { knownChecks: { ...KNOWN, tsc: ['incremental'] } }),
    );

    const unknownGate = baseConfig();
    unknownGate.scenarios['pre-commit'][0].gate = 'missing';
    expectConfigError(() => validateCheckConfig(unknownGate, { knownChecks: KNOWN }));

    const nullGate = baseConfig();
    nullGate.scenarios['pre-commit'][0].gate = null;
    expectConfigError(() => validateCheckConfig(nullGate, { knownChecks: KNOWN }));
  });

  it('AC-CHECKMODEL-CONFIG-03: thresholds must name a check bound to that gate in that scenario', () => {
    const valid = baseConfig();
    valid.gates.cov = { policy: { blocking: 'block', thresholds: { coverage: { min: 80 } } } };
    valid.scenarios['pre-push'] = [
      { check: 'tests', mode: 'full', gate: 'cov' },
      { check: 'coverage', mode: 'full', gate: 'cov' },
    ];
    expect(() => validateCheckConfig(valid, { knownChecks: KNOWN })).not.toThrow();

    const impossible = JSON.parse(JSON.stringify(valid));
    impossible.gates.cov.policy.thresholds.coverage = { min: 90, max: 80 };
    expectConfigError(() => validateCheckConfig(impossible, { knownChecks: KNOWN }));

    // Same gate referenced by pre-commit with only tests: the coverage threshold
    // would be evaluated against a check that did not run -> load error.
    const outOfScope = JSON.parse(JSON.stringify(valid));
    outOfScope.scenarios['pre-commit'] = [{ check: 'tests', mode: 'incremental', gate: 'cov' }];
    expectConfigError(() => validateCheckConfig(outOfScope, { knownChecks: KNOWN }));
  });

  it('AC-CHECKMODEL-CONFIG-03: duplicate (check,mode) bound to different gates is rejected; same gate reuses the result', () => {
    const conflict = baseConfig();
    conflict.scenarios['pre-commit'] = [
      { check: 'tsc', mode: 'incremental', gate: 'a' },
      { check: 'tsc', mode: 'incremental', gate: 'b' },
    ];
    expectConfigError(() => validateCheckConfig(conflict, { knownChecks: KNOWN }));

    const reuse = baseConfig();
    reuse.scenarios['pre-commit'] = [
      { check: 'tsc', mode: 'incremental', gate: 'a' },
      { check: 'tsc', mode: 'incremental', gate: 'a' },
    ];
    expect(() => validateCheckConfig(reuse, { knownChecks: KNOWN })).not.toThrow();
  });

  it('AC-CHECKMODEL-CONFIG-04: built-in defaults validate and every check declares a mode set with full', () => {
    expect(() => validateCheckConfig(DEFAULT_CHECK_CONFIG, { knownChecks: DEFAULT_CHECK_MODES })).not.toThrow();

    for (const [id, modes] of Object.entries(DEFAULT_CHECK_MODES)) {
      expect(Array.isArray(modes), id).toBe(true);
      expect(modes.length, id).toBeGreaterThan(0);
      expect(modes).toContain('full');
    }

    const scenarioEntries = (name) => DEFAULT_CHECK_CONFIG.scenarios[name];
    expect(scenarioEntries('pre-commit').length).toBeGreaterThan(0);
    expect(scenarioEntries('pre-push').length).toBeGreaterThan(0);

    const commitChecks = new Set(scenarioEntries('pre-commit').map((e) => e.check));
    const pushChecks = new Set(scenarioEntries('pre-push').map((e) => e.check));

    // Base syntax warnings: pre-commit only. Mutation: pre-push only, incremental.
    expect(commitChecks.has('eslint')).toBe(true);
    expect(pushChecks.has('eslint')).toBe(false);
    expect(commitChecks.has('mutation')).toBe(false);
    expect(pushChecks.has('mutation')).toBe(true);
    expect(scenarioEntries('pre-push').find((e) => e.check === 'mutation').mode).toBe('incremental');

    // Tests: incremental without coverage at commit; coverage(full) consumes full tests at push.
    expect(scenarioEntries('pre-commit').find((e) => e.check === 'tests').mode).toBe('incremental');
    expect(commitChecks.has('coverage')).toBe(false);
    expect(scenarioEntries('pre-push').find((e) => e.check === 'coverage').mode).toBe('full');
    expect(scenarioEntries('pre-push').some((e) => e.check === 'tests')).toBe(false);

    for (const check of ['principles', 'architecture', 'sast', 'iac-security']) {
      expect(commitChecks.has(check), check).toBe(true);
      expect(pushChecks.has(check), check).toBe(false);
    }
    for (const check of ['build-integrity', 'compiler-strictness', 'code-walkthrough',
      'mock-layering', 'ui-sprint', 'prepush-sprint', 'mirror-parity-hook']) {
      expect(commitChecks.has(check), check).toBe(false);
      expect(pushChecks.has(check), check).toBe(true);
      expect(scenarioEntries('pre-push').find((e) => e.check === check).mode, check).toBe('full');
    }
    expect(scenarioEntries('pre-push').some((e) => e.check === 'tsc')).toBe(false);

    // Every scenario entry names a real gate; check-local analysis rules
    // (lint baseline, coverage floor) are not duplicated in gate policy.
    for (const entry of [...scenarioEntries('pre-commit'), ...scenarioEntries('pre-push')]) {
      expect(DEFAULT_CHECK_CONFIG.gates[entry.gate]).toBeDefined();
    }
    expect(DEFAULT_CHECK_CONFIG.gates['G-LINT'].policy).toEqual({ blocking: 'block' });
    expect(DEFAULT_CHECK_CONFIG.gates['G-COVERAGE'].policy).toEqual({ blocking: 'block' });
  });
});
