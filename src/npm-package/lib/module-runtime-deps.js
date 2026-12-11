'use strict';

/**
 * Packages installed into `<CONFIG_DIR>/node_modules` for the deployed modules.
 *
 * The modules run via `npx tsx` from `<CONFIG_DIR>/modules/<module>`, so every
 * bare import they contain must be resolvable from an ancestor directory. This
 * map is the only thing that puts a package there — nothing else installs a
 * module dependency, and nothing else declares one.
 *
 * #951: that made a missing entry a hard runtime failure rather than a packaging
 * nuisance. `mutmut-runner.ts` imported `smol-toml` at module scope while this
 * map still listed only js-yaml + zod, so Gate M threw
 * `ERR_MODULE_NOT_FOUND: Cannot find module 'smol-toml'` before reading a single
 * mutant and exited 1 — the branch pre-push maps to `GATE M FAILED - PUSH
 * BLOCKED`. `runners/index.ts` imports every runner unconditionally, so projects
 * with no Python at all were blocked too.
 *
 * It lives in its own module rather than inside `init.js` so the guard test can
 * read it without `init.js` exporting an internal for test access, and so the
 * list has one obvious home to keep in sync with the modules' imports.
 *
 * `init-module-runtime-deps.test.cjs` enforces that sync: it scans the deployed
 * module trees for bare imports and fails when one is missing here.
 *
 * On unconditional installation: these are installed for every user regardless
 * of which modules they exercise, which is the existing design (js-yaml 1.7MB,
 * zod 8.2MB are already in that position). smol-toml adds 180KB with no
 * transitive dependencies. A lazy import would move the failure from install time
 * to the middle of a Python mutation run, which is the worse moment to discover
 * it.
 */
const MODULE_RUNTIME_DEPS = Object.freeze({
  'js-yaml': '^5.2.2',
  'smol-toml': '^1.9.1',
  'zod': '^4.4.3',
});

module.exports = { MODULE_RUNTIME_DEPS };
