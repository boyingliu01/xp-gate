/**
 * @test REQ-936
 * @intent Gate 3's TS path ignored `.ccn-baseline.json`, so a commit BLOCKED
 *         under `check --all` and PASSED under the pre-commit hook. These tests
 *         pin the ratchet semantics ported from the shell gate: registered
 *         functions may improve but never worsen; new functions face the
 *         absolute warn/block thresholds; duplicate/anonymous names are keyed
 *         by line; and zero rows is UNVERIFIED, never clean.
 * @covers AC-936-01, AC-936-02, AC-936-03, AC-936-04, AC-936-05
 */
import { describe, it, expect } from 'vitest';
import {
  gradeRatchet, ratchetKey, countRatchetNames, readBaseline, hasBaselineFile, parseRatchetRows,
  isProductionRatchetPath, baselineGrowthFindings, baselineGrowthForRoot, type RatchetRow,
} from '../ccn-ratchet';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('REQ-936 CCN ratchet parity', () => {
  it('AC-936-01: a registered function may stay or improve but not worsen', () => {
    const baseline = new Map([['src/a.ts::work', 12], ['src/a.ts::other', 12]]);
    const rows: RatchetRow[] = [
      { key: '', name: 'work', ccn: 13, file: 'src/a.ts', line: 1 },
      { key: '', name: 'other', ccn: 11, file: 'src/a.ts', line: 2 },
    ];
    const verdicts = gradeRatchet(rows, baseline);
    expect(verdicts[0].kind).toBe('BLOCK');
    expect(verdicts[0].baseline).toBe(12);
    expect(verdicts[1].kind).toBe('LOWER');
  });

  it('AC-936-02: new functions use warn/block thresholds, not the baseline', () => {
    const rows: RatchetRow[] = [
      { key: '', name: 'clean', ccn: 3, file: 'src/a.ts', line: 1 },
      { key: '', name: 'warn', ccn: 7, file: 'src/a.ts', line: 2 },
      { key: '', name: 'bad', ccn: 12, file: 'src/a.ts', line: 3 },
    ];
    const verdicts = gradeRatchet(rows, new Map());
    expect(verdicts.map((v) => v.kind)).toEqual(['OK', 'WARN', 'BLOCK']);
  });

  it('AC-936-03: duplicate names are keyed by line so rows do not share an entry', () => {
    const rows: RatchetRow[] = [
      { key: '', name: 'dup', ccn: 12, file: 'src/a.ts', line: 10 },
      { key: '', name: 'dup', ccn: 9, file: 'src/a.ts', line: 20 },
    ];
    const counts = countRatchetNames(rows);
    expect(ratchetKey('src/a.ts', 'dup', 10, counts)).toBe('src/a.ts::dup@10');
    expect(ratchetKey('src/a.ts', 'dup', 20, counts)).toBe('src/a.ts::dup@20');
    // Baseline holds only the first; the second must be graded as NEW (9 -> WARN).
    const verdicts = gradeRatchet(rows, new Map([['src/a.ts::dup@10', 12]]));
    expect(verdicts[0].kind).toBe('OK');
    expect(verdicts[1].kind).toBe('WARN');
  });

  it('AC-936-04: anonymous callbacks key by position', () => {
    const counts = countRatchetNames([
      { key: '', name: '(anonymous)', ccn: 2, file: 'src/a.ts', line: 5 },
    ]);
    expect(ratchetKey('src/a.ts', '(anonymous)', 5, counts)).toBe('src/a.ts::(anonymous)@5');
  });

  it('AC-936-05: zero rows is UNVERIFIED, never clean', () => {
    const verdicts = gradeRatchet([], new Map());
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0].kind).toBe('UNVERIFIED');
  });

  it('AC-936-06: missing or unparseable baseline yields empty map', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-'));
    try {
      expect(readBaseline(dir).size).toBe(0);
      fs.writeFileSync(path.join(dir, '.ccn-baseline.json'), '{bad json');
      expect(readBaseline(dir).size).toBe(0);
      fs.writeFileSync(path.join(dir, '.ccn-baseline.json'), JSON.stringify({ entries: { 'a::b': 3 } }));
      expect(readBaseline(dir).get('a::b')).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('baseline growth: flags new entries above the block threshold and raised entries', () => {
    const previous = new Map([['src/a.ts::kept', 12], ['src/a.ts::raised', 11]]);
    const current = new Map([
      ['src/a.ts::kept', 12],
      ['src/a.ts::raised', 13],
      ['src/a.ts::newHigh', 14],
      ['src/a.ts::newMedium', 8],
    ]);
    const findings = baselineGrowthFindings(previous, current);
    expect(findings).toEqual([
      { key: 'src/a.ts::raised', kind: 'increased', previous: 11, current: 13 },
      { key: 'src/a.ts::newHigh', kind: 'new', current: 14 },
    ]);
    expect(baselineGrowthFindings(previous, new Map([['src/a.ts::kept', 12]]))).toEqual([]);
  });

  it('baseline growth via git: reads the HEAD baseline from git and catches a refreshed high-CCN entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-growth-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
      fs.writeFileSync(path.join(dir, '.ccn-baseline.json'), JSON.stringify({ entries: { 'src/a.ts::old': 12 } }));
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base'], { cwd: dir });
      fs.writeFileSync(path.join(dir, '.ccn-baseline.json'), JSON.stringify({ entries: { 'src/a.ts::old': 12, 'src/a.ts::newHigh': 20 } }));
      expect(baselineGrowthForRoot(dir)).toEqual([{ key: 'src/a.ts::newHigh', kind: 'new', current: 20 }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a present empty baseline as an active ratchet and fails closed on unreadable ones', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-'));
    const file = path.join(dir, '.ccn-baseline.json');
    try {
      expect(hasBaselineFile(dir)).toBe(false);
      fs.writeFileSync(file, JSON.stringify({ entries: {} }));
      expect(hasBaselineFile(dir)).toBe(true);
      // Empty entries are graded as new code, never as "no baseline".
      const verdicts = gradeRatchet(
        [{ key: '', name: 'fresh', ccn: 11, file: 'src/a.ts', line: 1 }],
        readBaseline(dir),
      );
      expect(verdicts[0].kind).toBe('BLOCK');
      // Malformed and unreadable files remain present; the caller stays on the
      // ratchet path instead of falling back to absolute thresholds.
      fs.writeFileSync(file, '{bad json');
      expect(hasBaselineFile(dir)).toBe(true);
      fs.chmodSync(file, 0o000);
      expect(hasBaselineFile(dir)).toBe(true);
    } finally {
      try { fs.chmodSync(file, 0o600); } catch { /* file may not exist */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * @test REQ-936
   * @intent CSV parsing must produce the keys the baseline uses (file::name),
   *         or every recorded function would be graded as new — the silent
   *         mismatch the shell ratchet hit before its column-contract fix.
   * @covers AC-936-07
   */
  it('AC-936-07: parses lizard CSV into ratchet rows with file/name/line', () => {
    const csv = [
      '10,7,30,1,10,"src/a.ts@1-10@work","src/a.ts","work","work ( )",1,10',
      'bad-row',
    ].join('\n');
    const rows = parseRatchetRows(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: 'src/a.ts', name: 'work', ccn: 7, line: 1 });
  });

  it('grades only production paths, matching the ccn-report buckets', () => {
    expect(isProductionRatchetPath('src/gates/gate-3.ts')).toBe(true);
    expect(isProductionRatchetPath('tests/meta-gate/run.mjs')).toBe(false);
    expect(isProductionRatchetPath('src/npm-package/lib/gate-runner.js')).toBe(false);
    expect(isProductionRatchetPath('plugins/dsh/src/client.ts')).toBe(false);
    expect(isProductionRatchetPath('src/a.test.ts')).toBe(false);
  });

  /**
   * @test REQ-936
   * @intent AR-01: the TS port must AGREE with the canonical shell-side
   *         baselineKey()/countNames() in scripts/ccn-report.cjs — a third
   *         copy with no parity test can diverge and give opposite verdicts,
   *         which is the very defect #936 exists to close.
   * @covers AC-936-08
   */
  it('AC-936-08: TS ratchetKey matches canonical baselineKey', () => {
    const canonical = require('../../../scripts/ccn-report.cjs');
    const fixtures = [
      { file: 'src/a.ts', name: 'work', line: 1 },
      { file: 'src/a.ts', name: '(anonymous)', line: 20 },
      { file: 'src/b.ts', name: 'dup', line: 5 },
      { file: 'src/b.ts', name: 'dup', line: 9 },
    ];
    const counts = countRatchetNames(fixtures.map((f) => ({
      ...f, key: '', ccn: 1,
    })));
    const canonicalCounts = canonical.countNames(fixtures);
    for (const f of fixtures) {
      const baseKey = `${f.file}::${f.name}`;
      const expected = canonical.baselineKey(f, canonicalCounts);
      const actual = ratchetKey(f.file, f.name, f.line, counts);
      expect(actual, `key for ${baseKey}@${f.line}`).toBe(expected);
    }
  });
});

describe('ccn-ratchet helper extraction edge cases (CCN paydown)', () => {
  it('readBaseline ignores non-numeric and non-finite entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccn-ratchet-'));
    try {
      fs.writeFileSync(path.join(dir, '.ccn-baseline.json'), JSON.stringify({
        entries: { 'a::f': 7, 'a::g': '8', 'a::h': null, 'a::i': 9, 'a::j': 3.5 },
      }));
      const m = readBaseline(dir);
      expect(m.get('a::f')).toBe(7);
      expect(m.get('a::i')).toBe(9);
      expect(m.get('a::j')).toBe(3.5);
      expect(m.has('a::g')).toBe(false);
      expect(m.has('a::h')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parseRatchetRows keeps only numeric CCN rows and normalizes paths', () => {
    const csv = '9,7,x,x,x,x,"src\\a.ts","f",x,10,x\n9,abc,x,x,x,x,"src\\b.ts","g",x,11,x';
    const rows = parseRatchetRows(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'f', ccn: 7, file: 'src/a.ts', line: 10 });
  });

  it('gradeRatchet preserves all five verdict kinds', () => {
    const rows = [
      { key: '', name: 'worse', ccn: 13, file: 'a.ts', line: 1 },
      { key: '', name: 'better', ccn: 11, file: 'a.ts', line: 2 },
      { key: '', name: 'same', ccn: 12, file: 'a.ts', line: 3 },
      { key: '', name: 'newBlock', ccn: 11, file: 'a.ts', line: 4 },
      { key: '', name: 'newWarn', ccn: 7, file: 'a.ts', line: 5 },
      { key: '', name: 'newOk', ccn: 2, file: 'a.ts', line: 6 },
    ];
    const baseline = new Map([['a.ts::worse', 12], ['a.ts::better', 12], ['a.ts::same', 12]]);
    const verdicts = gradeRatchet(rows, baseline);
    expect(verdicts.map(v => v.kind)).toEqual(['BLOCK', 'LOWER', 'OK', 'BLOCK', 'WARN', 'OK']);
    expect(gradeRatchet([], baseline)[0].kind).toBe('UNVERIFIED');
  });

  it('baseline entries at or below the block threshold do not ratchet or restrict', () => {
    const rows: RatchetRow[] = [
      { key: '', name: 'low', ccn: 9, file: 'a.ts', line: 1 },
      { key: '', name: 'lowOk', ccn: 4, file: 'a.ts', line: 2 },
      { key: '', name: 'cross', ccn: 11, file: 'a.ts', line: 3 },
    ];
    const baseline = new Map([['a.ts::low', 8], ['a.ts::lowOk', 2], ['a.ts::cross', 4]]);
    const verdicts = gradeRatchet(rows, baseline);
    expect(verdicts[0].kind).not.toBe('BLOCK');
    expect(verdicts[1].kind).toBe('OK');
    expect(verdicts[2].kind).toBe('BLOCK');
  });
});
