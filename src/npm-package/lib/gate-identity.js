/**
 * Gate identity: the ONE place that turns `githooks/gate-registry.sh` into data.
 *
 * Why this file exists
 * --------------------
 * A gate has two properties: a NAME (`sast`, `build-integrity` — its identity,
 * stable) and a NUMBER (9, 10 — a display position, movable). Four surfaces
 * used to each declare "number -> name". Three agreed; `gate-coverage.js` alone
 * was inverted, and it carried a swap table whose comment claimed the artifact
 * producer numbers them the other way round. That claim was false — the
 * producer emits `gate9_build_integrity` and `gate10_sast`, exactly like the
 * registry. The swap table encoded an inversion that never existed, and its
 * presence made the defect read as intentional design (#738).
 *
 * Deleting that table is not a fix on its own: it removes today's copy without
 * removing the act of copying. So every consumer DERIVES from the registry, and
 * `scripts/__tests__/gate-identity-cross-surface.test.cjs` compares the
 * surfaces so a fresh copy fails a test instead of misleading a reader.
 *
 * The registry is a shell file because it must be `source`-able by
 * pre-commit/pre-push with no Node dependency. This module is the thin Node
 * reader; it does not add a build step.
 *
 * @see docs/plans/2026-11-10-gate-identity-single-source.md
 */
'use strict';

/** Registry row shapes: legacy rows had 4 fields, current rows add `hook`. */
const LEGACY_ROW_FIELD_COUNT = 4;
const ROW_FIELD_COUNT = 5;

const fs = require('node:fs');
const path = require('node:path');
const { GATE_MANIFEST } = require('./gate-manifest.js');

const REGISTRY_FILENAME = 'gate-registry.sh';
/**
 * The hook values a registry row may declare.
 *
 * `cli` was added for the three gates that are reachable ONLY through an `xp-gate`
 * subcommand (python-health, test-layers, pbt). They had no registry row at all
 * before #S0, so the closed set never had to describe them; before that they existed
 * only in gate-runner.js's GATE_REGISTRY, which the hook-side tools cannot read.
 *
 * The set is closed ON PURPOSE -- a typo'd hook value must fail loudly rather than
 * produce a row no consumer handles -- so a new value has to be added here, together
 * with the consumer that understands it (`deriveCapability` in gate-capability.js).
 */
const HOOKS_OF_RECORD = new Set(['pre-commit', 'pre-push', 'cli']);

/**
 * Report key overrides for rows whose historical artifact key is not derivable
 * from `gate{number}_{name}`.
 *
 * Exactly one entry today. This is deliberately NOT a second table of all
 * fourteen rows: the rule derives by default, and only genuine deviations are
 * written down, so the deviation set is enumerable and reviewable.
 *
 * The override is READ FROM `GATE_REPORT_KEY_OVERRIDES` in the registry file,
 * never restated here. An earlier revision of this module exported a hardcoded
 * `Map([['code-quality', 'gate1_static_analysis']])` as a fallback -- which is
 * precisely the defect this module exists to remove: a second declaration of a
 * gate fact, sitting outside the row it modifies, able to drift silently. There
 * is no fallback now: if the registry lacks the block, the override set is
 * EMPTY, and a report-key mismatch becomes a visible cross-surface violation
 * instead of being papered over by a JS copy nobody updates.
 *
 * `EMPTY_OVERRIDES` is not a declaration of any gate; it is the honest answer
 * "the registry lists no deviations".
 */
const EMPTY_OVERRIDES = new Map();

/**
 * Whether a directory child is a DSH worktree root (`.agents/worktrees`).
 *
 * `.agents/` also holds tracked skills and other content, so it cannot be
 * skipped wholesale — only its `worktrees` child is another checkout's tree.
 * Detected by name rather than by git registration: an orphaned worktree
 * directory (its branch deleted, its `.git` file removed) is still another
 * checkout's files and must not be counted as a copy of this declaration.
 *
 * @param {string} dir absolute path of the parent directory being walked
 * @param {string} name the child directory name
 * @returns {boolean} true when the child is the DSH worktree root
 */
function isWorktreeChild(dir, name) {
  return path.basename(dir) === '.agents' && name === 'worktrees'
}

