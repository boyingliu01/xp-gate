/**
 * @test REQ-CHECK-BASELINE
 * @intent Baseline updates must be an explicit, atomic operation separate from
 *         the gate run that reads them, and must count warnings per check so a
 *         multi-check gate compares each check against its own baseline.
 * @covers AC-CHECKBASELINE-01 AC-CHECKBASELINE-02 AC-CHECKBASELINE-03 AC-CHECKBASELINE-04
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CheckBaselineError,
  buildBaselineFromResults,
  updateBaselineForCheck,
  writeBaselineFile,
} = require('../check-baseline.js');
const { handleBaseline } = require('../baseline.js');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-baseline-'));
  tempDirs.push(dir);
  return dir;
}

/** Write a JSON fixture, reporting which file failed. */
function writeJsonFile(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data));
  } catch (err) {
    throw new Error(`cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Read a JSON fixture back, reporting which file failed. */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('REQ-CHECK-BASELINE baseline lifecycle', () => {
  it('AC-CHECKBASELINE-01: counts warnings per check/file and ignores errors', () => {
    const baseline = buildBaselineFromResults({
      'eslint/incremental': {
        check: 'eslint',
        findings: [
          { file: 'src/a.ts', severity: 'warning' },
          { file: 'src/a.ts', severity: 'warning' },
          { file: 'src/b.ts', severity: 'warning' },
          { file: 'src/c.ts', severity: 'error' },
        ],
      },
      'tsc/incremental': {
        check: 'tsc',
        findings: [],
      },
    });
    expect(baseline).toEqual({
      version: 1,
      checks: { eslint: { 'src/a.ts': 2, 'src/b.ts': 1 }, tsc: {} },
    });

    expect(() => buildBaselineFromResults(null)).toThrow(CheckBaselineError);
    expect(() => buildBaselineFromResults({ k: { check: 'eslint', findings: 'nope' } })).toThrow(CheckBaselineError);
    expect(() =>
      buildBaselineFromResults({ k: { check: '', findings: [] } }),
    ).toThrow(CheckBaselineError);
    expect(() =>
      buildBaselineFromResults({ k: { check: 'eslint', findings: [{ severity: 'warning' }] } }),
    ).toThrow(CheckBaselineError);
  });

  it('AC-CHECKBASELINE-02: updates one check, removes zero entries, keeps other checks', () => {
    const existing = { version: 1, checks: { eslint: { 'a.ts': 3 }, tsc: { 'b.ts': 2 } } };
    const updated = updateBaselineForCheck(existing, 'eslint', { 'a.ts': 0, 'c.ts': 1 });
    expect(updated).toEqual({ version: 1, checks: { eslint: { 'c.ts': 1 }, tsc: { 'b.ts': 2 } } });
    // Original is untouched.
    expect(existing).toEqual({ version: 1, checks: { eslint: { 'a.ts': 3 }, tsc: { 'b.ts': 2 } } });

    const removed = updateBaselineForCheck(updated, 'eslint', { 'c.ts': 0 });
    expect(removed).toEqual({ version: 1, checks: { tsc: { 'b.ts': 2 } } });

    const fresh = updateBaselineForCheck(undefined, 'eslint', { 'x.ts': 2 });
    expect(fresh).toEqual({ version: 1, checks: { eslint: { 'x.ts': 2 } } });

    expect(() => updateBaselineForCheck(existing, 'eslint', { 'a.ts': -1 })).toThrow(CheckBaselineError);
    expect(() => updateBaselineForCheck(existing, '', {})).toThrow(CheckBaselineError);
  });

  it('AC-CHECKBASELINE-04: xp-gate baseline update writes a per-check baseline from --counts-file', async () => {
    const dir = tempDir();
    const counts = path.join(dir, 'counts.json');
    writeJsonFile(counts, { 'src/a.ts': 2 });
    const file = path.join(dir, 'base.json');
    const rc = await handleBaseline(['update', 'eslint', file, '--counts-file', counts]);
    expect(rc).toBe(0);
    expect(readJsonFile(file)).toEqual({
      version: 1,
      checks: { eslint: { 'src/a.ts': 2 } },
    });
    // No check id -> usage error.
    expect(await handleBaseline(['update'])).toBe(1);
  });

  it('AC-CHECKBASELINE-03: writes atomically and round-trips', () => {
    const dir = tempDir();
    const file = path.join(dir, '.xp-gate', 'base.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const baseline = { version: 1, checks: { eslint: { 'src/a.ts': 2 } } };
    const written = writeBaselineFile(file, baseline);
    expect(written).toBe(baseline);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(baseline);
    // Temp file cleaned up by rename.
    expect(fs.readdirSync(path.dirname(file))).toEqual(['base.json']);

    expect(() => writeBaselineFile(file, { version: 2, checks: {} })).toThrow(CheckBaselineError);
    expect(() => writeBaselineFile('', baseline)).toThrow(CheckBaselineError);
  });
});
