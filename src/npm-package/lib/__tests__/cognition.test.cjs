/**
 * @test REQ-748
 * @intent `xp-gate cognition` is an advisory CCN × CogC divergence report.
 *         These tests pin the pure parsing/view logic without a real lizard
 *         run, including the two divergence directions, degraded-language
 *         exclusion from rankings, and the suspect_parse marker (#748).
 * @covers AC-748-01, AC-748-02, AC-748-03, AC-748-04
 */
'use strict';

const { parseCognitiveCsv, cognitionViews, tierOf, formatText, validateCogcSchema, handleCognition } = require('../cognition.js');

/** Build a lizard -Ecognitive CSV row: NLOC,CCN,tokens,params,length,loc,path,name,signature,start,end,CogC. */
function row({ nloc = 10, ccn = 2, cogc = 1, path = 'src/a.ts', name = 'f', start = 1 } = {}) {
  return `${nloc},${ccn},20,1,${nloc},"${name}@${start}-${start + nloc}@${path}","${path}","${name}","${name} ( )",${start},${start + nloc},${cogc}`;
}

describe('REQ-748 cognition parsing', () => {
  it('AC-748-01: parses CogC from the 12th column and skips malformed rows', () => {
    const csv = [row({ nloc: 12, ccn: 3, cogc: 25, name: 'hard' }), 'garbage', ''].join('\n');
    const rows = parseCognitiveCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ nloc: 12, ccn: 3, cogc: 25, name: 'hard', path: 'src/a.ts' });
  });

  it('AC-748-02: CogC Top N plus both divergence directions', () => {
    const rows = [
      { nloc: 30, ccn: 2, cogc: 30, path: 'src/a.ts', name: 'hardRead' }, // A: CCN misses
      { nloc: 20, ccn: 8, cogc: 2, path: 'src/b.ts', name: 'flatBranchy' }, // B: CCN over-reports
      { nloc: 10, ccn: 2, cogc: 1, path: 'src/c.ts', name: 'normal' },
    ].map(row);
    const views = cognitionViews(parseCognitiveCsv(rows.join('\n')), { top: 2 });
    expect(views.top.map((r) => r.name)).toEqual(['hardRead', 'flatBranchy']);
    expect(views.divergenceA.map((r) => r.name)).toEqual(['hardRead']);
    expect(views.divergenceB.map((r) => r.name)).toEqual(['flatBranchy']);
  });

  it('AC-748-03: degraded languages are excluded from rankings but still reported', () => {
    const rows = [
      row({ nloc: 10, ccn: 2, cogc: 40, path: 'src/a.ts', name: 'trusted' }),
      row({ nloc: 10, ccn: 2, cogc: 40, path: 'src/b.lua', name: 'degraded' }),
    ].join('\n');
    const views = cognitionViews(parseCognitiveCsv(rows), { top: 5 });
    expect(views.top.map((r) => r.name)).toEqual(['trusted']);
    expect(views.degraded.map((r) => r.name)).toEqual(['degraded']);
    expect(tierOf('src/b.lua')).toBe('degraded');
    expect(tierOf('src/a.ts')).toBe('trusted');
  });

  it('AC-748-04: suspect_parse marker for CogC=0/CCN=1/large NLOC', () => {
    const rows = [
      row({ nloc: 80, ccn: 1, cogc: 0, name: 'suspect' }),
      row({ nloc: 10, ccn: 1, cogc: 0, name: 'small' }),
    ].join('\n');
    const views = cognitionViews(parseCognitiveCsv(rows), { top: 5 });
    expect(views.suspects.map((r) => r.name)).toEqual(['suspect']);
    expect(formatText(views)).toMatch(/suspect_parse.*1/);
  });
});

describe('REQ-748 cognition CLI wiring', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const CLI = path.resolve(__dirname, '../../bin/xp-gate.js');

  it('AC-748-05: the command is registered and always exits 0', () => {
    const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 15000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/cognition/);

    const run = spawnSync(process.execPath, [CLI, 'cognition', '--paths', 'src/gates/common.ts'], {
      cwd: path.resolve(__dirname, '../../../..'), encoding: 'utf8', timeout: 60000,
    });
    // Advisory command: a successful scan, a parse issue, or lizard missing all
    // exit 0 — the command never blocks (NOT MEASURABLE is still a clean exit).
    expect(run.status).toBe(0);
    expect(run.stdout.length).toBeGreaterThan(0);
  });

  /**
   * @test REQ-748
   * @intent #748 review AR-01/FC-01: a fixed CogC column must be validated, and
   *         a missing/failed lizard must yield a STRUCTURED NOT MEASURABLE in
   *         JSON (not a bare exit 0 with prose only), while still exiting 0.
   * @covers AC-748-06, AC-748-07
   */
  it('AC-748-06: rejects CSV without the cognitive column', () => {
    const eleven = '1,2,20,1,10,"f@1-10@a.ts","a.ts","f","f ( )",1,10';
    expect(validateCogcSchema(eleven)).toBe(false);
    expect(validateCogcSchema(row({}))).toBe(true);
    // AR-03: a future lizard adding trailing columns must still validate.
    expect(validateCogcSchema(row({}) + ',extra-column')).toBe(true);
  });

  /**
   * @test REQ-748
   * @intent #748 review AR-01: coverage metadata must make it explicit that
   *         rankings cover only trusted-language rows, so `status: ok` cannot
   *         read as "everything was ranked".
   * @covers AC-748-09
   */
  it('AC-748-09: reports ranked vs excluded coverage', () => {
    const rows = [
      row({ path: 'src/a.ts' }),
      row({ path: 'src/b.lua' }),
      row({ path: 'src/c.xyz' }),
    ].join('\n');
    const views = cognitionViews(parseCognitiveCsv(rows), { top: 5 });
    expect(views.rankedCount).toBe(1);
    expect(views.excludedCount).toBe(2);
    expect(formatText(views)).toMatch(/rankings cover 1\/3/);
  });

  it('AC-748-07: missing lizard -> structured NOT MEASURABLE, exit 0', () => {
    const logs = [];
    const orig = console.log;
    const origBin = process.env.XP_GATE_LIZARD_BIN;
    process.env.XP_GATE_LIZARD_BIN = '/nonexistent/lizard-binary-xyz';
    console.log = (s) => logs.push(s);
    let rc;
    try {
      rc = handleCognition(['--json']);
    } finally {
      console.log = orig;
      if (origBin === undefined) delete process.env.XP_GATE_LIZARD_BIN;
      else process.env.XP_GATE_LIZARD_BIN = origBin;
    }
    expect(rc).toBe(0);
    const parsed = JSON.parse(logs.join('\n'));
    expect(parsed.status).toBe('not_measurable');
    expect(parsed.reason).toMatch(/not installed/);
    expect(parsed.scanned).toBe(0);
  });
});
