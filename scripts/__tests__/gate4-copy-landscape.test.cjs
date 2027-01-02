/**
 * AC-482 (issue #482): G-PRINCIPLES has three near-duplicate scripts. Audit result
 * (this guard IS the disposition record — the issue demanded an explicit
 * qualification, not a silent fork):
 *
 *   githooks/gate-4.sh              — canonical, sourced by pre-commit when
 *                                     GATE_DIR resolves in-repo. NO --config:
 *                                     relies on the principles tool's cwd
 *                                     discovery of .principlesrc.
 *   (the old githooks/adapters/gate-4.sh duplicate was removed in the S6
 *   legacy deletion: one canonical copy ships to both install shapes.)
 *   githooks/gates/gate-4-principles.sh — DEAD copy: nothing sources it (only
 *                                     the installed README names it). It
 *                                     carries the #457-era ARRAY-form
 *                                     --config pointing at the git toplevel,
 *                                     an older/experimental resolution the
 *                                     live copies do not use.
 *
 * Invariants pinned below (cheap, vs. a dedup refactor that belongs to the
 * Sprint E cleanup line): (1) the LIVE copies must never grow an UNQUOTED
 * string --config (the word-splitting bug class #457 fixed); (2) the dead
 * copy, while it still exists, keeps its array form; (3) a dead copy must
 * not silently become live — any new source of gate-4-principles.sh is a
 * deliberate act that must update this guard.
 * Runs on the `npm test` (vitest) path (#484 lesson).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${rel}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('AC-482: gate-4 copy landscape stays qualified (#482)', () => {
  it('the gate-4 shell twin is gone; the TS scenario path is the only implementation', () => {
    // S6: githooks/gate-4.sh was deleted with the other shell twins. The
    // scenario handler in gate-runner.js calls the principles engine directly.
    expect(fs.existsSync(path.join(ROOT, 'githooks/gate-4.sh'))).toBe(false);
    const runner = read('src/npm-package/lib/gate-runner.js');
    expect(runner).toMatch(/require\('\.\/principles\.js'\)/);
    expect(runner).toMatch(/--format/);
  });

  it('the unreachable gates/ copy stays deleted (anti-resurrection)', () => {
    const p = path.join(ROOT, 'githooks/gates/gate-4-principles.sh');
    expect(fs.existsSync(p)).toBe(false);
  });

  it('gate-4-principles.sh stays dead unless this guard is updated (anti-resurrection)', () => {
    const hook = read('githooks/pre-commit');
    expect(hook).not.toMatch(/gate-4-principles\.sh/);
  });
});