/**
 * Whether a directory entry is excluded from the registry-copy walk.
 *
 *  - `.git` holds no shipped copy; walking it only costs time.
 *  - `.worktrees` holds OTHER CHECKOUTS of this same repository: their registry
 *    files are another branch's, so counting them turns "is this checkout
 *    consistent" into "are all branches identical" and fails on every ordinary
 *    merge or feature branch.
 *  - `.agents/worktrees` is the DSH agent's equivalent of `.worktrees` — same
 *    "other checkout" reason, different path. `.agents/` itself is STILL
 *    walked: it also holds `.agents/skills` and tracked content that must stay
 *    discoverable.
 *  - `.agent-tmp` is gitignored scratch (the same tree the other guard tests
 *    skip): a copy left there is not a shipped mirror.
 *
 * node_modules is deliberately NOT excluded: a packaged copy there is a real
 * mirror, and hiding it would suppress a real disagreement.
 *
 * @param {string} dir absolute path of the parent being walked
 * @param {string} name directory entry name
 * @returns {boolean} true when the entry is skipped
 */
function isSkippedDir(dir, name) {
  if (name === '.git' || name === '.worktrees' || name === '.agent-tmp') return true
  return isWorktreeChild(dir, name)
}

/**
 * Find every copy of the registry, deterministically.
 *
 * The policy is stated over the SET of discovered copies, never over a pair
 * (design V8/V10). A pairwise rule lets an implementation stop at the first two
 * agreeing copies and walk past a third that differs — the same drift tolerance
 * this module exists to remove. Majority voting is explicitly banned for the
 * same reason.
 *
 * Discovery is an algorithm rather than a list: a fixed list of the three known
 * paths would pass a test that injects a divergent copy at a known location
 * while missing a fourth elsewhere.
 *
 * @param {string} repoRoot
 * @returns {string[]} absolute paths, sorted for reproducible failure output
 */
function discoverRegistryCopies(repoRoot) {
  const found = [];
  const seenRealPaths = new Set();

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory is not a copy
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (isSkippedDir(dir, entry.name)) continue;
        walk(full);
        continue;
      }
      if (entry.name !== REGISTRY_FILENAME) continue;
      let realPath = full;
      try {
        realPath = fs.realpathSync(full);
      } catch {
        /* keep the literal path */
      }
      // A symlink pair resolving to the same file is ONE copy, not a
      // disagreement with itself.
      if (seenRealPaths.has(realPath)) continue;
      seenRealPaths.add(realPath);
      found.push(full);
    }
  };

  walk(repoRoot);
  return found.sort();
}

/**
 * Resolve the registry to a single, agreed-upon content.
 *
 * Implements design V8/V12: the policy applies to the copies that exist. A
 * missing path is not a failure — an `xp-gate init` consumer legitimately has
 * only `hooks/gate-registry.sh` and no root copy. Only "no copies at all"
 * fails, because then no gate identity can be determined and guessing is worse
 * than stopping at the boundary where a corrupted install should stop.
 *
 * @param {string} [repoRoot]
 * @returns {{ path: string, copies: string[], text: string }}
 */
function loadRegistry(repoRoot = path.resolve(__dirname, '..', '..', '..')) {
  const copies = discoverRegistryCopies(repoRoot);
  if (copies.length === 0) {
    // Actionable on purpose. The most likely reader of this message is someone
    // whose consumer repo was installed by a package that predates the registry:
    // the gate still runs, but nothing can be looked up by name. Telling them
    // only "cannot be determined" leaves them to guess that an upgrade fixes it.
    throw new Error(
      `gate-identity: no ${REGISTRY_FILENAME} found under ${repoRoot}. `
        + 'Gate identity cannot be determined.\n'
        + `  Expected the registry shipped with the hooks (${REGISTRY_FILENAME} in githooks/).\n`
        + '  An installation predating it is missing. Fix: upgrade to a package that '
        + 'ships the registry and re-sync the hooks:\n'
        + '    npx @boyingliu01/xp-gate@latest doctor --sync-hooks',
    );
  }

  const contents = copies.map((copy) => ({ path: copy, text: fs.readFileSync(copy, 'utf8') }));
  const reference = contents[0];

  for (const candidate of contents.slice(1)) {
    if (candidate.text === reference.text) continue;
    const refLines = reference.text.split('\n');
    const candLines = candidate.text.split('\n');
    const limit = Math.max(refLines.length, candLines.length);
    let firstDiff = 1;
    for (let i = 0; i < limit; i++) {
      if (refLines[i] !== candLines[i]) {
        firstDiff = i + 1;
        break;
      }
    }
    throw new Error(
      'gate-identity: registry copies disagree. A copy disagreement IS the defect '
      + `this module exists to remove, so it is a hard failure rather than a silent pick.\n`
      + `  copies (sorted):\n${copies.map((copy) => `    ${copy}`).join('\n')}\n`
      + `  first difference: ${reference.path} vs ${candidate.path}, line ${firstDiff}\n`
      + `    ${JSON.stringify(refLines[firstDiff - 1] ?? '')} != ${JSON.stringify(candLines[firstDiff - 1] ?? '')}`,
    );
  }

  return { path: reference.path, copies, text: reference.text };
}

