/** Python/pip-based version lookups, decoupled from npm probes. */
import { which, run } from './proc.mjs';
import { contextualError } from './io-error.mjs';
import { semverOf } from './version.mjs';
import { pypiLatest } from './registry-http.mjs';

const PIP_SHOW_TIMEOUT_MS = 30000;
const PIP_INDEX_TIMEOUT_MS = 45000;
export function pythonBin(whichImpl = which) {
  return whichImpl('python') || whichImpl('python3') || whichImpl('py');
}
export function pipShowVersion(pkg, findPython = pythonBin, spawn = run) {
  const py = findPython();
  if (!py) return '';
  let result;
  try { result = spawn(py, ['-m', 'pip', 'show', pkg], { timeout: PIP_SHOW_TIMEOUT_MS }); }
  catch (err) { throw contextualError(`cannot query pip for ${pkg}`, err); }
  return versionField(result);
}
function versionField(result) {
  if (result.status !== 0) return '';
  const m = String(result.stdout || '').match(/^Version:\s*(\S+)/m);
  return m ? m[1] : '';
}
function indexVersionField(result) {
  if (result.status !== 0) return null;
  const m = String(result.stdout || '').match(/^[^\s()]+\s+\(([^)]+)\)/m);
  return m ? semverOf(m[1]) : null;
}
const PIP_LATEST_DEPS = { pythonBin, run, pypiLatest };
export async function pipLatest(pkg, deps = {}) {
  const d = { ...PIP_LATEST_DEPS, ...deps };
  const py = d.pythonBin();
  if (!py) return d.pypiLatest(pkg);
  const found = indexVersionField(d.run(py, ['-m', 'pip', 'index', 'versions', pkg], { timeout: PIP_INDEX_TIMEOUT_MS }));
  return found ?? d.pypiLatest(pkg);
}
