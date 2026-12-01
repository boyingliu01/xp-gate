#!/usr/bin/env node
/**
 * @test REQ-894
 * @intent `xp-gate check-alignment` is unusable in EVERY published version, and
 *         has been since it shipped:
 *
 *           Error [ERR_MODULE_NOT_FOUND]: Cannot find module
 *             '.../@boyingliu01/xp-gate/lib/check-alignment-runner.cjs'
 *
 *         exit 1, no Status line, no reason -- only a stack trace. A gate whose
 *         whole purpose is to tell a caller whether tests and specification agree
 *         told them nothing at all.
 *
 *         The cause is a manifest, not a missing file: `lib/check-alignment-runner.cjs`
 *         EXISTS in the repository, and `package.json`'s `files` list shipped only
 *         `lib/*.js` and `lib/*.ts`. Verified against the published tarballs:
 *         `npm pack @boyingliu01/xp-gate@0.40.0 | tar -tzf - | grep check-alignment-runner`
 *         is empty. Other `scripts/*.cjs` DID ship, so this is not the packer
 *         dropping cjs -- it is one glob that never covered one extension.
 *
 *         The consequence for anyone using it as a gate: an upgrade turns their
 *         build red with a stack trace instead of a verdict, and the only way out
 *         is to skip the gate -- which is the same as not having it.
 *
 * @intent WHAT THIS ASSERTS, AND WHY IT IS NOT A TEXT CHECK. The defect is
 *         "a path the code opens is not in the published package", so the only
 *         assertion that catches it is over the PACKED FILE LIST. Reading
 *         package.json's globs and reasoning about them by hand is how the bug
 *         survived review the first time.
 * @covers AC-894-01, AC-894-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

// The PUBLISHED package is built from src/npm-package/, not from the repository
// root -- a distinction that cost the first draft of this test: pointed at the
// root it found no package.json with those `files`, reported an empty manifest,
// and the anti-vacuity case caught it.
const PKG_DIR = path.resolve(__dirname, '..', '..', 'src', 'npm-package');
const BIN = path.join(PKG_DIR, 'bin', 'xp-gate.js');

/**
 * Every module path the CLI hands to a child process or requires by path.
 *
 * Both shapes appear in bin/xp-gate.js: `path.join(__dirname, '..', lib, x)` for
 * the tsx-launched runners, and plain requires. Only the JOIN form is collected
 * -- a bare `require('tsx/cjs')` resolves through node_modules and is not a
 * package-content question.
 */
function openedLibPaths() {
  let source;
  try {
    source = fs.readFileSync(BIN, 'utf8');
  } catch (err) {
    throw new Error(`could not read the CLI at ${BIN}: ${String(err)}`);
  }
  const out = new Set();
  const re = /path\.join\(\s*__dirname\s*,\s*'\.\.'\s*,\s*'lib'\s*,\s*'([^']+)'\s*\)/g;
  for (const m of source.matchAll(re)) out.add(m[1]);
  return [...out];
}

/**
 * The file list npm would actually publish, read from the packed tarball.
 *
 * `npm pack --dry-run --json` reports the same list without writing a tarball,
 * which keeps this usable on every run.
 */
function publishedFiles() {
  const res = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: PKG_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const doc = JSON.parse(res);
  const entry = Array.isArray(doc) ? doc[0] : doc;
  return new Set((entry.files || []).map((f) => f.path));
}

test('AC-894-01: every lib path the CLI opens is inside the published package', () => {
  const opened = openedLibPaths();
  assert.ok(opened.length > 0,
    'expected bin/xp-gate.js to open at least one lib/ module by path; the extraction '
      + 'found none, so this assertion would pass while checking nothing');

  const published = publishedFiles();
  const missing = opened.filter((name) => !published.has(`lib/${name}`));

  assert.deepEqual(missing, [],
    `bin/xp-gate.js opens lib/${missing.join(', lib/')} but the published package does `
      + 'not contain it. Every published version of check-alignment has failed with '
      + 'ERR_MODULE_NOT_FOUND for exactly this reason (#894): the file exists in the '
      + 'repository and package.json\'s `files` globs never covered its extension.');
});

test('AC-894-02 anti-vacuity: the file list is real', () => {
  // Without this, `publishedFiles()` returning an empty set would make the case
  // above pass only if `openedLibPaths()` were also empty -- and it would report
  // a package that ships nothing rather than a missing entry.
  const published = publishedFiles();
  assert.ok(published.size > 20,
    `npm pack reported only ${published.size} file(s); the manifest is being read wrong`);
  assert.ok(published.has('bin/xp-gate.js'), 'the CLI itself must be in the package');
});
