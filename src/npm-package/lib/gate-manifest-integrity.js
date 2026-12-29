'use strict';

/**
 * Manifest integrity: sha256 of the Single Manifest, pinned into the hook
 * registry at generation time (design §4.1 / §4.5 layer 5).
 *
 * The hooks pass the pinned hash to `xp-gate check --scenario ...` at startup.
 * If the installed CLI carries a different `gate-manifest.json` (stale global
 * install, partial copy, hand-edited manifest), the check fails closed with a
 * reinstall hint instead of silently running a different gate plan.
 *
 * @test REQ-GATE-MANIFEST
 * @intent Startup must verify the manifest hash and fail closed on mismatch.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MANIFEST_FILE = path.join(__dirname, 'gate-manifest.json');
const ANCHOR_FILE = path.join(__dirname, 'gate-manifest-hash.json');
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Compute the sha256 hex digest of a manifest file's bytes.
 * @param {string} [filePath]
 * @returns {string}
 */
function computeManifestHash(filePath = MANIFEST_FILE) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(
      `gate-manifest-integrity: cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Verify that the installed manifest matches the hash the hook expects.
 * @param {string} expected
 * @param {string} [filePath]
 * @returns {{ok: boolean, actual: string, reason?: string}}
 */
function readPinnedAnchor(anchorFile = ANCHOR_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
    return typeof parsed && typeof parsed.manifestSha256 === 'string' ? parsed.manifestSha256 : null;
  } catch {
    return null;
  }
}

function verifyManifestHash(expected, filePath = MANIFEST_FILE) {
  const actual = computeManifestHash(filePath);
  const anchor = readPinnedAnchor();
  if (anchor !== actual) {
    return { ok: false, actual, reason: `pinned manifest hash anchor (${anchor}) does not match installed manifest (${actual})` };
  }
  if (typeof expected !== 'string' || !HASH_PATTERN.test(expected)) {
    return { ok: false, actual, reason: 'expected manifest hash is missing or malformed' };
  }
  if (expected !== actual) {
    return {
      ok: false,
      actual,
      reason: `manifest hash mismatch: hook expects ${expected}, installed xp-gate has ${actual}`,
    };
  }
  return { ok: true, actual };
}

module.exports = {
  readPinnedAnchor,
  MANIFEST_FILE,
  HASH_PATTERN,
  computeManifestHash,
  verifyManifestHash,
};
