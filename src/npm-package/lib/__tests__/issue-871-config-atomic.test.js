/**
 * @test REQ-871 The notice's state file must be written atomically.
 *
 * @intent Measured while verifying a different change: `star-notice-wiring`'s
 *         "does not print again on the same day" failed only under full-suite load,
 *         never on its own. The cause was not the test.
 *
 *         `writeConfig` did
 *
 *             fs.writeFileSync(configFile, json)
 *
 *         which TRUNCATES the file and then writes it. A reader that opens the file
 *         between those two moments sees a zero-length or half-written file.
 *         `readConfig` catches the parse error and returns `{}`, which is
 *         indistinguishable from "this user has never seen the notice" -- so the
 *         second invocation printed the notice again, exactly once, under load.
 *
 *         The failure is the familiar shape: a read that failed was reported as a
 *         clean absence. Both halves are fixed here -- the write becomes a rename,
 *         and a file that EXISTS but cannot be parsed is no longer treated as empty.
 *
 * @covers AC-871-AT-01, AC-871-AT-02, AC-871-AT-03
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { _test } = require('../star-notice.js');

describe('REQ-871 the notice state file is written atomically', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-atomic-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('AC-871-AT-01: writing goes through a temporary file and a rename', () => {
    // A rename is atomic on POSIX: a reader either sees the old file or the new
    // one, never a truncated one. Asserted by observation -- the target path must
    // never be opened for truncation.
    const target = path.join(dir, 'sub', 'xp-gate.json');
    const opened = [];
    const realOpen = fs.openSync;
    fs.openSync = function patched(p, flags, ...rest) {
      opened.push([p, flags]);
      return realOpen.call(this, p, flags, ...rest);
    };
    try {
      _test.writeConfig(target, { starNotice: { lastShownAt: 1 } });
    } finally {
      fs.openSync = realOpen;
    }
    const truncated = opened.filter(([p, flags]) => p === target && flags === 'w');
    expect(truncated).toEqual([]);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).starNotice.lastShownAt).toBe(1);
  });

  it('AC-871-AT-02: a half-written file is not read as "never shown"', () => {
    // The reader must not answer "empty" for a file it could not parse: that is
    // what re-showed the notice under load. A corrupt file is reported as corrupt.
    const target = path.join(dir, 'xp-gate.json');
    fs.writeFileSync(target, '{"starNotice": {"lastSh');
    const result = _test.readConfig(target);
    expect(result.corrupt).toBe(true);
  });

  it('AC-871-AT-03: a missing file is still just an empty config (reverse judgement)', () => {
    // "absent" and "unreadable" must stay distinguishable in BOTH directions: a
    // first-ever run has no file and must not be reported as corrupt.
    const result = _test.readConfig(path.join(dir, 'does-not-exist.json'));
    expect(result.corrupt).toBeUndefined();
    expect(result).toEqual({});
  });
});
