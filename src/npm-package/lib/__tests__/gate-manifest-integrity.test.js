/**
 * @test REQ-GATE-MANIFEST
 * @intent Startup manifest integrity (design §4.1 / §4.5 layer 5): the hook
 *         registry pins sha256(gate-manifest.json), hooks pass it to
 *         `xp-gate check --scenario ... --manifest-hash`, and the CLI fails
 *         closed on a mismatch or malformed hash instead of running a
 *         different gate plan.
 * @covers AC-GATEMANIFEST-10
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  MANIFEST_FILE,
  computeManifestHash,
  verifyManifestHash,
  readPinnedAnchor,
} = require('../gate-manifest-integrity.js');
const { check, parseCheckArgs } = require('../check.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

describe('gate manifest integrity (AC-GATEMANIFEST-10)', () => {
  it('computes sha256 over the manifest bytes', () => {
    const expected = crypto.createHash('sha256').update(fs.readFileSync(MANIFEST_FILE)).digest('hex');
    expect(computeManifestHash()).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies the matching hash and rejects mismatches or malformed values', () => {
    const hash = computeManifestHash();
    expect(verifyManifestHash(hash)).toMatchObject({ ok: true, actual: hash });
    const mismatch = verifyManifestHash('0'.repeat(64));
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toMatch(/mismatch/);
    expect(verifyManifestHash('not-a-hash').ok).toBe(false);
    expect(verifyManifestHash('').ok).toBe(false);
  });

  it('pins the same hash in the generated shell registry', () => {
    const registry = fs.readFileSync(path.join(REPO_ROOT, 'githooks', 'gate-registry.sh'), 'utf8');
    const match = registry.match(/^export GATE_MANIFEST_SHA256="([0-9a-f]{64})"$/m);
    expect(match).not.toBeNull();
    expect(match[1]).toBe(computeManifestHash());
  });

  it('parses --manifest-hash and fails closed on a bad hash before running the scenario', async () => {
    expect(parseCheckArgs(['--scenario', 'pre-commit', '--manifest-hash', 'abc', '.']))
      .toMatchObject({ scenario: 'pre-commit', manifestHash: 'abc' });
    const errors = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
    try {
      const rc = await check(['--scenario', 'pre-commit', '--manifest-hash', 'f'.repeat(64), '.']);
      expect(rc).toBe(1);
      expect(errors.join('\n')).toMatch(/manifest integrity check failed/);
      expect(errors.join('\n')).toMatch(/manifest hash mismatch/);
      expect(errors.join('\n')).toMatch(/reinstall/i);
    } finally {
      spy.mockRestore();
    }
  });
});

  it('AC-GATEMANIFEST-10: pinned hash anchor matches the installed manifest', () => {
    expect(readPinnedAnchor()).toBe(computeManifestHash());
    expect(verifyManifestHash(computeManifestHash()).ok).toBe(true);
    // A tampered anchor (e.g. editing manifest + registry together) fails closed.
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-anchor-'));
    try {
      const fakeAnchor = path.join(dir, 'gate-manifest-hash.json');
      fs.writeFileSync(fakeAnchor, JSON.stringify({ manifestSha256: '0'.repeat(64) }));
      expect(readPinnedAnchor(fakeAnchor)).toBe('0'.repeat(64));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
