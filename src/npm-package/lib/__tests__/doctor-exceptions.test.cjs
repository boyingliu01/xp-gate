/**
 * @test REQ-608
 * @intent xp-gate doctor must surface the structured exception registry's
 *         health: an absent registry is SKIP (no exceptions is valid), a
 *         lapsed or invalid registry is FAIL (a backdoor), and expiring-soon
 *         entries WARN (issue #608 doctor integration).
 * @covers AC-608-10
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const doctor = require('../doctor.js');
const { EXCEPTIONS_FILE } = require('../exceptions.js');

function repoWith(entries) {
  const yaml = entries !== undefined ? require('js-yaml') : undefined;
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-doctor-exc-'));
    fs.mkdirSync(path.join(root, '.xp-gate'), { recursive: true });
    if (entries !== undefined) {
      fs.writeFileSync(path.join(root, EXCEPTIONS_FILE), yaml.dump({ exceptions: entries }));
    }
    return root;
  } catch (err) {
    throw new Error(`cannot build doctor exceptions fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

const valid = (overrides = {}) => ({
  id: 'e1', rule: 'clean-code.long-function', reason: 'legacy', scope: 'src/**',
  risk: 'low', approver: 'lead', effective: '2026-01-01T00:00:00Z',
  expires: '2030-01-01T00:00:00Z', ...overrides,
});

describe('REQ-608 doctor exception registry', () => {
  it('AC-608-10: absent registry is SKIP, not a failure', () => {
    const root = repoWith(undefined);
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBe(0);
      expect(checks[0].status).toBe('SKIP');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('AC-608-10: clean registry is PASS', () => {
    const root = repoWith([valid()]);
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBe(0);
      expect(checks[0].status).toBe('PASS');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('AC-608-10: expired entry is FAIL with issue', () => {
    const root = repoWith([valid({ id: 'lapsed', effective: '2019-01-01T00:00:00Z', expires: '2020-01-01T00:00:00Z' })]);
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBe(1);
      expect(checks[0].status).toBe('FAIL');
      expect(checks[0].detail).toMatch(/EXPIRED/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('AC-608-10: expiring-soon entry is WARN without issue', () => {
    const soon = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    const root = repoWith([valid({ id: 'soon', expires: soon })]);
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBe(0);
      expect(checks[0].status).toBe('WARN');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('AC-608-11: malformed registry is a distinct FAIL with defect count', () => {
    const root = repoWith([{ id: 'bad' }]); // missing required fields
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBeGreaterThan(0);
      const schema = checks.find((c) => c.name.includes('schema'));
      expect(schema).toBeTruthy();
      expect(schema.status).toBe('FAIL');
      expect(schema.detail).toMatch(/missing reason/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('AC-608-12: expired issue count reflects number of expired entries', () => {
    const root = repoWith([
      valid({ id: 'e1', effective: '2019-01-01T00:00:00Z', expires: '2020-01-01T00:00:00Z' }),
      valid({ id: 'e2', effective: '2019-01-01T00:00:00Z', expires: '2020-01-01T00:00:00Z' }),
    ]);
    try {
      const { checks, issues } = doctor.diagnoseExceptions({ repoRoot: root });
      expect(issues).toBe(2);
      expect(checks.find((c) => c.name.includes('expired')).detail).toMatch(/e1.*e2/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
