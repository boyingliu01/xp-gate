/**
 * Shared stat policy for the plugin build/test scripts (REQ-631).
 *
 * Existence predicates must distinguish "absent" from "real FS failure":
 *  - ENOENT (missing leaf) and ENOTDIR (a non-directory ancestor means the
 *    leaf cannot exist) are absence — callers get `false` / `undefined`.
 *  - Other stat failures (permission denied, I/O error, invalid argument)
 *    are operational errors and throw with context + the original cause.
 *
 * Centralized so build-plugin.mjs and test-plugins.mjs cannot drift on this
 * contract; both previously used existsSync (which hid every error as false).
 */
import fs from 'node:fs';

/** True for the absence-like stat errors that mean "path does not exist". */
export function isAbsenceError(err) {
  return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
}

/** Wrap a stat error with context, preserving the original error as `cause`. */
export function contextualStatError(p, err) {
  return new Error(`cannot stat ${p}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/**
 * Stat a path once. Missing paths (ENOENT/ENOTDIR) return `undefined` without
 * throwing; other FS errors throw with context. Uses `throwIfNoEntry: false`
 * so a missing leaf is a normal `undefined` result, and the catch handles the
 * ENOTDIR case explicitly for Node versions that surface it as an error.
 */
export function statSafely(p) {
  try {
    return fs.statSync(p, { throwIfNoEntry: false });
  } catch (err) {
    if (isAbsenceError(err)) return undefined;
    throw contextualStatError(p, err);
  }
}
