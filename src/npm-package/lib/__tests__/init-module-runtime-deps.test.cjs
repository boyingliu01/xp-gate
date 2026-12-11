/**
 * @test REQ-MODULE-DEPS; #951 MODULE_RUNTIME_DEPS must cover every deployed-module import
 * @intent Every package the deployed modules import at runtime must be in
 *         `MODULE_RUNTIME_DEPS`, because that object is the ONLY thing that puts
 *         a dependency inside `<CONFIG_DIR>/node_modules`, which is where the
 *         modules are resolved from at gate time.
 *
 *         Measured 2026-12-11 (issue #951) on a clean `npm i -g @boyingliu01/xp-gate@0.41.126`:
 *
 *           node tsx <CONFIG_DIR>/modules/mutation/gate-m.ts --changed-files x.ts
 *           Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'smol-toml'
 *           requireStack: modules/mutation/runners/mutmut-runner.ts
 *                         modules/mutation/runners/index.ts
 *                         modules/mutation/gate-m.ts
 *
 *         Gate M crashed before parsing a single mutant, so it exited 1 and
 *         pre-push reported `GATE M FAILED - PUSH BLOCKED` for every TypeScript
 *         project with Stryker configured -- a complete push blocker whose cause
 *         was one missing line in a literal nobody was checking.
 *
 *         The list carried the comment "Keep in sync with each module's imports"
 *         but nothing enforced it, so it drifted the moment `mutmut-runner.ts`
 *         started importing a TOML parser. This test is that enforcement: adding
 *         an import without adding the dependency now fails here, in-repo, instead
 *         of at a consumer's push.
 * @covers REQ-MODULE-DEPS
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');

/** Module trees that are copied to `<CONFIG_DIR>/modules` and run via tsx. */
const DEPLOYED_MODULE_DIRS = ['principles', 'mutation', 'mock-policy', 'build-integrity'];

/** File extensions that can carry a runtime import. */
const RUNTIME_EXTENSIONS = ['.ts', '.js', '.cjs', '.mjs'];

/** Node builtins never need a package entry. */
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto',
  'dgram', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'repl', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8',
  'vm', 'wasi', 'worker_threads', 'zlib',
]);

/**
 * Bare package names imported by one file.
 *
 * Statement-level, not keyword-level: `from` appears in prose ("drifted from
 * \"measured zero\"") and in ternaries, and a plain `from '...'` regex reads
 * those as imports -- the first draft reported `measured zero`, `nothing found`
 * and `updated` as missing packages. Only statements that BEGIN with `import` or
 * `export` are considered, plus `require(...)` calls, which are unambiguous
 * because of the parentheses.
 *
 * KNOWN LIMITATION: a specifier built at run time (a template literal such as
 * `import(`${pkg}`)`, string concatenation, `createRequire` with a computed
 * path) is not resolvable without executing the file, so it is not collected.
 * That is a gap, not a silent pass: the import it hides would surface as
 * ERR_MODULE_NOT_FOUND at gate time exactly as #951 did, and this guard's job is
 * to make the common case impossible to forget rather than to prove a negative.
 * None of the four trees uses a computed specifier today.
 *
 * @param {string} source file contents
 * @returns {string[]} package names
 */
function bareSpecifiers(source) {
  const specifiers = [];

  // `require('x')` -- unambiguous wherever it appears, and it also covers the
  // TypeScript `import x = require('x')` form.
  for (const match of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.push(match[1]);
  }

  // `import('x')` -- the deferred form. It needs the package installed just as
  // much as a static import does; the only thing it changes is WHEN the module
  // is loaded, not whether it must exist. Type-position uses such as
  // `import('fs').Dirent` land here too and are filtered as builtins.
  for (const match of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.push(match[1]);
  }

  // `import ... from 'x'`, `export ... from 'x'`, `import 'x'` -- accumulated
  // across lines because a named import list is routinely wrapped.
  let statement = null;
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (statement === null) {
      if (!/^(import|export)\b/.test(line)) continue;
      // A side-effect import carries its specifier on the same line.
      const direct = /^(?:import|export)\s+['"]([^'"]+)['"]/.exec(line);
      if (direct) {
        specifiers.push(direct[1]);
        continue;
      }
      statement = line;
    } else {
      statement += ' ' + line;
    }

    const from = /\bfrom\s+['"]([^'"]+)['"]/.exec(statement);
    if (from) {
      specifiers.push(from[1]);
      statement = null;
      continue;
    }
    // A statement that ends without `from` was not an import after all
    // (`import.meta`, a dynamic `import(` call whose argument spans lines).
    if (/;\s*$/.test(statement)) statement = null;
  }

  const packages = [];
  for (const specifier of specifiers) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) continue;
    if (specifier.startsWith('node:')) continue;
    // Dynamic imports of absolute paths and template strings are not packages.
    if (/\s/.test(specifier)) continue;
    const [first, second] = specifier.split('/');
    if (first.startsWith('@')) {
      if (second) packages.push(`${first}/${second}`);
      continue;
    }
    if (NODE_BUILTINS.has(first)) continue;
    packages.push(first);
  }
  return packages;
}

/**
 * Every runtime file under a directory, excluding tests.
 *
 * All four script extensions, not just `.ts`: a deployed module may import from a
 * `.js`/`.cjs`/`.mjs` helper, and a `.ts`-only scan would let that helper's own
 * imports bypass this guard entirely.
 *
 * @param {string} dir absolute directory
 * @returns {string[]} absolute file paths
 */
function runtimeFiles(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(full);
        continue;
      }
      if (RUNTIME_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) found.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found;
}

describe('MODULE_RUNTIME_DEPS covers every deployed module import', () => {
  it('exposes the dependency map from its own module', () => {
    const { MODULE_RUNTIME_DEPS } = require('../module-runtime-deps.js');
    expect(MODULE_RUNTIME_DEPS).toBeTruthy();
    expect(typeof MODULE_RUNTIME_DEPS).toBe('object');
  });

  it('declares a runtime dependency for every bare import in the deployed modules', () => {
    const { MODULE_RUNTIME_DEPS } = require('../module-runtime-deps.js');
    const declared = new Set(Object.keys(MODULE_RUNTIME_DEPS));
    const missing = [];

    for (const moduleDir of DEPLOYED_MODULE_DIRS) {
      for (const file of runtimeFiles(path.join(ROOT, 'src', moduleDir))) {
        for (const pkg of bareSpecifiers(fs.readFileSync(file, 'utf8'))) {
          if (declared.has(pkg)) continue;
          missing.push(`${pkg} (imported by ${path.relative(ROOT, file)})`);
        }
      }
    }

    // Unique, sorted: one line per package, so the failure names the fix.
    const unique = [...new Set(missing)].sort();
    expect(
      unique,
      `Add these to MODULE_RUNTIME_DEPS in src/npm-package/lib/init.js, or the\n` +
        `deployed modules will fail with ERR_MODULE_NOT_FOUND at gate time:\n  ${unique.join('\n  ')}`
    ).toEqual([]);
  });

  it('scans a non-empty set of files (anti-vacuity)', () => {
    const total = DEPLOYED_MODULE_DIRS.reduce(
      (sum, dir) => sum + runtimeFiles(path.join(ROOT, 'src', dir)).length,
      0
    );
    expect(total).toBeGreaterThan(50);
  });
});
