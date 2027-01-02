/**
 * @test REQ-951 Every third-party package the shipped modules import must be in
 *       MODULE_RUNTIME_DEPS.
 * @intent #951: `mutmut-runner.ts` imported `smol-toml` at module scope while
 *         `init.js`'s MODULE_RUNTIME_DEPS listed only js-yaml and zod. The modules
 *         are copied to <CONFIG_DIR>/modules and run from there, so a dependency
 *         absent from that list is absent from the install -- and G-MUTATION died on
 *         `ERR_MODULE_NOT_FOUND` before it could review anything. pre-push maps
 *         exit 1 to "PUSH BLOCKED", so every Stryker-configured TypeScript project
 *         was blocked by a manifest that had drifted from the code.
 *
 *         The comment above the constant said "keep in sync with each module's
 *         imports" and nothing verified it. A comment cannot enforce itself, so the
 *         set is now DERIVED from the imports and compared.
 * @covers AC-951-01, AC-951-02, AC-951-03
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { filesUnderPrefix } = require('../sandbox-aware-files.cjs');

const PKG = path.join(__dirname, '..', '..', 'src', 'npm-package');

/** Node builtins are provided by the runtime and must not be listed. */
const BUILTIN = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns',
  'events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'module', 'net', 'os',
  'path', 'perf_hooks', 'process', 'querystring', 'readline', 'stream', 'string_decoder',
  'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

/** Test-only packages: they never ship, so they never need a runtime entry. */
const TEST_ONLY = new Set(['vitest', 'fast-check']);

/**
 * CANONICAL module trees whose imports must be resolvable at run time.
 *
 * `src/npm-package/<dir>` is a generated mirror and is gitignored -- enumerating it
 * with `git ls-files` returns nothing, which is how the first version of this test
 * "passed" AC-951-03's predecessor while reading zero files. The source of truth
 * for what ships is the canonical tree, and `sync-package-content` copies it.
 */
const MODULE_DIRS = ['mutation', 'gates', 'principles', 'build-integrity'];

/**
 * Every non-relative, non-builtin module specifier imported by the shipped trees.
 *
 * Covers both `from 'x'` (ESM) and `require('x')` (CJS), because the modules are
 * mixed and a checker that reads one form is a checker that can pass without
 * looking.
 *
 * @returns {Map<string, string>} package name -> one file that imports it
 */

/**
 * Import specifiers of one shipped file, comments stripped FIRST.
 *
 * Without the strip the matcher reads prose: a doc comment containing
 * `recovered from 'the backup itself failed'` became an "undeclared dependency"
 * and drowned the real ones.
 */
function importedSpecifiers(rel) {
  let text;
  try {
    text = fs.readFileSync(path.join(PKG, '..', '..', rel), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${rel}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ');
  return [
    ...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...code.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((m) => m[1]);
}

function importedPackages() {
  const found = new Map();
  for (const dir of MODULE_DIRS) {
    const root = path.join(PKG, dir);
    if (!fs.existsSync(root)) continue;
    // Paths come back REPO-relative even with `cwd: PKG`, because git resolves
    // the enclosing repository. Prefixing keeps the read below honest; using the
    // bare names silently read nothing, which is how the first version of this
    // test reported "no imports" -- the exact vacuity AC-951-03 now forbids.
    // Inside the Stryker mutation sandbox there is no `.git`, so git lists
    // nothing; filesUnderPrefix falls back to walking `src/<dir>`.
    const prefix = path.posix.join('src', dir);
    let files;
    try {
      files = filesUnderPrefix(path.join(PKG, '..', '..'), prefix, () =>
        execFileSync('git', ['ls-files', prefix], { cwd: path.join(PKG, '..', '..'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
        .filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f))
        .filter((f) => !/\.test\.|\.spec\.|__tests__|__fixtures__/.test(f));
    } catch (err) {
      // An unreadable tree would silently shrink the population this test exists
      // to check, which is the failure it is guarding against.
      throw new Error(`cannot enumerate ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const rel of files) {
      for (const spec of importedSpecifiers(rel)) {
        if (spec.startsWith('.') || spec.startsWith('node:')) continue;
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        if (BUILTIN.has(name) || TEST_ONLY.has(name)) continue;
        // A real package name is lowercase and punctuation-free; anything else is
        // prose that survived the comment strip.
        if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) continue;
        if (!found.has(name)) found.set(name, rel);
      }
    }
  }
  return found;
}

/** The declared runtime dependency map from init.js. */
function declaredDeps() {
  const lib = path.join(PKG, 'lib', 'init.js');
  const text = fs.readFileSync(lib, 'utf8');
  const block = text.match(/const MODULE_RUNTIME_DEPS = \{([\s\S]*?)\n\};/);
  if (!block) throw new Error('MODULE_RUNTIME_DEPS not found in init.js');
  const out = {};
  for (const m of block[1].matchAll(/['"]?([@a-z0-9._/-]+)['"]?\s*:\s*['"]([^'"]+)['"]/g)) {
    out[m[1]] = m[2];
  }
  return out;
}

describe('#951 the module dependency manifest matches the modules', () => {
  it('AC-951-01: every imported package is declared', () => {
    const imported = importedPackages();
    const declared = declaredDeps();
    // Anti-vacuity: an empty import set would make the assertion below trivial.
    expect(imported.size).toBeGreaterThan(0);

    const missing = [...imported.entries()]
      .filter(([name]) => !(name in declared))
      .map(([name, where]) => `${name} (imported by ${where})`);
    expect(missing).toEqual([]);
  })

  it('AC-951-02: smol-toml specifically is declared, at a version the root installs', () => {
    // The regression that started this: G-MUTATION imports it at module scope.
    const declared = declaredDeps();
    expect(declared['smol-toml']).toBeDefined();

    const root = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const rootVersion = root.dependencies && root.dependencies['smol-toml'];
    expect(rootVersion).toBeDefined();
    // The declared range must be the one this repository actually tested against,
    // not a guessed range that resolve to something else.
    expect(declared['smol-toml']).toBe(rootVersion);
  })

  it('AC-951-03: the detector finds a known dependency (anti-vacuity)', () => {
    // Without this, a broken matcher makes AC-951-01 pass while checking nothing.
    expect(importedPackages().has('smol-toml')).toBe(true);
  })
})
