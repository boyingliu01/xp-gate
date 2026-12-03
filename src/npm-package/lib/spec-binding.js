/**
 * @module spec-binding — which specification a phase-4 report is bound to (#834)
 *
 * WHY THIS IS ITS OWN MODULE
 *   The evidence gate used to hash `<repo>/specification.yaml` and nothing else.
 *   Two sprints running in parallel, each owning its own REQ slice, could never
 *   satisfy that binding: a sprint that legitimately scored against its own slice
 *   had a real PASS rejected for a BINDING mismatch and had to spend the
 *   `--skip-evidence` quota -- a quota meant for missing evidence -- to get past it.
 *
 *   It lives here rather than inline because the fix pushed `phase-transition.js`
 *   past the file-size limit the same repository enforces. Splitting is the
 *   correct response to that limit, not a baseline entry: this is one question
 *   ("which file, and did it change?") with its own tests, and it does not need
 *   the rest of the transition machinery to answer.
 *
 * THREE STATES, and collapsing them is the defect this module exists to avoid:
 *
 *   bound      the report names a spec and carries a hash → verify exactly
 *   unbound    no spec_path and no hash → WARNED with a reason, never silently
 *              passed, never blocked (a project without a spec is legitimate)
 *   unreadable a spec was named but the file is gone → ERROR. The old
 *              `if (fs.existsSync(specPath))` skipped this whole case and printed
 *              nothing, so a renamed spec disabled the check silently.
 *
 * The strength of the invariant does not change with the scope: a different file
 * is still hashed whole and compared exactly. Binding to a slice is not the same
 * as not binding.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** The file the binding falls back to when a report names none. */
const DEFAULT_SPEC_PATH = 'specification.yaml';

/**
 * Hash a file's contents exactly as it sits on disk.
 *
 * A read failure is thrown rather than returned: "the spec changed" and "I could
 * not read the spec" send the operator to different places, and a caller that
 * confuses them reports a mismatch where there is an unreadable file.
 *
 * @param {string} filePath
 * @returns {string} hex sha256
 */
function computeFileHash(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`cannot hash ${filePath}: ${err.message}`);
  }
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Resolve the specification file a report is bound to.
 *
 * `spec_path` comes from the evidence report, which is data and therefore
 * attacker-controlled. Without the escape check the hash could be pointed at any
 * file on the machine, which turns a binding check into a bypass.
 *
 * @param {string} projectDir repository root
 * @param {string|undefined} specPath reported path, relative to the root
 * @returns {{rel: string, abs: string, escaped: boolean}}
 */
function resolveSpecTarget(projectDir, specPath) {
  const rel = typeof specPath === 'string' && specPath.trim() ? specPath.trim() : DEFAULT_SPEC_PATH;
  const abs = path.resolve(projectDir, rel);
  const root = path.resolve(projectDir);
  const escaped = abs !== root && !abs.startsWith(root + path.sep);
  return { rel, abs, escaped };
}

/**
 * Verify a report's spec_hash against the file it names.
 *
 * `recordProblem` is injected so this module does not have to own the
 * errors-vs-warnings policy (legacy sprints warn where current ones error); that
 * policy belongs to the evidence gate, not to the binding question.
 *
 * @param {object} data parsed report
 * @param {string} fileName
 * @param {string} projectDir
 * @param {(msg: string) => void} fail record a problem under the caller's policy
 * @param {(msg: string) => void} warn record a non-blocking reason
 */
function checkSpecHash(data, fileName, projectDir, fail, warn) {
  const declared = typeof data.spec_path === 'string' && data.spec_path.trim() !== '';
  const hasHash = typeof data.spec_hash === 'string' && data.spec_hash.trim() !== '';
  if (!declared && !hasHash) {
    warn(`${fileName}: no spec_path or spec_hash — the specification binding was NOT verified`);
    return;
  }
  const target = resolveSpecTarget(projectDir, data.spec_path);
  if (target.escaped) {
    fail(`${fileName}: spec_path '${target.rel}' resolves outside the repository`);
    return;
  }
  if (!fs.existsSync(target.abs)) {
    fail(`${fileName}: spec_path '${target.rel}' does not exist — the spec binding was NOT verified`);
    return;
  }
  if (data.spec_hash !== computeFileHash(target.abs)) {
    fail(`${fileName}: spec_hash mismatch — ${target.rel} has changed since report was generated`);
  }
}

module.exports = { checkSpecHash, resolveSpecTarget, computeFileHash, DEFAULT_SPEC_PATH };
