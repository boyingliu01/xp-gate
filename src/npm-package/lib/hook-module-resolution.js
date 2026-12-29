#!/usr/bin/env node
/**
 * Single source of truth for hook module resolution order (#505).
 *
 * THE PROBLEM THIS SOLVES
 * The order in which a hook finds its modules (adapter-common.sh, gate-*.sh,
 * lib/*.sh, language adapters) used to be written out twice: once in shell
 * (`resolve_adapter_path()` and the `GATE_DIR` cascade in githooks/pre-commit)
 * and once in JavaScript (`listExecutedModules()` in lib/doctor.js). The two must
 * agree or doctor reports a different module surface than the one that actually
 * executes — exactly the divergence behind #495/#500. A parity test pinned the
 * behaviour, but a test only fails AFTER someone writes the wrong thing; the
 * order itself was still duplicated.
 *
 * THE FIX
 * The order lives here, in RESOLUTION_ORDER, as data. Both sides read it:
 *   - JS:  require('./hook-module-resolution.js')  (doctor.js)
 *   - SH:  the hook sources hook-module-resolution.sh, GENERATED from this file
 *          by `node scripts/generate-hook-resolution.sh` (run by sync-package-content).
 * A change to the order reaches the shell automatically; drifting requires
 * deliberately ignoring the generator.
 *
 * SCOPE NOTE: this is the ADAPTER/GATE lookup order only. It does not change
 * which files are installed or how they are copied.
 */

/**
 * Ordered resolution tiers. The first tier that contains the requested file wins.
 *
 * `base` names which directory variable supplies the root; `template` is the path
 * relative to it, with `{name}` standing for the module basename.
 *
 * `tier_id` is stable and is what shell and JS compare on, so both can report the
 * same tier for the same file without string-matching paths.
 */
const RESOLUTION_ORDER = Object.freeze([
  Object.freeze({
    tier_id: 'adapter_flat',
    base: 'ADAPTER_DIR',
    template: '{name}.sh',
    comment: 'Global install layout: modules sit flat next to adapter-common.sh',
  }),
  Object.freeze({
    tier_id: 'adapter_nested',
    base: 'ADAPTER_DIR',
    template: 'adapters/{name}.sh',
    comment: 'Nested layout under the adapter dir',
  }),
  Object.freeze({
    tier_id: 'project_nested',
    base: 'PROJECT_GITHOOKS',
    template: 'adapters/{name}.sh',
    comment: 'Project githooks adapters/',
  }),
  Object.freeze({
    tier_id: 'script_flat',
    base: 'SCRIPT_DIR',
    template: '{name}.sh',
    comment:
      'Adapters shipped beside the hook rather than in an adapters/ subdir ' +
      '(worktrees, fixtures). Ranked BELOW project_nested: the adapter the ' +
      'project declares must not be shadowed by a copy that merely sits beside ' +
      'the running hook. Ranked above script_nested, because a flat sibling is ' +
      "the install's own layout.",
  }),
  Object.freeze({
    tier_id: 'script_nested',
    base: 'SCRIPT_DIR',
    template: 'adapters/{name}.sh',
    comment: 'Hook directory fallback',
  }),
]);

/**
 * Order used when resolving GATE scripts. Gates are looked up flat first
 * (co-located with adapter-common.sh), then in the project githooks root.
 */
const GATE_RESOLUTION_ORDER = Object.freeze([
  Object.freeze({
    tier_id: 'gate_adapter_dir',
    base: 'ADAPTER_DIR',
    template: '{name}',
    comment: 'Gates co-located with adapter-common.sh',
  }),
  Object.freeze({
    tier_id: 'gate_project',
    base: 'PROJECT_GITHOOKS',
    template: '{name}',
    comment: 'Project githooks/',
  }),
  Object.freeze({
    tier_id: 'gate_script_dir',
    base: 'SCRIPT_DIR',
    template: '{name}',
    comment: 'Hook directory fallback',
  }),
]);

/**
 * Order in which the hook picks the directory that holds adapter-common.sh
 * (ADAPTER_DIR). Same reasoning as RESOLUTION_ORDER: this cascade decides which
 * tree every later lookup searches, so it must have one definition.
 *
 * `probe` is the file whose presence in `base` makes that tier win.
 *
 * PRECEDENCE IS PROJECT-FIRST, on purpose. The two install modes exist to make
 * the global copy a DEFAULT, not an override: a repo that never ran
 * `xp-gate init` gets the global gate suite, and a repo that carries its own
 * `githooks/` gets that one instead. The tiers used to be tried global-first,
 * which made every per-project `githooks/` unreachable on any machine with a
 * global install -- including this repo, whose own gate scripts therefore never
 * ran while `git log` said they had. A project copy that cannot win is not a
 * customisation, it is dead weight (#495 AC-495-23).
 *
 * Narrow -> broad: project (specific to this repo) beats global (machine-wide
 * default) beats the hook's own directory (last resort).
 */
const ADAPTER_DIR_ORDER = Object.freeze([
  Object.freeze({
    tier_id: 'project',
    base: 'PROJECT_GITHOOKS',
    probe: 'adapter-common.sh',
    comment: '<repo>/githooks — per-project init; OVERRIDES the global install',
  }),
  Object.freeze({
    tier_id: 'global',
    base: 'GLOBAL_ADAPTER_DIR',
    probe: 'adapter-common.sh',
    comment: '~/.config/xp-gate/adapters — global install (the default)',
  }),
  Object.freeze({
    tier_id: 'script',
    base: 'SCRIPT_DIR',
    probe: 'adapter-common.sh',
    comment: 'Hook directory fallback',
  }),
]);

/**
 * The probe file used to decide which tier supplies gate scripts. S6 removed
 * gate-3.sh, so probe a gate script that still ships (gate-12-file-hygiene.sh).
 */
const GATE_PROBE = 'gate-12-file-hygiene.sh';

/**
 * Schema version of this module's contract (REQ-RESOLVE-003, P1-C).
 *
 * WHY A VERSION AND NOT JUST THE DATA
 * -----------------------------------
 * The shell projection used to carry data only: four `HOOK_*` arrays and zero
 * functions. Every consumer therefore wrote its own resolution loop, and
 * pre-push's hand-written loop ordered the tiers GLOBAL-first while
 * ADAPTER_DIR_ORDER says PROJECT-first — the exact defect P1-C exists to fix.
 * Data cannot prevent a second implementation of the traversal; a function can,
 * because there is nothing left to re-implement.
 *
 * Schema 2 adds to schema 1:
 *   - `HOOK_RESOLUTION_SCHEMA=<n>` in the projection, so a consumer (or an
 *     upgrade path) can detect an old file without guessing at its shape.
 *   - `_hook_resolve` — the single traversal implementation.
 *   - `_hook_resolve_selfcheck` — a load-time contract check. A file whose
 *     syntax is valid and whose function exists but whose behaviour is wrong
 *     would otherwise fail mid-push at whatever call site happens to run first;
 *     the selfcheck turns that into a deterministic failure at source time.
 *
 * BUMPING THIS IS A BREAKING CHANGE for any consumer holding the old shape.
 * update-hooks/install report an upgrade path for `HOOK_RESOLUTION_SCHEMA < 2`.
 */
const HOOK_RESOLUTION_SCHEMA = 2;

module.exports = {
  RESOLUTION_ORDER,
  GATE_RESOLUTION_ORDER,
  ADAPTER_DIR_ORDER,
  GATE_PROBE,
  HOOK_RESOLUTION_SCHEMA,
};
