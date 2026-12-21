/**
 * @test REQ-734
 * @intent Simple sync-IO helper modules (rollback, uninstall-skill, audit-log)
 *         performed filesystem operations without error handling. A failed
 *         read/write crashed with an opaque error. Each flagged function now
 *         wraps its IO in try/catch with a contextual error preserving cause.
 * @covers AC-734-01, AC-734-02
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'src', 'npm-package', 'lib');

describe('simple sync IO error handling (contextual throws with cause)', () => {
  it('audit-log: readAllEntries wraps a real read failure with cause', () => {
    const { readAllEntries } = require(path.join(LIB, 'audit-log.ts'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-bad-'));
    try {
      // Sanity: Node's readFileSync on a directory throws on all platforms —
      // assert that first so the fixture is proven, not assumed.
      let raw;
      try { fs.readFileSync(dir, 'utf8'); } catch (err) { raw = err; }
      expect(raw, 'fixture must be unreadable on this platform').toBeDefined();
      let caught;
      try { readAllEntries(dir); } catch (err) { caught = err; }
      expect(caught, 'readAllEntries must throw for an unreadable path').toBeDefined();
      expect(caught.message).toMatch(/cannot read audit log/i);
      expect(caught.cause).toBeDefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('all three modules carry try/catch + cause at every flagged site', () => {
    const checks = [
      ['rollback.js', /cannot roll back|cannot back up/, 2],
      ['uninstall-skill.js', /cannot uninstall|cannot save config/, 2],
      ['audit-log.ts', /cannot (append|read|trim) audit/, 3],
    ];
    for (const [file, marker, minCatch] of checks) {
      const src = fs.readFileSync(path.join(LIB, file), 'utf8');
      expect(src, file).toMatch(marker);
      expect((src.match(/contextualError\(/g) || []).length, file).toBeGreaterThanOrEqual(minCatch);
    }
    // The shared helper preserves the original error as cause.
    const { contextualError } = require(path.join(LIB, 'io-error.js'));
    const cause = new Error('original');
    const wrapped = contextualError('did X', cause);
    expect(wrapped.message).toMatch(/did X/);
    expect(wrapped.cause).toBe(cause);
  });
});
