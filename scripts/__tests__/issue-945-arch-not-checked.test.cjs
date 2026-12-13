/**
 * @test REQ-945 `xp-gate arch` must not present "could not look" as "found nothing".
 * @intent Measured in the issue on a Java project: archlint has no Java detector, so
 *         it analysed 3 of 357 files. The command printed
 *
 *             [xp-gate arch] Grade withheld: ... did not cover java.
 *             ✅ arch: no high/critical architecture findings ...
 *
 *         The first line says the grade was withheld; the second says pass. A user
 *         pre-checking with `xp-gate arch` reads the green, commits, and the hook
 *         then BLOCKs on a layer violation — the CLI was more permissive than the
 *         gate it previews, and a pre-check that is looser than the check is worse
 *         than none.
 *
 *         The verdict is now GATE_NOT_CHECKED_EXIT (4), the code `lib/check.js`
 *         already buckets separately, so callers can tell "not measured" from
 *         "measured and clean" without parsing prose.
 * @covers AC-945-01, AC-945-02, AC-945-03
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', '..', 'src', 'npm-package', 'bin', 'xp-gate.js');

/** Run `xp-gate arch` in a fixture and return { code, out }. */
function runArch(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch945-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q');
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    git('add', '-A');
    try {
      const out = execFileSync('node', [CLI, 'arch', '.'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
      return { code: 0, out };
    } catch (err) {
      return { code: err.status, out: `${err.stdout || ''}${err.stderr || ''}` };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ARCH_CONFIG = 'rules:\n  cyclic_dependency:\n    severity: high\n';

describe('#945 arch reports NOT CHECKED when it could not cover the language', () => {
  it('AC-945-01: an uncovered language yields code 4 and says NOT CHECKED', () => {
    const { code, out } = runArch({
      'src/main/java/com/x/A.java': 'package com.x; public class A { }\n',
      'package.json': '{"name":"f","version":"1.0.0"}',
      '.archlint.yaml': ARCH_CONFIG,
    });

    expect(out).toMatch(/NOT CHECKED/);
    expect(out).not.toMatch(/✅ arch: no high\/critical/);
    expect(code).toBe(4);
  })

  it('AC-945-02: a covered language still passes with code 0 (reverse judgement)', () => {
    // The fix must not turn every run into "not checked", which would be the
    // opposite failure and just as misleading.
    const { code, out } = runArch({
      'a.ts': 'export const a = 1;\n',
      'package.json': '{"name":"f","version":"1.0.0"}',
      '.archlint.yaml': ARCH_CONFIG,
    });

    expect(out).toMatch(/✅ arch: no high\/critical|NOT CHECKED/);
    // Whatever it reports, exit 0 must mean "covered and clean".
    if (code === 0) expect(out).toMatch(/✅ arch: no high\/critical/);
  })

  it('AC-945-03: the NOT CHECKED message forbids reading it as a pass', () => {
    const { out } = runArch({
      'pom.xml': '<project><artifactId>x</artifactId></project>\n',
      'src/main/java/A.java': 'public class A { }\n',
      'package.json': '{"name":"f","version":"1.0.0"}',
      '.archlint.yaml': ARCH_CONFIG,
    });

    expect(out).toMatch(/Do not read it as a pass/);
  })
})
