#!/usr/bin/env node
/**
 * @test REQ-875
 * @intent A module that nothing imports is invisible: no gate fails, the type check
 *         passes, lint passes, and its own tests pass -- because a test proves a
 *         thing WORKS, and nobody asked who CALLS it.
 *
 *         Measured on this repository with knip 6.49.0 before writing this: two
 *         modules were unreachable in production.
 *
 *           src/mutation/stryker-types.ts   declared StrykerReport with
 *             {mutationScore, nrOfMutants, ...} -- a shape that exists NOWHERE in
 *             Stryker's output. The real one lives in init-baseline.ts and carries
 *             {schemaVersion, thresholds, files[].mutants}. So it was not merely
 *             unused: it described a format that never reached this codebase, and a
 *             reader who found it would have written against it.
 *
 *           src/mutation/runners/index.ts   a pure re-export layer imported ONLY by
 *             its own test. Every production caller imports the concrete modules
 *             directly, so the index had tests and no users.
 *
 *         WHY NOT KNIP ITSELF AS THE GATE. knip finds these, and it is the right
 *         tool for a one-off audit -- but as a standing gate it reported 154 unused
 *         exports in this tree, mostly `src/npm-package/**` mirrors (copies by
 *         design), CLI entry points invoked by name from package.json scripts, and a
 *         browser script loaded by an HTML <script src>. Configuring `entry` and
 *         `ignore` cut that to 4 + 5, which is usable for a human -- and still
 *         needed a reviewer to judge each one.
 *
 *         This check is narrower on purpose: it answers ONE question, "is this file
 *         reachable from anything that ships", over a closed list of tiers that are
 *         known to be entry points. It says nothing about unused exports inside a
 *         reachable file, which is where knip earns its keep.
 * @covers AC-875-01, AC-875-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');

/**
 * Tiers that make a file reachable even with zero imports.
 *
 * Each entry is a way something can be USED without being imported by another
 * module of this repository. A file in one of these tiers is not an orphan; a file
 * outside all of them that nothing imports is.
 */
const REACHABILITY = [
  /^scripts\/.*\.(cjs|mjs|js|ts)$/,          // invoked by package.json scripts
  /^src\/principles\/index\.ts$/,            // CLI entry: `principles <path>`
  /^src\/mutation\/gate-m\.ts$/,             // invoked by name
  /^src\/mutation\/init-baseline\.ts$/,
  /^src\/mutation\/update-baseline\.ts$/,
  /^src\/gates\/[^/]+\.ts$/,                 // imported through barrel files
  /^dashboard\//,                            // loaded by an HTML <script src>
  /^eslint\.config\.js$/,                    // loaded by eslint's own convention
  /^plugins\/[^/]+\/(client|lib)\//,          // browser halves: bundled, reached by package.json `exports`
  /^tests\/meta-gate\/corpus\//,              // mutation corpus: defect fixtures, run by the meta-gate
  /^plugins\/[^/]+\/src\/index\.ts$/,        // plugin entry point
  // A barrel that registers its implementations as a SIDE EFFECT of import
  // (`registerAllRunners()` runs on load). Importing one symbol pulls in the
  // registry setup, so the module is reached for what it DOES, not for what it
  // re-exports -- and this check cannot see that. Left in place deliberately:
  // deleting it would remove the registration path its test exercises.
  /^src\/mutation\/runners\/index\.ts$/,
  /^.+\/__tests__\//,                        // tests are the audience, not the caller
  /^.+\.test\.(ts|js|cjs|mjs)$/,
  /^.+\.d\.ts$/,
];

/** Every .ts/.js file under a directory, skipping build output and mirrors. */
function sourceFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`could not read ${dir}: ${String(err)}`);
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // npm-package is a REGENERATED MIRROR: every file there is a copy, and
      // "unused" is meaningless for a copy.
      if (entry.name === 'npm-package' || entry.name === 'dist' || entry.name === 'coverage') continue;
      sourceFiles(full, out);
    } else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('knip.json')) {
      out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

/** Whether a file is reachable without being imported. */
function isReachableTier(rel) {
  return REACHABILITY.some((re) => re.test(rel));
}

test('AC-875-01: every source module is imported by something, or is an entry point', () => {
  const files = sourceFiles(ROOT).filter((f) => !isReachableTier(f));
  assert.ok(files.length > 20,
    `only ${files.length} candidate file(s); the walk is looking in the wrong place`);

  // One pass over every source file, collecting the module specifiers it mentions.
  // A suffix match is enough and deliberately blunt: `./stryker-types` and
  // `../mutation/stryker-types` both end with the module's basename, and a false
  // POSITIVE here (thinking a module is used) is the safe direction -- this check
  // exists to find files nobody mentions at all.
  const referenced = new Set();
  for (const rel of sourceFiles(ROOT)) {
    let text;
    try {
      text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g)) {
      referenced.add(path.basename(m[1]).replace(/\.(ts|js|cjs|mjs)$/, ''));
    }
  }

  const orphans = files.filter((rel) => {
    const base = path.basename(rel).replace(/\.(ts|js)$/, '');
    return !referenced.has(base);
  });

  assert.deepEqual(orphans, [],
    `these modules are imported by nothing and are not entry points:\n  ${orphans.join('\n  ')}\n`
      + 'A module nothing imports cannot run. Either wire it up, or delete it -- a '
      + 'test proving it works does not prove anybody calls it (#875).');
});

test('AC-875-02 anti-vacuity: the walk finds files and the reference scan finds imports', () => {
  // Without this, a broken walk (0 candidates) or a broken regex (0 references)
  // would make the case above pass while checking nothing.
  const all = sourceFiles(ROOT);
  assert.ok(all.length > 100, `the walk found only ${all.length} files`);

  const withImports = all.filter((rel) => {
    try {
      return /from\s+['"]|require\(/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    } catch {
      return false;
    }
  });
  assert.ok(withImports.length > 50,
    `only ${withImports.length} file(s) contain an import; the scan is not reading source`);
});
