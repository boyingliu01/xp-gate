// @no-test-required: a vitest config is declarative; its behaviour is pinned by scripts/__tests__/vitest.fast.config.test.cjs
/**
 * vitest config for the FAST lane (`npm run test:fast`).
 *
 * WHAT THIS IS FOR
 * ----------------
 * A measured full run takes 179 s wall (with coverage); summed per-file time is
 * 561 s, and 13 files account for 339 s of it — 60%. During a fix loop the
 * developer re-runs a few files dozens of times and needs none of that tail,
 * but each accidental full run costs minutes of pure waiting.
 *
 * The fast lane answers "did I break the area I am touching?". It is NOT a
 * substitute for the full suite, and `warnOnUnusedExcludes` below plus the
 * contract test (`scripts/__tests__/fast-test-lane.test.cjs`) keep it honest:
 *
 *   - the exclusions are named HERE, where they can be reviewed, rather than
 *     inline in a package.json script string (vitest's `--exclude` takes one
 *     value per flag, so argv could not express this list at all);
 *   - `npm test`, `npm run test:coverage` and Gate T still run everything, and
 *     a contract test asserts the default lane carries no exclusions.
 *
 * WHY EACH FILE IS HERE (measured 2026-12-08, mtime-of-run order)
 * --------------------------------------------------------------
 * They are slow because they shell out to real toolchains -- semgrep, dotnet,
 * language probes, the full gate chain -- not because they are badly written.
 * Making them tests of a MOCK would remove exactly the behaviour they exist to
 * check, so they stay as they are and move out of the inner loop instead.
 *
 * ADDING A FILE: only when it measures >= 10 s, and say what it shells out to.
 * REMOVING A FILE: when it drops below that floor. A stale exclusion is a file
 * nobody ever runs in the fast lane again.
 */
import { defineConfig, mergeConfig } from 'vitest/config';
import baseConfig from './vitest.config';

/**
 * Files excluded from the fast lane, with the reason each one is slow.
 *
 * Kept as data so the comment can sit beside the path: an exclusion list
 * without reasons is a list of things that quietly stop being checked.
 */
export const SLOW_FILES = [
  // Shells out to semgrep (installed as a real binary); ~47 s.
  'src/npm-package/lib/__tests__/sastd-client.test.js',
  // Drives the full build-integrity orchestrator end to end; ~44 s.
  'src/build-integrity/__tests__/orchestrator.test.ts',
  // Runs the real IaC gate chain against a fixture; ~40 s.
  'githooks/__tests__/issue-803-iac-clean-scan-not-missing-toolchain.test.cjs',
  // Probes every installed language tool; ~39 s.
  'src/npm-package/lib/__tests__/language-tools-detect.test.js',
  // Runs Gate 10 (build integrity) end to end; ~31 s.
  'src/build-integrity/__tests__/gate-10.test.ts',
  // Spawns the language-detect CLI repeatedly; ~29 s.
  'src/npm-package/lib/__tests__/language-detect-command.test.js',
  // Runs `xp-gate check` against a real project tree; ~27 s.
  'src/npm-package/lib/__tests__/star-notice-check-integration.test.js',
  // Spawns detect-languages as a subprocess; ~21 s.
  'src/npm-package/lib/__tests__/detect-languages-cli.test.js',
  // Runs doctor, which probes every toolchain; ~15 s.
  'src/npm-package/lib/__tests__/doctor.test.js',
  // Runs archlint over the tree; ~12 s.
  'src/npm-package/lib/__tests__/arch.test.js',
  // Drives sprint phase transitions through the CLI; ~12 s.
  'src/npm-package/lib/__tests__/phase-transition.test.js',
  // Boy Scout over a real tree; ~11 s.
  'src/principles/__tests__/boy-scout-integration.test.ts',
  // Runs lizard over the whole repository; ~10 s.
  'scripts/__tests__/ccn-report.test.cjs',
];

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      exclude: [...(baseConfig.test?.exclude ?? []), ...SLOW_FILES],
      // A pattern that matches nothing is a stale exclusion (the file was
      // renamed or got faster). Vitest warns about it instead of silently
      // excluding nothing, so the list cannot rot unnoticed.
      warnOnUnusedExcludes: true,
    },
  }),
);
