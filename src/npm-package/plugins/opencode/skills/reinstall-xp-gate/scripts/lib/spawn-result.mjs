/**
 * Fail-fast check of a spawnSync result. `spawnSync` reports launch/IO failures
 * via `result.error` (not by throwing), so a try/catch around the call alone is
 * not enough: the returned result must be inspected. Throws a contextual error
 * preserving the original cause when the spawn failed.
 */
export function checkSpawnResult(result, label) {
  if (result && result.error) {
    throw new Error(`${label}: ${result.error.message}`, { cause: result.error });
  }
  return result;
}
