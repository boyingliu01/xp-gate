/**
 * Shared contextual-error construction for reinstall-xp-gate sync IO.
 * Sync filesystem calls throw on failure; each guarded site wraps the error
 * with a contextual message preserving it as `cause`.
 */
export function contextualError(context, err) {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`${context}: ${message}`, { cause: err });
}
