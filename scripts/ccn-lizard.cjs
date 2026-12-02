/**
 * Locating lizard and pinning its version.
 *
 * Split out of `ccn-report.cjs`, which was at 1049 of its 1050-line bound -- a size that left
 * no room for any new work in that file.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SUPPORTED_LIZARD_MAJOR = 1;

/**
 * Lizard version resolved from `--version`, or null when the probe is
 * unsupported.
 *
 * The version is RETURNED, not just validated, because a major-only check is not
 * enough to make a ratchet sound. Measured on this repo: lizard 1.25.0 and
 * 1.21.3 both report major 1, and they disagree about the same functions —
 * `csharp.extractFunctions` measures 9 under one and 18 under the other, because
 * they differ on how nested callback and regex-literal bodies are charged. A
 * baseline written by one and enforced by the other therefore reports a wall of
 * violations that no code change caused, and "fixes" them by inflating the
 * ceiling of whichever analyzer happened to run last. The pin in
 * `.lizard-version` only helps CI; nothing stopped a developer machine from
 * silently grading against a different analyzer. Recording the exact version in
 * the baseline is what lets the ratchet refuse that comparison instead of
 * inventing debt.
 */
function checkLizardVersion(lizardCmd) {
  let out;
  try {
    out = execFileSync(lizardCmd, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null; // version probe unsupported; the row-shape check below still guards
  }
  const m = String(out).match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major !== SUPPORTED_LIZARD_MAJOR) {
    throw new Error(
      `lizard ${m[0]} is not the supported ${SUPPORTED_LIZARD_MAJOR}.x series; the CSV column layout in this file was verified against 1.21.3 and a different major may reorder it`
    );
  }
  return m[0];
}

function resolveLizard() {
  try {
    execFileSync('lizard', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const version = checkLizardVersion('lizard');
    return { cmd: 'lizard', version };
  } catch { /* fall through */ }
  const local = path.join(process.env.HOME || '', '.local', 'bin', 'lizard');
  if (fs.existsSync(local)) {
    const version = checkLizardVersion(local);
    return { cmd: local, version };
  }
  throw new Error('lizard not found (pip install lizard)');
}


/**
 * Whether this lizard understands `-Ecognitive` (#746).
 *
 * The flag APPENDS a 12th CSV column and moves nothing else -- verified
 * byte-identical NLOC/CCN/param_count with and without it. A lizard that predates
 * the flag exits non-zero with "unrecognized arguments", which would fail EVERY
 * measurement rather than just the extra column, so the capability is probed once
 * per process and cached: it is a property of the binary, not of the file being
 * measured.
 *
 * FAIL-SOFT on purpose. A missing cognitive column is a measurement this tool
 * cannot make, not a defect in the code; only secret scanning is fail-closed here.
 */
const CSV_FLAGS = Object.freeze({
  true: Object.freeze(['-Ecognitive', '--csv']),
  false: Object.freeze(['--csv']),
});

let cognitiveSupport = null;

/**
 * @param {string} lizardCmd
 * @returns {boolean}
 */
function lizardSupportsCognitive(lizardCmd) {
  if (cognitiveSupport === null) {
    try {
      cognitiveSupport = execFileSync(lizardCmd || 'lizard', ['-Ecognitive', '--version'], { stdio: 'ignore' }).valueOf() !== undefined;
    } catch {
      cognitiveSupport = false;
    }
  }
  return cognitiveSupport;
}

/** The CSV flag set this binary accepts. */
function csvFlagsFor(lizardCmd) {
  return CSV_FLAGS[lizardSupportsCognitive(lizardCmd)];
}

/** Test seam: the cache is process-global by necessity. */
function _setCognitiveSupport(value) {
  cognitiveSupport = value;
}

module.exports = { resolveLizard, checkLizardVersion, csvFlagsFor, lizardSupportsCognitive, _setCognitiveSupport };
