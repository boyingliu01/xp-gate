'use strict';

/**
 * @test REQ-GATE-MANIFEST
 * @intent The Single Manifest must be the source of gate identities and check
 *         execution metadata; derived catalogue/config and the legacy shell
 *         registry must agree with it, and malformed manifests must fail closed.
 * @covers AC-GATEMANIFEST-01 AC-GATEMANIFEST-02 AC-GATEMANIFEST-03
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  GATE_MANIFEST,
  GateManifestError,
  SCENARIO_NAMES,
  buildCheckCatalog,
  buildDefaultCheckConfig,
  validateGateManifest,
} = require('../gate-manifest.js');
const { DEFAULT_CHECK_CATALOG } = require('../check-catalog.js');
const { DEFAULT_CHECK_CONFIG } = require('../check-config.js');
const {
  parseRegistry,
  parseGateScopes,
  parseReportKeyOverrides,
} = require('../gate-identity.js');

const REGISTRY_PATH = path.resolve(__dirname, '..', '..', '..', '..', 'githooks', 'gate-registry.sh');

function cloneManifest() {
  return JSON.parse(JSON.stringify(GATE_MANIFEST));
}

function expectInvalid(mutator) {
  const manifest = cloneManifest();
  mutator(manifest);
  expect(() => validateGateManifest(manifest)).toThrow(GateManifestError);
}

describe('REQ-GATE-MANIFEST single manifest and derived surfaces', () => {
  it('AC-GATEMANIFEST-01: gates use G-* ids and every check/gate is bound exactly once', () => {
    expect(() => validateGateManifest(GATE_MANIFEST)).not.toThrow();
    for (const id of Object.keys(GATE_MANIFEST.gates)) {
      expect(id).toMatch(/^G-[A-Z0-9-]+$/);
      expect(GATE_MANIFEST.gates[id].displayName.length).toBeGreaterThan(0);
      expect(GATE_MANIFEST.gates[id].evidence.length).toBeGreaterThan(0);
    }
    expect(Object.keys(GATE_MANIFEST.scenarios).sort()).toEqual([...SCENARIO_NAMES].sort());
    const pairs = new Set();
    const explicitChecks = new Set();
    const boundGates = new Set();
    for (const scenario of SCENARIO_NAMES) {
      for (const entry of GATE_MANIFEST.scenarios[scenario]) {
        const pair = `${entry.check}/${entry.mode}`;
        expect(pairs.has(pair), pair).toBe(false);
        pairs.add(pair);
        explicitChecks.add(entry.check);
        boundGates.add(entry.gate);
      }
    }
    const reachable = new Set(explicitChecks);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of [...reachable]) {
        for (const dependency of GATE_MANIFEST.checks[id].consumes || []) {
          if (!reachable.has(dependency.check)) {
            reachable.add(dependency.check);
            changed = true;
          }
        }
      }
    }
    expect([...reachable].sort()).toEqual(Object.keys(GATE_MANIFEST.checks).sort());
    expect([...boundGates].sort()).toEqual(Object.keys(GATE_MANIFEST.gates).sort());
  });

  it('AC-GATEMANIFEST-02: catalogue and default config derive from the manifest', () => {
    expect(DEFAULT_CHECK_CATALOG).toEqual(buildCheckCatalog(GATE_MANIFEST));
    expect(DEFAULT_CHECK_CONFIG).toEqual(buildDefaultCheckConfig(GATE_MANIFEST));
    for (const id of Object.keys(DEFAULT_CHECK_CONFIG.gates)) {
      expect(id).toMatch(/^G-/);
    }
    // These analysis baselines/floors are check-local (single owner); the
    // manifest must not duplicate them as gate policy.
    expect(DEFAULT_CHECK_CONFIG.gates['G-LINT'].policy).toEqual({ blocking: 'block' });
    expect(DEFAULT_CHECK_CONFIG.gates['G-COVERAGE'].policy).toEqual({ blocking: 'block' });
    for (const entries of Object.values(DEFAULT_CHECK_CONFIG.scenarios)) {
      for (const entry of entries) expect(entry.gate).toMatch(/^G-/);
    }
  });

  it('AC-GATEMANIFEST-02: legacy shell registry rows, scopes and overrides match the manifest', () => {
    const text = fs.readFileSync(REGISTRY_PATH, 'utf8');
    const actualRows = parseRegistry(text).map((row) => ({
      name: row.name,
      number: row.number,
      impl: row.impl,
      blocks: row.blocks,
      hook: row.hook,
    }));
    const expectedRows = GATE_MANIFEST.legacy.registryRows.map((row) => ({
      name: row.name,
      number: row.number,
      impl: row.impl,
      blocks: row.blocks,
      hook: row.hook,
    }));
    expect(actualRows).toEqual(expectedRows);

    const scopes = parseGateScopes(text);
    for (const row of GATE_MANIFEST.legacy.registryRows) {
      expect(scopes.get(row.number), row.number).toEqual({
        commit: row.scopes[0],
        push: row.scopes[1],
        full: row.scopes[2],
      });
    }
    expect(Object.fromEntries(parseReportKeyOverrides(text))).toEqual(
      GATE_MANIFEST.legacy.reportKeyOverrides,
    );
  });

  it('AC-GATEMANIFEST-02: legacy config gate names cover every G-* gate', () => {
    const mapped = new Set();
    for (const [name, gateId] of Object.entries(GATE_MANIFEST.legacy.configGateNames)) {
      expect(name.length).toBeGreaterThan(0);
      expect(GATE_MANIFEST.gates[gateId], name).toBeDefined();
      mapped.add(gateId);
    }
    for (const gateId of Object.keys(GATE_MANIFEST.gates)) {
      expect(mapped.has(gateId), gateId).toBe(true);
    }
    for (const checkId of Object.keys(GATE_MANIFEST.checks)) {
      expect(GATE_MANIFEST.legacy.checkToGate[checkId], checkId).toBeDefined();
    }
  });

  it('AC-GATEMANIFEST-03: rejects malformed manifest metadata fail-closed', () => {
    expectInvalid((manifest) => {
      manifest.gates['BAD'] = manifest.gates['G-VERSION'];
      delete manifest.gates['G-VERSION'];
    });
    expectInvalid((manifest) => {
      manifest.scenarios['pre-commit'][0].check = 'missing-check';
    });
    expectInvalid((manifest) => {
      manifest.scenarios['pre-commit'][0].gate = 'G-MISSING';
    });
    expectInvalid((manifest) => {
      manifest.checks.tsc.modes = ['fast'];
    });
    expectInvalid((manifest) => {
      manifest.checks['orphan-check'] = { modes: ['full'] };
    });
    expectInvalid((manifest) => {
      manifest.gates['G-ORPHAN'] = {
        displayName: 'Orphan',
        evidence: 'none',
        policy: { blocking: 'block' },
      };
    });
    expectInvalid((manifest) => {
      manifest.scenarios['pre-push'].push({
        check: 'version-consistency',
        mode: 'incremental',
        gate: 'G-VERSION',
      });
    });
    expectInvalid((manifest) => {
      manifest.checks.coverage.consumes = [{ check: 'missing', mode: 'same' }];
    });
    expectInvalid((manifest) => {
      manifest.legacy.registryRows[1].number = '0';
    });
    expectInvalid((manifest) => {
      manifest.legacy.registryRows[0].gates = ['G-NOPE'];
    });
    expectInvalid((manifest) => {
      manifest.legacy.reportKeyOverrides['no-such-row'] = 'gate_x';
    });
    expectInvalid((manifest) => {
      manifest.legacy.configGateNames['version-consistency'] = 'G-NOPE';
    });
    expectInvalid((manifest) => {
      manifest.legacy.checkToGate.eslint = 'NO_SUCH_GATE';
    });
    expectInvalid((manifest) => {
      delete manifest.gates['G-VERSION'];
      manifest.legacy.reportKeyOverrides['no-such-row'] = 'gate_x';
    });
    expectInvalid((manifest) => {
      manifest.schemaVersion = 2;
    });
    // Alias integrity: an alias cannot collide across gates or shadow a G-* id.
    expectInvalid((manifest) => {
      manifest.gates['G-LINT'].aliases.push('G-VERSION');
    });
    expectInvalid((manifest) => {
      manifest.gates['G-CCN'].aliases.push('lint');
    });
    // Threshold rules are validated, not just shape-checked.
    expectInvalid((manifest) => {
      manifest.gates['G-COVERAGE'].policy.thresholds = { coverage: { min: -1 } };
    });
    expectInvalid((manifest) => {
      manifest.gates['G-COVERAGE'].policy.thresholds = { coverage: { min: 80, surprise: 1 } };
    });
    expectInvalid((manifest) => {
      manifest.gates['G-COVERAGE'].policy.thresholds = { coverage: { min: 90, max: 80 } };
    });
  });
});