/**
 * Parse `GATE_REGISTRY_ROWS=( ... )` into row objects.
 *
 * Scoped to the array block: a "line starts with a quote" parser also matches
 * the quoted usage examples in the header comment, inventing rows that do not
 * exist. Lines outside the block must be blank or comments; anything else
 * throws, because a parser that silently skips is how a row vanishes from every
 * surface at once.
 *
 * @param {string} text
 * @returns {Array<{name: string, number: string, impl: string, blocks: string, hook: string}>}
 */
function parseRegistry(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^GATE_REGISTRY_ROWS=\($/.test(line.trim()));
  if (start === -1) throw new Error('gate-identity: GATE_REGISTRY_ROWS array not found');

  const rows = [];
  let closed = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === ')') {
      closed = true;
      break;
    }
    if (line === '' || line.startsWith('#')) continue;
    const match = line.match(/^"([^"]*)"$/);
    if (!match) throw new Error(`gate-identity: unparseable registry row at line ${i + 1}: ${line}`);
    const fields = match[1].split('|');
    // 4 fields = legacy row written before the `hook` column existed; it is a
    // pre-commit row by construction.
    if (fields.length !== LEGACY_ROW_FIELD_COUNT && fields.length !== ROW_FIELD_COUNT) {
      throw new Error(`gate-identity: registry row must have 4 or 5 fields, got ${fields.length}: ${line}`);
    }
    const [name, number, impl, blocks, hook = 'pre-commit'] = fields;
    if (blocks !== 'YES' && blocks !== 'NO') {
      throw new Error(`gate-identity: blocks must be YES or NO, got "${blocks}": ${line}`);
    }
    if (!HOOKS_OF_RECORD.has(hook)) {
      throw new Error(`gate-identity: hook must be one of ${[...HOOKS_OF_RECORD].join('|')}, got "${hook}": ${line}`);
    }
    rows.push({ name, number, impl, blocks, hook });
  }
  if (!closed) throw new Error('gate-identity: GATE_REGISTRY_ROWS array was not closed with ")"');

  const numbers = rows.map((row) => row.number);
  if (new Set(numbers).size !== numbers.length) throw new Error('gate-identity: duplicate gate numbers in registry');
  const names = rows.map((row) => row.name);
  if (new Set(names).size !== names.length) throw new Error('gate-identity: duplicate gate names in registry');

  return rows;
}

/**
 * The scenario-scope values a gate may declare, one per scenario.
 *
 *   diff  scans the change set
 *   all   scans the whole tree
 *   n/a   the scenario has no input this gate can use (it inspects a STAGED diff)
 *   none  the gate does not run at all in this scenario
 *
 * `n/a` and `none` are different answers, which is why both exist: a gate that cannot
 * apply in a full run (file hygiene needs a staged diff) still RUNS and says so, while
 * a pre-push gate simply does not participate in a commit. Collapsing them would put
 * "ran and had nothing to use" and "did not run" in one bucket -- the distinction the
 * verdict vocabulary exists to keep.
 */
// The full scenario runs every gate at `all` scope: the refactor removed the
// `--allow-exec` opt-in, so `all *` (whole tree but execution-gated) has no
// separate meaning and is normalised to `all`.
const SCOPES_OF_RECORD = new Set(['diff', 'all', 'n/a', 'none']);

/** The scenarios every gate must answer for. */
const SCENARIOS_OF_RECORD = ['commit', 'push', 'full'];

/**
 * Parse the `GATE_SCOPES` side block.
 *
 * ## Why a side block and not a sixth column
 *
 * Measured: `parseRegistry` rejects any row that is not 4 or 5 fields, and the registry
 * header states the 5-field shape is deliberate -- "the `hook` field is LAST so a
 * 4-field reader (any consumer installed from an older package) keeps working".
 * Appending a column would break every installed reader. A side block carries the same
 * information in the same file without touching the row shape, exactly as
 * `GATE_REPORT_KEY_OVERRIDES` already does.
 *
 * ## Why a missing declaration is an error, not a default
 *
 * A guessed scope is indistinguishable from a measured one, and the guess would be
 * wrong in the flattering direction -- "we scanned everything" where nothing was
 * scanned. Fail-closed, and the message names the gate so it is fixable.
 *
 * @param {string} text registry file contents
 * @returns {Map<string, {commit: string, push: string, full: string}>} gate id -> scopes
 */
