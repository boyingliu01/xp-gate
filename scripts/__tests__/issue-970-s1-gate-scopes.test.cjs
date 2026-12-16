#!/usr/bin/env node
/**
 * @test REQ-970-S1 A gate's scope in each of the three scenarios is data in the registry.
 *
 * @intent The three-scenario model asks one question per gate: how much does it scan on
 *         commit, on push, and in a full run? Today each gate answers that in its own
 *         code -- Gate 3 and Gate 8 read `GATE_SCOPE`, Gate T hardcodes `all`, Gate M
 *         hardcodes the change set -- so the answer cannot be reviewed in one place and
 *         cannot be compared across gates.
 *
 *         This slice adds the answer as DATA and nothing else: no gate reads it yet, so
 *         nothing about execution changes. The value of landing it alone is that the
 *         table can be reviewed against the code that currently decides, before anything
 *         depends on it.
 *
 *         Storage is a side block (`GATE_SCOPES`), NOT a sixth column. Measured:
 *         `parseRegistry` rejects any row that is not 4 or 5 fields, and the registry
 *         header states the 5-field shape is deliberate ("the `hook` field is LAST so a
 *         4-field reader ... keeps working"). A sixth column would break every installed
 *         reader. `GATE_REPORT_KEY_OVERRIDES` is the existing precedent for carrying
 *         per-gate metadata in the same file without touching the row shape.
 *
 * @covers AC-S1-01, AC-S1-02, AC-S1-03, AC-S1-04, AC-S1-05, AC-S1-06
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test: nodeTest } = require('node:test');

// Runs under BOTH runners: Gate 5 collects scripts/__tests__/*.cjs with vitest
// (describe/it are globals there), while `node --test` is the local repro.
const it = typeof globalThis.it === 'function' ? globalThis.it : nodeTest;

const REPO_ROOT = path.join(__dirname, '..', '..');
const IDENTITY = path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-identity.js');

/**
 * How many rows `githooks/gate-registry.sh` declares.
 *
 * Named because the number is a FACT ABOUT THE REGISTRY, not a choice this test
 * makes: 26 gates are registered, and a case that counts them has to say which
 * count it expects. A bare 26 reads as an arbitrary literal.
 */
const REGISTRY_ROW_COUNT = 26;

/** The closed set of scenario-scope values. A gate declares one per scenario. */
// `all *` joined the set in S4: whole tree, but only when the caller asked with
// --allow-exec. Five gates execute the project's own code, and "read every file" is
// a smaller commitment than "run this repository's test suite".
const SCOPES = ['diff', 'all', 'all *', 'n/a', 'none'];

/** Load the module fresh so a missing export surfaces here, not in a consumer. */
function identity() {
  return require(IDENTITY);
}

/** Registry rows, through the product's own parser. */
function registryRows() {
  const m = identity();
  return m.parseRegistry(m.loadRegistry().text);
}

/**
 * The declared scope table.
 *
 * `parseGateScopes` is expected to return a Map of gate id -> {commit, push, full}.
 * Keyed by the row's `number` field, because that is the identifier every other
 * consumer uses (`gate-capability`, `gate-coverage`, the report keys).
 */
function scopes() {
  const m = identity();
  if (typeof m.parseGateScopes !== 'function') {
    throw new Error('gate-identity does not export parseGateScopes; the side block has no reader');
  }
  return m.parseGateScopes(m.loadRegistry().text);
}

