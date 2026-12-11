/**
 * @test REQ-937 One enumerator owns how the tree is asked for.
 * @intent Six modules used to run `git ls-files` themselves. Five were missing
 *         `maxBuffer`; `gate-scope.ts` and `gate-runner.js` each carried exactly
 *         the option the other lacked. The consequences became #909, #926 and
 *         #937 -- three issues, one cause: nobody owned the question "how do we
 *         ask git for the tracked tree".
 *
 *         These cases run against REAL repositories rather than mocking
 *         `child_process`. Mocking a `.cjs` module's `require` from an ESM test
 *         does not take effect, and a mock that silently does nothing is exactly
 *         the "check that proves nothing" this repository keeps removing. The
 *         options themselves are asserted by reading the module's source, which
 *         cannot drift from the behaviour the way a mock can.
 * @covers AC-937-06, AC-937-07, AC-937-08, AC-937-09
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IMPL = path.join(__dirname, '..', '..', 'src', 'npm-package', 'lib', 'enumerate-tracked.cjs');
const { enumerateTracked, MAX_BUFFER_BYTES, TIMEOUT_MS } = require(IMPL);

/** A committed repository holding the given paths. */
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enum-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null');
    for (const rel of files) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'x\n');
    }
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

describe('#937 the enumerator decides the git options once', () => {
  it('AC-937-06: the module itself carries a large buffer and a bounded timeout', () => {
    // Asserted from the source because the values ARE the contract here: a caller
    // cannot see them, and the whole point is that nobody re-derives them.
    expect(MAX_BUFFER_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    expect(TIMEOUT_MS).toBeGreaterThan(0);
    expect(TIMEOUT_MS).toBeLessThanOrEqual(60_000);

    const source = fs.readFileSync(IMPL, 'utf8');
    expect(source).toMatch(/maxBuffer:\s*MAX_BUFFER_BYTES/);
    expect(source).toMatch(/timeout:\s*TIMEOUT_MS/);
  })

  it('AC-937-07: it asks for the NUL-separated form', () => {
    // Only `-z` survives a filename containing a newline. Three independent
    // split('\n') variants each turned such a file into two entries, one of which
    // does not exist.
    expect(fs.readFileSync(IMPL, 'utf8')).toMatch(/'ls-files',\s*'-z'/);
  })

  it('AC-937-08: an unreadable tree is null, not an empty list', () => {
    // "Tracks nothing" is a fact; "could not ask" is not. Collapsing them is how
    // #937 reported a whole-tree scan over zero files.
    expect(enumerateTracked('/definitely/not/a/repository/xyz')).toBeNull();
  })

  it('AC-937-09: a real repository lists its tree, relative and absolute', () => {
    const dir = makeRepo(['a.ts', 'b/c.ts', 'docs/readme.md']);
    try {
      expect(enumerateTracked(dir).sort()).toEqual(['a.ts', 'b/c.ts', 'docs/readme.md']);
      const absolute = enumerateTracked(dir, 'absolute');
      expect(absolute.every((p) => path.isAbsolute(p))).toBe(true);
      expect(absolute.length).toBe(3);
      // Pathspecs narrow the listing without changing how it is read.
      expect(enumerateTracked(dir, 'relative', ['*.ts']).sort()).toEqual(['a.ts', 'b/c.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })

  it('AC-937-10: a filename containing a newline stays ONE path', () => {
    // The reason `-z` is not optional. `split('\n')` would report this as two
    // entries and one of them does not exist.
    const dir = makeRepo(['a.ts']);
    try {
      fs.writeFileSync(path.join(dir, 'we\nird.ts'), 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
      const paths = enumerateTracked(dir);
      expect(paths).toContain('we\nird.ts');
      expect(paths.length).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })
})