function parseGateScopes(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^(?:export\s+)?GATE_SCOPES=\($/.test(line.trim()));
  if (start === -1) {
    throw new Error('gate-identity: GATE_SCOPES block not found; every scenario scope must be declared');
  }

  const declared = new Map();
  let closed = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === ')') {
      closed = true;
      break;
    }
    if (line === '' || line.startsWith('#')) continue;
    const match = line.match(/^"([^"]*)"$/);
    if (!match) throw new Error(`gate-identity: unparseable GATE_SCOPES row at line ${i + 1}: ${line}`);
    const fields = match[1].split('|');
    if (fields.length !== LEGACY_ROW_FIELD_COUNT) {
      throw new Error(
        `gate-identity: GATE_SCOPES row must be "id|commit|push|full", got ${fields.length} field(s): ${line}`,
      );
    }
    const [id, ...values] = fields;
    for (const value of values) {
      if (!SCOPES_OF_RECORD.has(value)) {
        throw new Error(`gate-identity: unknown scope "${value}" for ${id}; allowed: ${[...SCOPES_OF_RECORD].join('|')}`);
      }
    }
    const [commit, push, full] = values;
    declared.set(id, { commit, push, full });
  }
  if (!closed) throw new Error('gate-identity: GATE_SCOPES block is never closed with `)`');
  return declared;
}

/**
 * Every registry row must declare its three scopes, and nothing else may be declared.
 *
 * Kept separate from `parseGateScopes` so the parser stays a parser: this is the
 * cross-check between two blocks of one file, and it is the check that makes the table
 * trustworthy rather than merely present.
 *
 * @param {string} text registry file contents
 * @returns {Map<string, {commit: string, push: string, full: string}>}
 */
function loadGateScopes(text) {
  const declared = parseGateScopes(text);
  const rows = parseRegistry(text);
  const rowIds = new Set(rows.map((r) => r.number));

  const missing = rows.filter((r) => !declared.has(r.number)).map((r) => r.number);
  if (missing.length > 0) {
    throw new Error(`gate-identity: registry rows with no scope declaration: ${missing.join(', ')}`);
  }
  const orphans = [...declared.keys()].filter((id) => !rowIds.has(id));
  if (orphans.length > 0) {
    throw new Error(`gate-identity: GATE_SCOPES names gates not in the registry: ${orphans.join(', ')}`);
  }
  return declared;
}

/**
 * Parse `GATE_REPORT_KEY_OVERRIDES` if the registry declares it.
 * Absent means "the default derivation covers everything", which today is
 * almost true: exactly one row deviates.
 *
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseReportKeyOverrides(text) {
  const lines = text.split('\n');
  // `export` is optional: the shell side marks the array exported so shellcheck
  // accepts it, but a registry without that prefix must still parse. Anchoring on
  // the bare assignment is what let the `export` keyword silently DISABLE this
  // override during this sprint -- the set came back EMPTY and `code-quality`
  // would have emitted the wrong report key with no error anywhere.
  const start = lines.findIndex((line) => /^(?:export\s+)?GATE_REPORT_KEY_OVERRIDES=\($/.test(line.trim()));
  if (start === -1) return new Map(EMPTY_OVERRIDES);

  const overrides = new Map();
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === ')') break;
    if (line === '' || line.startsWith('#')) continue;
    const match = line.match(/^"([^"|]+)\|([^"|]+)"$/);
    if (!match) throw new Error(`gate-identity: unparseable GATE_REPORT_KEY_OVERRIDES row: ${line}`);
    overrides.set(match[1], match[2]);
  }
  return overrides;
}

/**
 * The artifact report key for a row.
 *
 * Override is applied HERE, at emission time, and never inside a comparison:
 * an override that voted on equality would mask a real registry/artifact
 * mismatch — the original inversion wearing a different hat (design V11).
 *
 * @param {{name: string, number: string}} row
 * @param {Map<string, string>} [overrides]
 * @returns {string}
 */
