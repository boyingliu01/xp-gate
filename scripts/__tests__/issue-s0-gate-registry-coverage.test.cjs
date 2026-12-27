#!/usr/bin/env node
/**
 * @test REQ-S0 A gate that runs must be a gate the registry can name.
 *
 * @intent Measured on 2026-12-15 against the unmodified tree:
 *
 *             gate-registry.sh (21): 0..13, 12b, 12c, M, ML, UI, MW, S
 *             gate-runner.js   (19): 0..13, 12b, 12c, python-health, test-layers, pbt
 *             pre-push drives      : MP, T, M, MW, ML, UI, S
 *             missing from registry: MP, T
 *             CLI ids not registered: python-health, test-layers, pbt
 *
 *         Two gates the push path ACTUALLY runs had no row in either table, and three
 *         gates the CLI exposes existed only in gate-runner.js. Gate T is the full
 *         regression suite plus the coverage floor — it decides whether a push may
 *         proceed — and no registry-reading tool could name it.
 *
 *         Two corrections worth recording, because earlier drafts of this file got
 *         both wrong:
 *
 *         1. `GATE_DELPHI_STATUS` is NOT a seventh gate. pre-push never names `DELPHI`
 *            as a gate id; the variable is Gate MW's historical name for its own
 *            status (see the comment in pre-push above its assignment). A parser keyed
 *            only on `GATE_<X>_STATUS` invents a gate that does not exist.
 *         2. `runnerRegistry[String(row.number)]` DOES resolve the CLI gates: the
 *            runner's keys are literally 'python-health'/'test-layers'/'pbt', so the
 *            string form matches exactly.
 *
 *         The drive-set predicate is structural, not prose: pre-push's journal rows
 *         have the shape `{'id': '<X>', 'name': ...}`, and reading ids from that shape
 *         excludes MW's DELPHI variable without a name denylist.
 *
 * @covers AC-S0-01, AC-S0-02, AC-S0-03, AC-S0-04, AC-S0-05, AC-S0-06, AC-S0-07, AC-S0-08, AC-S0-09, AC-S0-10, AC-S0-11
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test: nodeTest } = require('node:test');

// Runs under BOTH runners: Gate 5 collects scripts/__tests__/*.cjs with vitest
// (describe/it are globals there), while `node --test` is the local repro.
const it = typeof globalThis.it === 'function' ? globalThis.it : nodeTest;

const REPO_ROOT = path.join(__dirname, '..', '..');
const PRE_PUSH = path.join(REPO_ROOT, 'githooks', 'pre-push');
const BASELINE = path.join(__dirname, 'fixtures', 'prepush-driven-gates.baseline.json');

/**
 * Registry rows, through the product's own parser.
 *
 * Deliberately NOT a regex here: `gate-identity.parseRegistry` is the single reader of
 * this file, it already enforces the closed hook enum, and a second reader in a test is
 * a second implementation that can disagree with the one the CLI uses.
 */
