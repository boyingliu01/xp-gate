/**
 * @test REQ-928 The verdict-literal scanner finds all three literal forms.
 * @intent The design review measured the forms that occur in this repo and
 *         rejected a regex for missing two of them:
 *
 *             return { status: 'SKIP', messages, exitCode: 0 };   // one line
 *                 status: 'WARN',                                 // wrapped
 *             writeObject({ status: "current" })                  // double quotes
 *
 *         These cases pin the AST scanner against those shapes, plus the two
 *         reverse judgements that keep it from reporting everything:
 *
 *           - `status: someVariable` is a FORWARD, not a construction;
 *           - `status: 'current'` in an unrelated cache object is not a verdict.
 *
 *         Without the second, the scanner reported 130+ spreads across code that
 *         has nothing to do with gates — a check that noisy is one nobody reads.
 * @covers AC-928-13, AC-928-14, AC-928-15
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCANNER = path.join(__dirname, '..', 'check-verdict-literals.cjs');

/** Run the scanner over a fixture repo built from `files`. */
function scanFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-lit-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null');
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    git('add', '-A');
    return execFileSync('node', [SCANNER], { cwd: dir, encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('#928 the verdict-literal scanner', () => {
  it('AC-928-13: finds single-line, wrapped and double-quoted verdict literals', () => {
    const out = scanFixture({
      'a.ts': [
        "function a(messages: string[]) { return { status: 'SKIP', messages, exitCode: 0 }; }",
        'function b(messages: string[]) {',
        '  return {',
        "    status: 'WARN',",
        '    messages,',
        '    exitCode: 0,',
        '  };',
        '}',
        'function c(messages: string[]) { return { status: "BLOCK", messages, exitCode: 1 }; }',
      ].join('\n'),
    });

    expect(out).toMatch(/a\.ts: 1, 3, 9/);
  })

  it('AC-928-14: does NOT report a forwarded variable', () => {
    // `status: verdict.status` is the correct way to relay a verdict, and
    // flagging it would push people away from the constructor, not toward it.
    const out = scanFixture({
      'b.ts': "function f(v: {status: string}) { return { status: v.status, messages: [], exitCode: 0 }; }",
    });

    expect(out).toMatch(/No gate verdicts/);
  })

  it('AC-928-15: does NOT report an unrelated status field', () => {
    // A cache entry has a `status` too. Only VERDICT values count.
    const out = scanFixture({
      'c.ts': 'function f() { return { status: "current", ts: 1 }; }',
    });

    expect(out).toMatch(/No gate verdicts/);
  })
})