it('AC-S1-01: the registry declares a GATE_SCOPES side block, AFTER the rows and closed', () => {
  // Position and closure are part of the contract, not cosmetic: a block placed above
  // GATE_REGISTRY_ROWS would be read by nothing (every parser anchors on the rows
  // first), and an unclosed block swallows the rest of the file.
  const text = fs.readFileSync(path.join(REPO_ROOT, 'githooks', 'gate-registry.sh'), 'utf8');
  const blockAt = text.search(/^export GATE_SCOPES=\($/m);
  if (blockAt < 0) throw new Error('githooks/gate-registry.sh declares no `export GATE_SCOPES=(` block');
  const rowsAt = text.search(/^GATE_REGISTRY_ROWS=\($/m);
  if (rowsAt < 0) throw new Error('GATE_REGISTRY_ROWS block not found; the registry is malformed');
  if (blockAt < rowsAt) throw new Error('GATE_SCOPES is declared BEFORE GATE_REGISTRY_ROWS; parsers anchor on the rows first');
  const tail = text.slice(blockAt);
  if (!/^\s*\)\s*$/m.test(tail)) throw new Error('GATE_SCOPES block is never closed with `)`');
})

it('AC-S1-02: the side block does not disturb the row contract, and a 4-field reader still works', () => {
  // Reverse judgement, and the reason a sixth column was rejected. Two halves:
  //  (a) every current row still parses, with an exact count so silent row loss fails;
  //  (b) a 4-field row -- what an older package ships -- still parses to the documented
  //      default (`hook = 'pre-commit'`). Without (b) this test would prove only that
  //      TODAY's file parses, not that the shape stayed backward compatible.
  const rows = registryRows();
  if (rows.length !== REGISTRY_ROW_COUNT) {
    throw new Error(`expected ${REGISTRY_ROW_COUNT} registry rows, parsed ${rows.length}`);
  }
  const bad = rows.filter((r) => typeof r.hook !== 'string' || r.hook === '');
  if (bad.length > 0) throw new Error(`rows lost their hook field: ${bad.map((r) => r.number).join(', ')}`);

  const m = identity();
  const legacy = m.parseRegistry([
    'GATE_REGISTRY_ROWS=(',
    '  "sast|10|gate-10.sh|YES"',
    ')',
  ].join('\n'));
  if (legacy.length !== 1 || legacy[0].hook !== 'pre-commit') {
    throw new Error('a 4-field row no longer parses to hook=pre-commit; old readers are broken');
  }
})

it('AC-S1-03: every registry row declares a scope for all three scenarios', () => {
  const declared = scopes();
  const rows = registryRows();
  const missing = [];
  for (const row of rows) {
    const entry = declared.get(row.number);
    if (!entry) {
      missing.push(row.number);
      continue;
    }
    for (const scenario of ['commit', 'push', 'full']) {
      // Presence is not enough: `commit:` with an empty value would satisfy a key
      // check while declaring nothing.
      const value = entry[scenario];
      if (typeof value !== 'string' || value === '') missing.push(`${row.number}.${scenario}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`rows without a declared scope: ${missing.join(', ')}`);
  }
})

it('AC-S1-04: every declared scope is one of the closed set', () => {
  const bad = [];
  for (const [id, entry] of scopes()) {
    for (const scenario of ['commit', 'push', 'full']) {
      const value = entry[scenario];
      if (!SCOPES.includes(value)) bad.push(`${id}.${scenario}=${value}`);
    }
  }
  if (bad.length > 0) {
    throw new Error(`scope values outside {${SCOPES.join('|')}}: ${bad.join(', ')}`);
  }
})

it('AC-S1-05: a row with no declared scope makes loading FAIL rather than guess', () => {
  // Single deterministic behaviour, chosen over "warn or default": a guessed scope is
  // indistinguishable from a measured one, and the guess would be wrong in the
  // direction of "we scanned everything" exactly where nothing was scanned.
  const m = identity();
  const text = [
    'GATE_REGISTRY_ROWS=(',
    '  "sast|10|gate-10.sh|YES|pre-commit"',
    ')',
    'export GATE_SCOPES=(',
    ')',
  ].join('\n');
  // Completeness is `loadGateScopes`' job (parse vs validate are separate on purpose:
  // a parser that also cross-checks cannot be reused to read a partial fixture).
  let threw = false;
  try {
    m.loadGateScopes(text);
  } catch {
    threw = true;
  }
  if (!threw) throw new Error('a row with no scope was accepted silently; loading must fail');

  // A PARTIAL declaration must also fail. "No silent default" that only covers the
  // entirely-absent block would let `"sast|...|diff,diff"` (two of three scenarios)
  // through with the third silently defaulted.
  const partial = [
    'GATE_REGISTRY_ROWS=(',
    '  "sast|10|gate-10.sh|YES|pre-commit"',
    ')',
    'export GATE_SCOPES=(',
    '  "sast|diff|diff"',
    ')',
  ].join('\n');
  threw = false;
  try {
    m.loadGateScopes(partial);
  } catch {
    threw = true;
  }
  if (!threw) throw new Error('a row declaring only some scenarios was accepted; loading must fail');
})

it('AC-S1-06: the declared scopes match what the code does TODAY', () => {
  // The load-bearing assertion of this slice. The table is a claim about current
  // behaviour, so it is pinned against the places that decide it now:
  //   - Gate T (pre-push) runs the full suite + coverage floor  -> push: all
  //   - Gate M (pre-push) reviews only changed files            -> push: diff
  //   - Gate 5 (commit) deliberately does NOT instrument          -> commit: diff
  //   - Gate 12 / 12b / 12c inspect the STAGED diff              -> full: n/a
  const declared = scopes();
  const expectations = [
    // Pre-push gates scan everything on push, and are irrelevant at commit time.
    ['T', 'push', 'all'],
    ['M', 'push', 'diff'],
    ['MP', 'push', 'diff'],
    ['T', 'commit', 'none'],
    ['M', 'commit', 'none'],
    ['MP', 'commit', 'none'],
    // Gate 5 at commit: the suite runs, coverage is deliberately NOT instrumented
    // (#907) -- the floor is Gate T's job at push. `diff` here means "scans the change
    // set", which is what smart selection does.
    ['5', 'commit', 'diff'],
    // Gates that inspect the STAGED diff have no full-tree meaning.
    ['12', 'full', 'n/a'],
    ['12b', 'full', 'n/a'],
    ['12c', 'full', 'n/a'],
    // CLI-only gates never run from a hook at all.
    ['python-health', 'commit', 'none'],
    ['python-health', 'push', 'none'],
    ['pbt', 'commit', 'none'],
  ];
  const wrong = [];
  for (const [id, scenario, expected] of expectations) {
    const entry = declared.get(id);
    const actual = entry ? entry[scenario] : '<row missing>';
    if (actual !== expected) wrong.push(`${id}.${scenario}=${actual} (expected ${expected})`);
  }
  if (wrong.length > 0) throw new Error(`declared scopes disagree with the code: ${wrong.join('; ')}`);
})

it('AC-S1-07: nothing READS the scope table yet (S1 changes no behaviour)', () => {
  // S1's defining promise, and the one the review found unasserted: the table lands as
  // data, no gate consumes it, so every gate keeps making its own decision exactly as
  // before. Without this assertion "registered but inert" is a claim, not a fact -- and
  // when S3 wires it up, the deliberate change to this test is the record that
  // consumption arrived.
  const hits = [];
  const roots = [
    path.join(REPO_ROOT, 'githooks'),
    path.join(REPO_ROOT, 'src', 'npm-package', 'lib'),
    path.join(REPO_ROOT, 'src', 'gates'),
  ];
  const skip = new Set(['node_modules', '.git', '__tests__']);
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // A directory that cannot be read is not a finding about consumption: the
      // guard's question is "does anything read the scope table", and an
      // unreadable subtree says nothing either way. Skipping it keeps a
      // permission problem from being reported as a consumer.
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(sh|js|cjs|mjs|ts)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      // `loadGateScopes` is the S3 consumer path (check.js -> check --all). S1
      // guarded "no reader yet"; S3 is the intended consumption and this list
      // is the record that it arrived.
      if (/GATE_SCOPES|parseGateScopes|loadGateScopes/.test(text)) hits.push(path.relative(REPO_ROOT, full));
    }
  };
  for (const root of roots) if (fs.existsSync(root)) walk(root);
  // Two files legitimately mention the block: `gate-identity.js` defines the reader,
  // and `gate-registry.sh` DECLARES the data. check.js is the S3 consumer that
  // routes `check --all` through the scope table.
  const declarers = [path.join('lib', 'gate-identity.js'), path.join('githooks', 'gate-registry.sh')];
  const consumers = hits.filter((f) => !declarers.some((d) => f.endsWith(d)));
  const allowed = [path.join('npm-package', 'lib', 'check.js')];
  const unexpected = consumers.filter((f) => !allowed.some((a) => f.endsWith(a)));
  if (unexpected.length > 0) {
    throw new Error(
      `unexpected scope-table consumers: ${unexpected.join(', ')}. `
        + 'Only the S3 check --all router (check.js) may consume the scope table.',
    );
  }
  if (!consumers.some((f) => f.endsWith(path.join('npm-package', 'lib', 'check.js')))) {
    throw new Error('S3 consumer check.js no longer reads the scope table — the wiring was lost.');
  }
})

it('AC-S1-08: the scope table has no orphan keys (reverse judgement)', () => {
  // The forward direction is AC-S1-03 (every row has a scope). This is the other one:
  // a scope entry naming a gate that is not in the registry is a typo that would
  // otherwise pass every other assertion in this file.
  const rowIds = new Set(registryRows().map((r) => r.number));
  const orphans = [...scopes().keys()].filter((id) => !rowIds.has(id));
  if (orphans.length > 0) {
    throw new Error(`GATE_SCOPES names gates that are not in the registry: ${orphans.join(', ')}`);
  }
})