function registryRows() {
  const identity = require(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-identity.js'));
  return identity.parseRegistry(identity.loadRegistry().text);
}

/** Gate ids the CLI exposes (`getAllGates()` is what `xp-gate gate-list` reads). */
function cliGateIds() {
  const { getAllGates } = require(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-runner.js'));
  return getAllGates().map((g) => g.id);
}

/**
 * Gate ids pre-push actually drives.
 *
 * The predicate is pre-push's own journal shape `{'id': '<X>', 'name': ...}`. Keying on
 * `GATE_<X>_STATUS` instead would count `DELPHI`, which is Gate MW's status variable
 * rather than a gate.
 */
function prepushDrivenIds() {
  // S6: the pre-push hook is a thin launcher; the push-only gates live as
  // gate entries (githooks/gate-entries/gate-<KEY>-entry.sh, `gate_<KEY>_run`).
  // The driven set is the entries' ids — the same set the report rows used to
  // name.
  const entriesDir = path.join(REPO_ROOT, 'githooks', 'gate-entries');
  let names;
  try {
    names = fs.readdirSync(entriesDir);
  } catch (err) {
    throw new Error(`cannot read ${entriesDir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const ids = names
    .map((n) => /^gate-([A-Z]+)-entry\.sh$/.exec(n))
    .filter(Boolean)
    .map((m) => m[1]);
  return [...new Set(ids)];
}

/** Ids in `needles` absent from `haystack`, sorted. */
const missingFrom = (haystack, needles) => needles.filter((id) => !haystack.includes(id)).sort();

it('AC-S0-01: the two pre-push gates that existed nowhere are registered', () => {
  const ids = registryRows().map((r) => r.number);
  const missing = missingFrom(ids, ['MP', 'T']);
  if (missing.length > 0) {
    throw new Error(`pre-push drives ${missing.join(', ')} but the registry cannot name them.`);
  }
})

it('AC-S0-02: the three CLI-only gates are registered', () => {
  const missing = missingFrom(registryRows().map((r) => r.number), ['python-health', 'test-layers', 'pbt']);
  if (missing.length > 0) {
    throw new Error(`gate-runner.js exposes ${missing.join(', ')} but the registry omits them.`);
  }
})

it('AC-S0-03: the registry covers every gate the CLI exposes', () => {
  // Reverse judgement: the five gaps above are today's. This is what fails when the
  // NEXT gate is added to one table only.
  const missing = missingFrom(registryRows().map((r) => r.number), cliGateIds());
  if (missing.length > 0) {
    throw new Error(`gate-runner.js exposes ${missing.join(', ')} with no registry row.`);
  }
})

it('AC-S0-04: the registry covers every gate pre-push drives', () => {
  const driven = prepushDrivenIds();
  // Anti-vacuity: an empty parse would satisfy the assertion below trivially.
  if (driven.length < 5) throw new Error(`parsed only ${driven.length} driven gates; the predicate is broken`);
  const missing = missingFrom(registryRows().map((r) => r.number), driven);
  if (missing.length > 0) {
    throw new Error(`pre-push drives ${missing.join(', ')} with no registry row.`);
  }
})

it('AC-S0-05: every row declares a hook the parser accepts', () => {
  // `parseRegistry` throws on an unknown hook, so reaching here proves the closed set
  // covers every row. Asserted explicitly so a future loosening of that set is visible
  // in this file rather than only where it is defined.
  const hooks = new Set(registryRows().map((r) => r.hook));
  for (const hook of hooks) {
    if (!['pre-commit', 'pre-push', 'cli'].includes(hook)) throw new Error(`unexpected hook value: ${hook}`);
  }
})

it('AC-S0-06: the registry covers the union of what runs on push and what the CLI exposes', () => {
  const ids = registryRows().map((r) => r.number);
  const union = [...new Set([...prepushDrivenIds(), ...cliGateIds()])];
  const missing = missingFrom(ids, union);
  if (missing.length > 0) throw new Error(`gates exist that the registry cannot name: ${missing.join(', ')}`);
})

it('AC-S0-07: registering gates did not change which gates pre-push drives', () => {
  // The registry's header states its job is identity bookkeeping only (#769):
  // registering a gate must not turn it on, nor let one slip out of the drive set.
  const live = prepushDrivenIds().sort();
  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).driven.slice().sort();
  if (JSON.stringify(live) !== JSON.stringify(baseline)) {
    throw new Error(
      `pre-push now drives [${live.join(',')}] but the recorded baseline is [${baseline.join(',')}]. `
        + 'If the drive set changed on purpose, update the fixture in the same commit.',
    );
  }
})

it('AC-S0-08: DELPHI is not a gate (reverse judgement on the predicate)', () => {
  // MW's status variable is named GATE_DELPHI_STATUS, which a `GATE_<X>_STATUS` parser
  // reads as a gate called DELPHI. Assert the variable still exists (so this test is
  // describing reality) and that the predicate does not report it.
  const mwEntry = path.join(REPO_ROOT, 'githooks', 'gate-entries', 'gate-MW-entry.sh');
  const text = fs.readFileSync(PRE_PUSH, 'utf8') + fs.readFileSync(mwEntry, 'utf8');
  if (!text.includes('GATE_DELPHI_STATUS')) {
    throw new Error('GATE_DELPHI_STATUS is gone from pre-push; this exclusion no longer describes reality');
  }
  if (prepushDrivenIds().includes('DELPHI')) {
    throw new Error('the predicate reports DELPHI as a driven gate; it is MW\'s status variable');
  }
})

it('AC-S0-09: the CLI-only gates are reported RUNNABLE with no caveat', () => {
  // They have a subcommand and an entry in gate-runner.js, so `cli` must NOT degrade
  // them to unreachable; that enum exists for a declared-but-unwired gate.
  const { capabilityMatrix } = require(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-capability.js'));
  const matrix = capabilityMatrix();
  for (const id of ['python-health', 'test-layers', 'pbt']) {
    const gate = matrix.gates.find((g) => g.gate === id);
    if (!gate) throw new Error(`${id} missing from the capability matrix`);
    if (gate.capability !== 'runnable') throw new Error(`${id} is '${gate.capability}', expected 'runnable'`);
    if (gate.reason !== null) throw new Error(`${id} carries a caveat: ${gate.reason}`);
  }
})

it('AC-S0-10: the pre-push gates are reported push-only', () => {
  // MP and T have no `xp-gate` subcommand (gate-runner.js has no entry for them), so
  // they belong to the pre-push branch and must read push-only rather than runnable.
  const { capabilityMatrix } = require(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-capability.js'));
  const matrix = capabilityMatrix();
  for (const id of ['MP', 'T']) {
    const gate = matrix.gates.find((g) => g.gate === id);
    if (!gate) throw new Error(`${id} missing from the capability matrix`);
    if (gate.capability !== 'push-only') throw new Error(`${id} is '${gate.capability}', expected 'push-only'`);
  }
})

it('AC-S0-11: the three registry copies are byte-identical', () => {
  // gate-identity throws on a copy disagreement, but it only does so when something
  // LOADS the registry. This assertion fails at test time, before a consumer hits it.
  const copies = [
    path.join(REPO_ROOT, 'githooks', 'gate-registry.sh'),
    path.join(REPO_ROOT, 'src', 'npm-package', 'gate-registry.sh'),
    path.join(REPO_ROOT, 'src', 'npm-package', 'hooks', 'gate-registry.sh'),
  ];
  const contents = copies.map((p) => fs.readFileSync(p));
  for (let i = 1; i < contents.length; i += 1) {
    if (!contents[0].equals(contents[i])) throw new Error(`${copies[i]} differs from ${copies[0]}`);
  }
})
