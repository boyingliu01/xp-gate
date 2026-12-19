/**
 * @test REQ-608
 * @intent Structured exception registry (指南 §16): entries must carry the
 *         required fields, core red lines must never be self-exempted, and
 *         expired/expiring entries must be reported (issue #608).
 * @covers AC-608-01, AC-608-02, AC-608-03, AC-608-04
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  EXCEPTIONS_FILE, RED_LINES, validateException, loadExceptions, expiryReport, handleExceptions,
} = require('../exceptions.js');

function validEntry(overrides = {}) {
  return {
    id: 'ex-1', rule: 'clean-code.long-function', reason: 'legacy hotspot',
    scope: 'src/legacy/**', risk: 'low', approver: 'team-lead',
    effective: '2026-01-01T00:00:00Z', expires: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('REQ-608 exception registry', () => {
  it('AC-608-01: a complete entry validates', () => {
    expect(validateException(validEntry())).toEqual([]);
  });

  it('AC-608-02: missing required fields are reported', () => {
    const problems = validateException({ id: 'x', rule: 'r' });
    expect(problems).toContain('missing reason');
    expect(problems).toContain('missing approver');
    expect(problems).toContain('missing expires');
  });

  it('AC-608-03: core red lines cannot be self-exempted', () => {
    for (const rule of RED_LINES) {
      const problems = validateException(validEntry({ rule }));
      expect(problems.some((p) => p.includes('core red line'))).toBe(true);
    }
  });

  it('AC-608-04: invalid date range is rejected', () => {
    const problems = validateException(validEntry({
      effective: '2027-01-01T00:00:00Z', expires: '2026-01-01T00:00:00Z',
    }));
    expect(problems.some((p) => p.includes('before effective'))).toBe(true);
  });

  it('AC-608-05: expiry report splits expired / expiring / active', () => {
    const now = new Date('2026-12-19T00:00:00Z');
    const entries = [
      validEntry({ id: 'expired', expires: '2026-01-01T00:00:00Z' }),
      validEntry({ id: 'soon', expires: '2026-12-25T00:00:00Z' }),
      validEntry({ id: 'active', expires: '2027-06-01T00:00:00Z' }),
    ];
    const report = expiryReport(entries, now, 30);
    expect(report.expired.map((e) => e.id)).toEqual(['expired']);
    expect(report.expiring.map((e) => e.id)).toEqual(['soon']);
    expect(report.active.map((e) => e.id)).toEqual(['active']);
  });

  it('AC-608-06: loads a registry from disk and flags invalid entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exceptions-'));
    try {
      const yaml = require('js-yaml');
      fs.mkdirSync(path.join(dir, '.xp-gate'), { recursive: true });
      fs.writeFileSync(path.join(dir, EXCEPTIONS_FILE), yaml.dump({
        exceptions: [validEntry({ id: 'good' }), { id: 'bad' }],
      }));
      const { exceptions, problems } = loadExceptions(dir);
      expect(exceptions.map((e) => e.id)).toEqual(['good']);
      expect(problems.some((p) => p.includes('missing reason'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-608-07: missing registry is not an error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exceptions-'));
    try {
      const result = loadExceptions(dir);
      expect(result.exceptions).toEqual([]);
      expect(result.problems).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-608-08: CLI fails closed on invalid registry, exits 0 when clean', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exceptions-cli-'));
    try {
      const logs = [];
      const orig = console.log;
      console.log = (s) => logs.push(s);
      let cleanRc;
      try { cleanRc = handleExceptions(['--json', '--dir', dir]); }
      finally { console.log = orig; }
      // Absent registry is valid (no exceptions), exit 0, present=false.
      expect(cleanRc).toBe(0);
      expect(JSON.parse(logs.join('\n')).present).toBe(false);

      // Now write an invalid registry (duplicate id) — must exit 1.
      const yaml = require('js-yaml');
      fs.mkdirSync(path.join(dir, '.xp-gate'), { recursive: true });
      fs.writeFileSync(path.join(dir, EXCEPTIONS_FILE), yaml.dump({
        exceptions: [validEntry({ id: 'dup' }), validEntry({ id: 'dup' })],
      }));
      const badLogs = [];
      console.log = (s) => badLogs.push(s);
      let badRc;
      try { badRc = handleExceptions(['--json', '--dir', dir]); }
      finally { console.log = orig; }
      expect(badRc).toBe(1);
      expect(JSON.parse(badLogs.join('\n')).problems.some((p) => p.includes('duplicate'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-608-09: expired entries fail closed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exceptions-expired-'));
    try {
      const yaml = require('js-yaml');
      fs.mkdirSync(path.join(dir, '.xp-gate'), { recursive: true });
      fs.writeFileSync(path.join(dir, EXCEPTIONS_FILE), yaml.dump({
        exceptions: [validEntry({ id: 'lapsed', expires: '2020-01-01T00:00:00Z' })],
      }));
      const orig = console.log;
      console.log = () => {};
      let rc;
      try { rc = handleExceptions(['--json', '--dir', dir]); }
      finally { console.log = orig; }
      expect(rc).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-608-14: --check validates a single id for the gate bridge', () => {
    // handleExceptions with --check calls process.exit; stub it to capture.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exceptions-check-'));
    try {
      const yaml = require('js-yaml');
      fs.mkdirSync(path.join(dir, '.xp-gate'), { recursive: true });
      fs.writeFileSync(path.join(dir, EXCEPTIONS_FILE), yaml.dump({
        exceptions: [validEntry({ id: 'ok-id' })],
      }));
      const origExit = process.exit;
      const origLog = console.log;
      let rc;
      process.exit = (code) => { rc = code; };
      console.log = () => {};
      try {
        handleExceptions(['--check', 'ok-id', '--dir', dir]);
        expect(rc).toBe(0);
        handleExceptions(['--check', 'missing-id', '--dir', dir]);
        expect(rc).toBe(1);
        // Registry error maps to 3 -> shell validator maps to "unavailable" (2).
        fs.writeFileSync(path.join(dir, EXCEPTIONS_FILE), '{bad: [');
        handleExceptions(['--check', 'ok-id', '--dir', dir]);
        expect(rc).toBe(3);
      } finally { process.exit = origExit; console.log = origLog; }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
