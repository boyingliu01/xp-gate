#!/usr/bin/env node
/**
 * @module generate-mirrors
 * @test REQ-E1
 * @intent Generate the npm package's mirror trees from their canonical sources.
 *
 *         WHY THIS EXISTS. `src/npm-package/` must be self-contained: npm's `files`
 *         field cannot point at `../../githooks/`, so the published tarball
 *         unavoidably carries copies. What is optional is whether those copies are
 *         also in git. Keeping them there meant 416 files / 48167 lines of
 *         byte-identical duplication, and every one of them a place to edit by
 *         mistake: #683 shipped a 4953-byte-stale gate-3.sh, v0.27.3 shipped a
 *         mirror-only fix that the next publish rolled back, and #717 sent a C#
 *         SAST fix into a file no hook sourced.
 *
 *         P1-E step 2 adds the three trees that were still committed twice and are
 *         already byte-identical mirrors: `hooks/lib/` (21), `build-integrity/`
 *         (9) and `skills/` (67). Same argument, same contract, 97 more files that
 *         stop having an editorial second copy.
 *
 *         `src/principles/` is NOT here yet, and the omission is deliberate: it is
 *         still being edited in place by another workstream, and two producers
 *         writing one tree means the content depends on which process ran last.
 *         It joins once that work lands.
 *
 *         P1-E step 1 moves the largest tree (`adapters/`, 199 files) out of
 *         version control. Once it is generated, "edit the wrong copy" stops being
 *         detectable-but-possible and becomes physically impossible: there is no
 *         second copy to edit until a build creates one.
 *
 *         THE CONTRACT, and it is the whole correctness argument: generating from a
 *         clean canonical tree must reproduce the previously committed mirror
 *         byte-for-byte. That is what mirror-parity now asserts, and it is a
 *         stronger claim than "the two committed trees are equal" -- the old check
 *         could only ever confirm that two copies happened to agree, while the new
 *         one tests the generator itself.
 *
 *         WHY A WRAPPER AND NOT THE SYNC SCRIPT DIRECTLY. `prepare` runs on every
 *         `npm install`, including on machines where `plugins/dsh/lib/` has not been
 *         built, and `sync-package-content.js` aborts in that case with
 *         "[sync] ERROR: plugins/dsh/lib/index.js is missing". An install must not
 *         fail because a gitignored build artefact is absent -- but a missing
 *         adapter tree is worse than a failed install, because the package would
 *         then be built with the tree missing entirely.
 *
 *         So: generate the mirrors that cannot fail (adapters first, the one this
 *         step owns), and treat the rest as best-effort with a visible warning. A
 *         silent skip here would recreate the exact failure this module exists to
 *         remove -- a package that ships without the files it promises.
 */
'use strict';

const fs = require('node:fs');
const { contextualError } = require('../lib/io-error');
const path = require('node:path');

const DEFAULT_PKG_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_PKG_ROOT, '..', '..');
// XP_GATE_REPO_ROOT lets a test (or another checkout) have the generator write
// into a scratch copy instead of the live tree -- the same escape hatch doctor.js
// uses. Default stays the module's own checkout.
const REPO_ROOT = process.env.XP_GATE_REPO_ROOT
  ? path.resolve(process.env.XP_GATE_REPO_ROOT)
  : DEFAULT_REPO_ROOT;
const PKG_ROOT = process.env.XP_GATE_REPO_ROOT
  ? path.join(REPO_ROOT, 'src', 'npm-package')
  : DEFAULT_PKG_ROOT;

/** Mirrors generated here, each with the canonical tree it comes from. */
const GENERATED_TREES = Object.freeze([
  { mirror: 'adapters', canonical: path.join(REPO_ROOT, 'githooks', 'adapters'), sync: 'adapters' },
  { mirror: 'hooks/lib', canonical: path.join(REPO_ROOT, 'githooks', 'lib'), sync: 'hooks' },
  { mirror: 'build-integrity', canonical: path.join(REPO_ROOT, 'src', 'build-integrity'), sync: 'module' },
  { mirror: 'skills', canonical: path.join(REPO_ROOT, 'skills'), sync: 'skills' },
  // These two shipped in the package's `files[]` and were maintained by hand: no
  // generator knew about them, so they were the last mirror pairs whose "edit the
  // right copy" depended on memory. Same shape as build-integrity, so `module`.
  { mirror: 'mutation', canonical: path.join(REPO_ROOT, 'src', 'mutation'), sync: 'module' },
  { mirror: 'mock-policy', canonical: path.join(REPO_ROOT, 'src', 'mock-policy'), sync: 'module' },
  // P1-E step 4. Long deferred because it was edited in place by another
  // workstream; that work has landed. `sync-package-content.js` already produced
  // this tree at prepack, so adding it here changes nothing about what ships --
  // only whether the tree is generated on demand and therefore safe to untrack.
  { mirror: 'principles', canonical: path.join(REPO_ROOT, 'src', 'principles'), sync: 'module' },
  // gates/: test-layers / pbt / python-health TS gate modules (#658). Shipped in
  // files[] and produced by sync-package-content's syncModules('gates') at
  // prepack, but never listed here — so generate-mirrors (and every parity
  // check derived from GENERATED_TREES) skipped it while the tests counted it
  // as one of the 8 generated trees (SC-01/SC-02).
  { mirror: 'gates', canonical: path.join(REPO_ROOT, 'src', 'gates'), sync: 'module' },
  // P1-E step 5: the 611 tracked files under src/npm-package/plugins/ were the
  // last committed mirror tree (platform plugins plus three injected skill trees).
  // syncPlugins already produced them at prepack; generating them here removes
  // the last editable second copy.
  { mirror: 'plugins', canonical: path.join(REPO_ROOT, 'plugins'), sync: 'plugins' },
]);

