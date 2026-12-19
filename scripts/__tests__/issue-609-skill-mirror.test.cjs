/**
 * @test REQ-609
 * @intent #609 review AR-02: audit-field validation lives in one canonical
 *         skill script plus five tracked mirrors. Manual sync is not a
 *         guarantee — this test pins byte-identity so a future edit cannot
 *         silently change validation in one platform only.
 * @covers AC-609-02
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const CANONICAL = 'skills/delphi-review/scripts/verify-consensus.sh';
const MIRRORS = [
  'plugins/qoder/skills/delphi-review/scripts/verify-consensus.sh',
  'src/npm-package/plugins/claude-code/skills/delphi-review/scripts/verify-consensus.sh',
  'src/npm-package/plugins/dsh/skills/delphi-review/scripts/verify-consensus.sh',
  'src/npm-package/plugins/opencode/skills/delphi-review/scripts/verify-consensus.sh',
  'src/npm-package/plugins/qoder/skills/delphi-review/scripts/verify-consensus.sh',
];

function sha(rel) {
  try {
    return crypto.createHash('md5').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
  } catch (err) {
    // A missing mirror is a real drift failure, not a reason to skip — surface
    // the path so the assertion points at the actual problem.
    throw new Error(`cannot read ${rel}: ${err.message}`);
  }
}

describe('REQ-609 verify-consensus mirror parity', () => {
  it('AC-609-02: all tracked mirrors match the canonical script', () => {
    const canonical = sha(CANONICAL);
    for (const mirror of MIRRORS) {
      expect(sha(mirror), `${mirror} drifted from canonical`).toBe(canonical);
    }
  });

  it('AC-609-02: canonical validates audit fields (anti-vacuity)', () => {
    // The canonical must actually contain the field checks, or the parity
    // test above would pin five identical copies of a no-op.
    const text = fs.readFileSync(path.join(ROOT, CANONICAL), 'utf8');
    for (const field of ['model', 'prompt_version', 'attempts', 'cost', 'context_sources']) {
      expect(text).toContain(`'${field}' in data`);
    }
  });
});
