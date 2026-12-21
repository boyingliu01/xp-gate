/**
 * Centralized contextual-error construction for sync IO operations.
 *
 * Sync filesystem calls throw on failure (unlike spawnSync, which reports via
 * result.error). Every guarded site wraps the thrown error with a contextual
 * message while preserving the original error as `cause`. Centralizing that
 * construction keeps message formatting and cause handling consistent across
 * modules and avoids copy-paste drift.
 */

/**
 * Build a contextual Error that wraps `err`, preserving it as `cause`.
 * @param {string} context - Human-readable operation context (e.g. "cannot read log X")
 * @param {unknown} err - The original thrown value
 * @returns {Error} contextual error with `cause` set to the original error
 */
function contextualError(context, err) {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`${context}: ${message}`, { cause: err });
}

module.exports = { contextualError };