function quiet(argv) {
  return argv.includes('--quiet');
}

function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch (err) { throw contextualError(`cannot list ${current}`, err); }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += 1;
    }
  };
  walk(dir);
  return total;
}

/** Report a missing REQUIRED canonical tree (a defect in the checkout). */
function reportMissingRequired(tree) {
  process.stderr.write(
    `[generate-mirrors] CANNOT GENERATE: canonical tree missing: ${tree.canonical}\n`
      + '  The package would build without its adapters. Refusing to continue '
      + 'silently -- a package missing the files it ships is the failure this\n'
      + '  generator exists to prevent.\n',
  );
  return 1;
}

/** Warn about a missing best-effort canonical tree (allowed in partial checkouts). */
function reportMissingOptional(tree) {
  process.stderr.write(
    `[generate-mirrors] WARNING: canonical tree missing, skipping ${tree.mirror}/: ${tree.canonical}\n`
      + '  The published package would be missing these files. This is tolerated '
      + 'only because `prepare` runs on installs from partial checkouts.\n',
  );
}

/** Run the sync hook for one tree; return the number of items produced. */
function dispatchSync(tree, hooks) {
  if (tree.sync === 'adapters') { hooks.syncAdapters(); return 1; }
  if (tree.sync === 'hooks') { hooks.syncHooks(); return 1; }
  if (tree.sync === 'plugins') { hooks.syncPlugins(); return 1; }
  if (tree.sync === 'module') return hooks.syncModules(tree.mirror);
  if (tree.sync === 'skills') { hooks.syncSkills(); return 1; }
  return 0;
}

/** Lazily load the sync hooks; null on failure (error already reported). */
function loadSyncHooks() {
  try {
    // Required lazily: sync-package-content.js runs its own main at require-time
    // when invoked directly; eager import would make every caller pay for discovery.
    const mod = require('./sync-package-content.js');
    return { syncAdapters: mod.syncAdapters, syncModules: mod.syncModules, syncSkills: mod.syncSkills, syncHooks: mod.syncHooks, syncPlugins: mod.syncPlugins, syncQoderSkills: mod.syncQoderSkills };
  } catch (error) {
    process.stderr.write(`[generate-mirrors] cannot load sync-package-content.js: ${error.message}\n`);
    return null;
  }
}

/** Verify a generated tree produced files; return count, or -1 on failure. */
function verifyGenerated(tree, produced) {
  if (!produced) {
    process.stderr.write(`[generate-mirrors] ERROR: sync for ${tree.mirror}/ reported nothing copied\n`);
    return -1;
  }
  const mirrorDir = tree.mirror === 'hooks/lib'
    ? path.join(PKG_ROOT, 'hooks', 'lib') : path.join(PKG_ROOT, tree.mirror);
  const files = countFiles(mirrorDir);
  if (files === 0) {
    process.stderr.write(`[generate-mirrors] ERROR: ${tree.mirror}/ generated 0 files from ${tree.canonical}\n`);
    return -1;
  }
  return files;
}

/** Regenerate the qoder plugin skills tree; false when it could not be built. */
function syncQoderGeneratedSkills(hooks, say) {
  if (!fs.existsSync(path.join(REPO_ROOT, 'skills'))) return true;
  try {
    const produced = hooks.syncQoderSkills();
    if (!produced) {
      process.stderr.write('[generate-mirrors] ERROR: qoder skills sync reported nothing copied\n');
      return false;
    }
    say(`[generate-mirrors] plugins/qoder/skills/ (${produced} skills)`);
    return true;
  } catch (error) {
    process.stderr.write(`[generate-mirrors] ERROR generating plugins/qoder/skills/: ${error.message}\n`);
    return false;
  }
}

function main(argv = process.argv.slice(2)) {
  const silent = quiet(argv);
  const say = (message) => {
    if (!silent) process.stderr.write(`${message}\n`);
  };

  // The canonical source of `adapters` is the tree this module was built for, so
  // its absence is a defect in the checkout and fails. The other three are
  // best-effort: `prepare` runs on every `npm install`, including from a sdist-less
  // checkout where a sibling tree may legitimately be absent, and an install must
  // not fail because of that. It must not SILENTLY SKIP either -- a package that
  // ships without the files it promises is worse than a loud warning.
  const REQUIRED = 'adapters';
  const failures = [];
  const hooks = loadSyncHooks();
  if (!hooks) return 1;

  for (const tree of GENERATED_TREES) {
    if (!fs.existsSync(tree.canonical)) {
      if (tree.mirror === REQUIRED) return reportMissingRequired(tree);
      reportMissingOptional(tree);
      failures.push(tree.mirror);
      continue;
    }

    let produced = 0;
    try {
      produced = dispatchSync(tree, hooks);
    } catch (error) {
      process.stderr.write(`[generate-mirrors] ERROR generating ${tree.mirror}/: ${error.message}\n`);
      return 1;
    }

    const files = verifyGenerated(tree, produced);
    if (files < 0) return 1;
    say(`[generate-mirrors] ${tree.mirror}/ (${files} files)`);
  }

  if (failures.length > 0) say(`[generate-mirrors] best-effort trees skipped: ${failures.join(', ')}`);
  // The qoder plugin's skills/ tree is a build artifact too (the last tracked
  // skill mirror was removed); regenerate it from the canonical skills/ tree.
  if (!syncQoderGeneratedSkills(hooks, say)) return 1;
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { main, GENERATED_TREES, countFiles };
