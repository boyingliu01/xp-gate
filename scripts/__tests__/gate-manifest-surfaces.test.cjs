#!/usr/bin/env node
/**
 * @test REQ-GATE-MANIFEST
 * @intent Layer-1 meta-gate completeness guard (design §4.5): every gate surface
 *         is derived from the Single Manifest, the legacy shell registry is
 *         generated from it, hooks have no main/master skip and share the
 *         orchestrator scenario entry, the meta-gate corpus declares hook/mode,
 *         and the orchestrator turns a missing runner result into ERROR rather
 *         than PASS.
 * @covers AC-GATEMANIFEST-02, AC-GATEMANIFEST-04, AC-GATEMANIFEST-11
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test: nodeTest } = require('node:test');

const it = typeof globalThis.it === 'function' ? globalThis.it : nodeTest;
const REPO_ROOT = path.join(__dirname, '..', '..');

function read(rel) {
  try {
    return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${rel}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

it('AC-GATEMANIFEST-02: default config/catalog/registry are generated from the manifest', () => {
  const { GATE_MANIFEST } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-manifest.js'));
  const { DEFAULT_CHECK_CONFIG } = require(path.join(REPO_ROOT, 'src/npm-package/lib/check-config.js'));
  const { DEFAULT_CHECK_CATALOG } = require(path.join(REPO_ROOT, 'src/npm-package/lib/check-catalog.js'));
  const gateKeys = Object.keys(DEFAULT_CHECK_CONFIG.gates).sort();
  const manifestGateKeys = Object.keys(GATE_MANIFEST.gates).sort();
  if (JSON.stringify(gateKeys) !== JSON.stringify(manifestGateKeys)) {
    throw new Error(`default config gates ${gateKeys.join(',')} != manifest ${manifestGateKeys.join(',')}`);
  }
  for (const key of gateKeys) {
    if (!/^G-[A-Z0-9-]+$/.test(key)) throw new Error(`gate key is not G-*: ${key}`);
  }
  for (const scenario of ['pre-commit', 'pre-push']) {
    for (const entry of DEFAULT_CHECK_CONFIG.scenarios[scenario]) {
      if (!manifestGateKeys.includes(entry.gate)) throw new Error(`${scenario}: unknown gate ${entry.gate}`);
      if (!DEFAULT_CHECK_CATALOG[entry.check]) throw new Error(`${scenario}: unknown check ${entry.check}`);
    }
  }
  const result = spawnSync(process.execPath, ['scripts/generate-gate-registry.cjs', '--check'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000,
  });
  if (result.status !== 0) {
    throw new Error(`githooks/gate-registry.sh is stale: ${result.stderr || result.stdout}`);
  }
});

it('AC-GATEMANIFEST-02: gate-runner restates no gate identity; names and aliases come from the manifest', () => {
  // The runner table used to repeat hook flags, display names, descriptions and
  // aliases that the manifest already owns; a literal that is overwritten at load
  // is a second answer waiting to drift. Pinned as source-level absence because
  // the runtime values are normalized and would look correct either way.
  const src = read('src/npm-package/lib/gate-runner.js');
  const start = src.indexOf('const GATE_REGISTRY = {');
  const end = src.indexOf('\n};', start);
  if (start === -1 || end === -1) throw new Error('GATE_REGISTRY block not found in gate-runner.js');
  const block = src.slice(start, end);
  for (const forbidden of [
    'preCommitOnly:', 'prePushOnly:',
    'Python Environment Health', 'Test Layer Analytics',
    'Property-Based Testing Detection', 'Architecture Standard',
  ]) {
    if (block.includes(forbidden)) {
      throw new Error(`GATE_REGISTRY restates manifest-owned identity: ${forbidden}`);
    }
  }
  const { GATE_MANIFEST } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-manifest.js'));
  const { GATE_REGISTRY } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-runner.js'));
  for (const row of GATE_MANIFEST.legacy.registryRows) {
    if (row.hook !== 'cli') continue;
    const entry = GATE_REGISTRY[row.number];
    if (!entry) throw new Error(`cli row ${row.number} has no handler entry in GATE_REGISTRY`);
    if (entry.name !== row.displayName) {
      throw new Error(`${row.number}: name ${String(entry.name)} != manifest displayName ${row.displayName}`);
    }
    for (const alias of row.aliases) {
      if (!Array.isArray(entry.aliases) || !entry.aliases.includes(alias)) {
        throw new Error(`${row.number}: alias ${alias} not derived from the manifest`);
      }
    }
  }
});

it('AC-GATEMANIFEST-02: hooks have no main/master skip and share the orchestrator scenario entry', () => {
  const preCommit = read('githooks/pre-commit');
  const prePush = read('githooks/pre-push');
  if (/CURRENT_BRANCH"\s*=\s*"(main|master)"/.test(prePush)) {
    throw new Error('pre-push must not skip gates by branch name');
  }
  if (prePush.includes('main_branch_push')) throw new Error('pre-push must not record main_branch_push skip');
  if (/case "\$branch" in main\|master/.test(preCommit)) {
    throw new Error('pre-commit push rhythm must not special-case main/master');
  }
  const hookLib = read('githooks/lib/hook-orchestrator.sh');
  for (const text of [preCommit, prePush]) {
    if (!text.includes('xp_gate_scenario_enabled')) throw new Error('hook lacks shared scenario policy');
    if (!text.includes('xp_gate_run_scenario_hook')) throw new Error('hook lacks shared scenario startup call');
  }
  if (!preCommit.includes('xp_gate_run_scenario_hook pre-commit')) throw new Error('pre-commit lacks scenario call');
  if (!prePush.includes('xp_gate_run_scenario_hook pre-push')) throw new Error('pre-push lacks scenario call');
  if (!hookLib.includes('XP_GATE_SCENARIO_HOOK')) throw new Error('hook-orchestrator lacks XP_GATE_SCENARIO_HOOK opt-out');
  if (!hookLib.includes('XP_GATE_CLI')) throw new Error('hook-orchestrator lacks XP_GATE_CLI resolution');
  if (!hookLib.includes('command -v xp-gate')) throw new Error('hook-orchestrator lacks installed CLI resolution');
  if (!hookLib.includes('check --scenario "$scenario" --manifest-hash')) {
    throw new Error('hook-orchestrator lacks manifest-hash scenario call');
  }
  if (!prePush.includes('XP_GATE_PREPUSH_GATE')) throw new Error('pre-push lacks single-gate selector');
});

it('AC-GATEMANIFEST-02: check --all derives its catalog from the manifest, not a hand map', () => {
  const check = read('src/npm-package/lib/check.js');
  if (check.includes('PRIMARY_CHECK_FOR_GATE')) throw new Error('hand-written gate->check map returned');
  if (!check.includes("GATE_MANIFEST.legacy.checkToGate")) {
    throw new Error('check.js must derive checkToGate from the manifest');
  }
  const exclude = read('src/npm-package/lib/check-all-exclude.js');
  if (!exclude.includes("GATE_MANIFEST.legacy.checkToGate")) {
    throw new Error('check-all-exclude must derive checkToGate from the manifest');
  }
  if (!check.includes('resolveExcludeTokens') || !check.includes('applyExclusions')) {
    throw new Error('check --all must apply --exclude through the shared helper');
  }
});

it('AC-GATEMANIFEST-04: every meta-gate case declares hook, gate, mode and mustBlock', () => {
  const corpus = path.join(REPO_ROOT, 'tests/meta-gate/corpus');
  const dirs = fs.readdirSync(corpus).filter((name) => fs.existsSync(path.join(corpus, name, 'case.json')));
  if (dirs.length === 0) throw new Error('meta-gate corpus is empty');
  const seenHooks = new Set();
  const seenModes = new Set();
  for (const name of dirs) {
    const parsed = JSON.parse(fs.readFileSync(path.join(corpus, name, 'case.json'), 'utf8'));
    if (parsed.hook !== 'pre-commit' && parsed.hook !== 'pre-push') {
      throw new Error(`${name}: hook must be pre-commit or pre-push`);
    }
    seenHooks.add(parsed.hook);
    if (parsed.mode !== 'incremental' && parsed.mode !== 'full') {
      throw new Error(`${name}: mode must be incremental or full`);
    }
    seenModes.add(parsed.mode);
    if (typeof parsed.gate !== 'string' || !parsed.gate) throw new Error(`${name}: gate missing`);
    if (typeof parsed.mustBlock !== 'boolean') throw new Error(`${name}: mustBlock must be boolean`);
    if (typeof parsed.regressionCommit !== 'string' || !parsed.regressionCommit) {
      throw new Error(`${name}: regressionCommit missing`);
    }
  }
  if (!seenHooks.has('pre-commit') || !seenHooks.has('pre-push')) {
    throw new Error(`meta-gate corpus must cover both hooks, saw: ${[...seenHooks].join(', ')}`);
  }
  if (!seenModes.has('incremental') || !seenModes.has('full')) {
    throw new Error(`meta-gate corpus must cover both modes, saw: ${[...seenModes].join(', ')}`);
  }
});

it('AC-GATEMANIFEST-12: canonical manifest surfaces use only G-* gate ids; legacy ids stay in legacy.*', () => {
  const { GATE_MANIFEST } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-manifest.js'));
  for (const id of Object.keys(GATE_MANIFEST.gates)) {
    if (!/^G-[A-Z0-9-]+$/.test(id)) throw new Error(`non G-* gate id in manifest.gates: ${id}`);
  }
  for (const scenario of ['pre-commit', 'pre-push']) {
    for (const entry of GATE_MANIFEST.scenarios[scenario]) {
      if (!/^G-[A-Z0-9-]+$/.test(entry.gate)) {
        throw new Error(`${scenario}: legacy gate id "${entry.gate}" in canonical scenario`);
      }
    }
  }
});

it('AC-GATEMANIFEST-11: both scenarios expanded plans cover every check and gate with explicit modes', () => {
  const { GATE_MANIFEST } = require(path.join(REPO_ROOT, 'src/npm-package/lib/gate-manifest.js'));
  const { DEFAULT_CHECK_CONFIG } = require(path.join(REPO_ROOT, 'src/npm-package/lib/check-config.js'));
  const { buildCheckPlan } = require(path.join(REPO_ROOT, 'src/npm-package/lib/check-orchestrator.js'));
  const coveredChecks = new Set();
  const coveredGates = new Set();
  for (const scenario of ['pre-commit', 'pre-push']) {
    const plan = buildCheckPlan({ scenario, config: DEFAULT_CHECK_CONFIG });
    for (const node of plan.nodes) {
      coveredChecks.add(node.check);
      if (typeof node.mode !== 'string' || !node.mode) {
        throw new Error(`${scenario}: plan node ${node.check} has no explicit mode`);
      }
    }
    for (const entry of GATE_MANIFEST.scenarios[scenario]) coveredGates.add(entry.gate);
  }
  const missingChecks = Object.keys(GATE_MANIFEST.checks).filter((id) => !coveredChecks.has(id));
  if (missingChecks.length > 0) {
    throw new Error(`checks reachable in neither scenario plan: ${missingChecks.join(', ')}`);
  }
  const missingGates = Object.keys(GATE_MANIFEST.gates).filter((id) => !coveredGates.has(id));
  if (missingGates.length > 0) {
    throw new Error(`gates bound to no scenario: ${missingGates.join(', ')}`);
  }
  for (const [id, check] of Object.entries(GATE_MANIFEST.checks)) {
    if (!Array.isArray(check.modes) || check.modes.length === 0) {
      throw new Error(`check ${id} declares no modes`);
    }
  }
});

it('AC-GATEMANIFEST-04: a runner that returns no result becomes ERROR, never PASS', async () => {
  const { buildCheckPlan, executeCheckPlan } = require(path.join(REPO_ROOT, 'src/npm-package/lib/check-orchestrator.js'));
  const catalog = { 'stub-check': { modes: ['full'] } };
  const plan = buildCheckPlan({ scenario: 'all', catalog });
  const execution = await executeCheckPlan(plan, async () => undefined);
  const result = execution.results['stub-check/full'];
  if (!result || result.status !== 'error') {
    throw new Error(`missing runner result must become error, got ${JSON.stringify(result)}`);
  }
});
