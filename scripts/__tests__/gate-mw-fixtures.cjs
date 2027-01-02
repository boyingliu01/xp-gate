/**
 * Shared fixtures for the G-WALKTHROUGH evidence tests.
 *
 * `gate-mw-provenance` and `gate-mw-config-seat-binding` are two views of the same
 * document: both build an evidence file, place it beside an optional
 * `.delphi-config.json`, and ask the validator for a verdict. They had copied the
 * validator path, the fixed clock and the temp-dir helper verbatim, which pushed
 * both files past the duplication threshold -- and, worse, meant the two suites
 * could disagree about the clock or the validator they were actually exercising.
 *
 * The values live here once. Each module supplies only what is genuinely its own:
 * the branch name and the shape of its config.
 */

const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

/**
 * The validator under test.
 *
 * Resolved from cwd rather than __dirname: vitest's CJS transform does not
 * guarantee __dirname matches the file's real directory, and a wrong value here
 * made every assertion report "module not found" instead of a verdict.
 */
const VALIDATOR = join(process.cwd(), 'githooks', 'lib', 'validate-code-walkthrough.cjs');

/**
 * Fixed clock. Must be BEFORE `expires` (the validator rejects `expires <= now`)
 * and AFTER `timestamp`.
 */
const NOW = '2026-10-03T11:30:00.000Z';

/** A syntactically valid 40-hex commit id; the validator never resolves it. */
const COMMIT = 'a'.repeat(40);

const tempDirs = [];

/** A temp directory removed by the caller's afterAll. */
function makeTempDir(prefix = 'xpgate-mw-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Remove every directory this module handed out. */
function cleanupTempDirs() {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

module.exports = { VALIDATOR, NOW, COMMIT, makeTempDir, cleanupTempDirs };
