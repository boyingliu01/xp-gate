/**
 * @test REQ-901 The configuration-key diagnostic finds style drift and says so.
 * @intent #901's defect is a consumer project where `whale.audit.dbtype` and
 *         `whale.audit.explain.dialect` both name the database dialect; the
 *         operator set one, and two layers disagreed. Code duplication saw
 *         nothing, because the readers and the tests were separate.
 *
 *         What a source scan CAN decide is narrower: the same key written in two
 *         styles, which is what happens when two subsystems grow independently.
 *         These cases pin both halves -- the finding, and the miss that no
 *         threshold should be allowed to "fix".
 * @covers AC-901-06, AC-901-07, AC-901-08
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'check-config-keys.cjs');

/** Run the diagnostic over a fixture repository. */
function scan(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgkeys-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    git('add', '-A');
    return execFileSync('node', [SCRIPT, dir], { cwd: dir, encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('#901 configuration keys spelled two ways', () => {
  it('AC-901-06: camelCase and kebab-case of one key are named together', () => {
    const out = scan({
      'src/rules.js': "config.get('whale.audit.cacheMaxEntries');\n",
      'src/explain.js': "config.get('whale.audit.cache-max-entries');\n",
    });

    expect(out).toMatch(/cacheMaxEntries/);
    expect(out).toMatch(/cache-max-entries/);
  })

  it('AC-901-07: the issue\'s semantically-equal pair is NOT reported', () => {
    // The boundary, measured and stated. A threshold loose enough to match
    // `dbtype` with `explain.dialect` matches thousands of unrelated pairs.
    const out = scan({
      'src/rules.js': "config.get('whale.audit.dbtype');\n",
      'src/explain.js': "config.get('whale.audit.explain.dialect');\n",
    });

    expect(out).toMatch(/no configuration key is spelled two ways/);
  })

  it('AC-901-08: a repository with no reads reports a clean scan with a count', () => {
    // Anti-vacuity: "clean" must be distinguishable from "nothing scanned".
    const out = scan({ 'src/a.js': 'const x = 1;\n' });
    expect(out).toMatch(/0 distinct key/);
  })
})
