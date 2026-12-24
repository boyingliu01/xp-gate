#!/usr/bin/env node
/**
 * @test REQ-GATE-MANIFEST
 * @intent Layer-1 meta-gate completeness guard (design §4.5 / §6.6): every gate in
 *         the Single Manifest must have at least one defect fixture in the
 *         meta-gate corpus. A gate whose defect class has no fixture looks
 *         identical to a gate that still catches it, which is the fail-open
 *         shape this corpus exists to prevent.
 * @covers AC-GATEMANIFEST-09
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');

const it = typeof globalThis.it === 'function' ? globalThis.it : nodeTest;
const REPO_ROOT = path.join(__dirname, '..', '..');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

it('AC-GATEMANIFEST-09: every manifest gate is covered by at least one meta-gate fixture', () => {
  const { GATE_MANIFEST } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-manifest.js'));
  const corpus = path.join(REPO_ROOT, 'tests', 'meta-gate', 'corpus');
  const dirs = fs.readdirSync(corpus).filter((name) => fs.existsSync(path.join(corpus, name, 'case.json')));
  if (dirs.length === 0) throw new Error('meta-gate corpus is empty');
  const rowByNumber = new Map(GATE_MANIFEST.legacy.registryRows.map((row) => [String(row.number), row]));
  const covered = new Set();
  for (const name of dirs) {
    const parsed = readJson(path.join(corpus, name, 'case.json'));
    const gate = String(parsed.gate);
    const row = rowByNumber.get(gate);
    if (!row) throw new Error(`${name}: gate ${gate} has no manifest registry row`);
    for (const gateId of row.gates || []) {
      if (GATE_MANIFEST.gates[gateId]) covered.add(gateId);
    }
    if (!parsed.defect || typeof parsed.defect !== 'string') {
      throw new Error(`${name}: defect description is missing`);
    }
  }
  const missing = Object.keys(GATE_MANIFEST.gates).filter((gateId) => !covered.has(gateId));
  if (missing.length > 0) {
    throw new Error(`manifest gates with no meta-gate fixture: ${missing.join(', ')}`);
  }
});

nodeTest('AC-META-FIXTURE-ENV: isolated fixture env deletes CI/agent vars before extraEnv shadowing', () => {
  const runner = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'meta-gate', 'run.mjs'), 'utf8');
  assert.match(runner, /const ISOLATED_FIXTURE_ENV_VARS = \['CI', 'XP_GATE_AGENT_SESSION'\]/);
  const del = runner.indexOf('for (const key of ISOLATED_FIXTURE_ENV_VARS) delete env[key]');
  const shadow = runner.indexOf('...extraEnv');
  assert.ok(del >= 0 && shadow > del, 'scrub must precede extraEnv so cases can opt into CI/agent context');
});
