/** HTTP-based version lookups (PyPI / GitHub releases). */
import { semverOf } from './version.mjs';

export async function fetchJsonVersion(url, timeoutMs, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, {
      headers: { 'user-agent': 'reinstall-xp-gate' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}
export async function pypiLatest(pkg, fetchImpl = fetch) {
  const payload = await fetchJsonVersion(`https://pypi.org/pypi/${pkg}/json`, 8000, fetchImpl);
  return payload ? semverOf(payload.info?.version || '') : '';
}
export async function githubLatest(repo, fetchImpl = fetch) {
  const payload = await fetchJsonVersion(`https://api.github.com/repos/${repo}/releases/latest`, 6000, fetchImpl);
  return payload ? semverOf(payload.tag_name || '') : '';
}