function reportKey(row, overrides = EMPTY_OVERRIDES) {
  const override = overrides.get(row.name);
  if (override) return override;
  return `gate${row.number}_${row.name.replace(/-/g, '_')}`;
}

/**
 * G-* report-key aliases for a registry row (design §4.3 migration window):
 * raw `G-BUILD` and normalized `G_BUILD`. Empty when no manifest row matches.
 * @param {{name: string, number: string}} row
 * @returns {string[]}
 */
function reportKeyAliases(row) {
  const rowDef = GATE_MANIFEST.legacy.registryRows.find(
    (candidate) => candidate.name === row.name && String(candidate.number) === String(row.number),
  );
  if (!rowDef) return [];
  const aliases = [];
  for (const gateId of rowDef.gates || []) {
    if (typeof gateId !== 'string' || !gateId.startsWith('G-')) continue;
    aliases.push(gateId);
    aliases.push(gateId.replace(/-/g, '_'));
  }
  return [...new Set(aliases)];
}

/**
 * Dual-read a gate artifact entry: legacy report key first, then G-* aliases.
 * @param {object} gates
 * @param {{name: string, number: string}} row
 * @param {Map<string,string>} [overrides]
 * @returns {object|undefined}
 */
function readReportEntry(gates, row, overrides = EMPTY_OVERRIDES) {
  if (!gates || typeof gates !== 'object') return undefined;
  // G-* keys are canonical (reportVersion 3.0); legacy keys remain readable
  // for v2.0 artifacts and as a fallback for older writers.
  const keys = [...reportKeyAliases(row), reportKey(row, overrides)];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(gates, key)) return gates[key];
  }
  return undefined;
}

/**
 * Build gate-coverage's table from registry rows — replacing the literal array
 * that carried the inversion.
 *
 * @param {Array<object>} rows
 * @param {Map<string, string>} [overrides]
 */
function deriveGateTable(rows, overrides = EMPTY_OVERRIDES) {
  return rows.map((row) => ({
    // `gate` is numeric for pre-commit gates (0..13) — existing consumers
    // compare it with numbers (`r.gate === 0`, `row.gate === BOY_SCOUT_GATE`).
    // Pre-push numbers are strings (M, M2, ML, UI, MW, S) and stay strings:
    // NaN is not a number anyone can reason about, and `parseInt('M2')` would
    // silently become NaN and match nothing.
    gate: /^\d+$/.test(row.number) ? Number(row.number) : row.number,
    number: row.number,
    name: row.name,
    slug: row.name,
    impl: row.impl,
    blocks: row.blocks === 'YES',
    hook: row.hook,
    reportKey: reportKey(row, overrides),
  }));
}

/**
 * Compare surfaces against the registry. PURE — the caller injects them.
 *
 * Injection is what makes AC-GATEID-002-04 checkable: a test feeds a row array
 * where gate 9's name has been flipped to `sast` and asserts a violation comes
 * back. Mutating the real registry file inside a test would pollute the worktree
 * and could not run under parallel CI.
 *
 * Comparison is on the registry SLUG and NUMBER. Report keys are deliberately
 * not compared, because that is where the one legitimate historical override
 * lives and an override must never excuse a mismatch.
 *
 * @param {Array<object>} registryRows
 * @param {Object<string, Map<string, string>>} surfaces  hook/name -> (number -> name)
 * @returns {Array<{number: string, surface: string, expected: string, actual: string}>}
 */
function checkCrossSurface(registryRows, surfaces = {}) {
  const violations = [];
  for (const [surfaceName, byNumber] of Object.entries(surfaces)) {
    if (!byNumber || typeof byNumber.get !== 'function') continue;
    for (const row of registryRows) {
      const actual = byNumber.get(row.number);
      if (actual === undefined) {
        violations.push({ number: row.number, surface: surfaceName, expected: row.name, actual: '<missing>' });
        continue;
      }
      if (actual !== row.name) {
        violations.push({ number: row.number, surface: surfaceName, expected: row.name, actual });
      }
    }
  }
  return violations;
}

module.exports = {
  REGISTRY_FILENAME,
  HOOKS_OF_RECORD,
  EMPTY_OVERRIDES,
  discoverRegistryCopies,
  loadRegistry,
  parseRegistry,
  parseReportKeyOverrides,
  parseGateScopes,
  loadGateScopes,
  SCOPES_OF_RECORD,
  SCENARIOS_OF_RECORD,
  reportKey,
  reportKeyAliases,
  readReportEntry,
  deriveGateTable,
  checkCrossSurface,
};
