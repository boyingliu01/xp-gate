/**
 * @test REQ-S4-SANITIZER
 * @intent Reports must not leak secrets/PII echoed by tools; the sanitizer is
 *         shared by check-all and pre-push report writers.
 */
'use strict';

const { REDACTED, SANITIZER_ERROR, sanitizeString, sanitizeReport } = require('../report-sanitizer.js');
const { buildAllReport } = require('../check-all-report.js');

describe('report sanitizer', () => {
  it('redacts tokens, keys, private key blocks and quoted assignments', () => {
    const gh = ['ghp_', 'a'.repeat(30)].join('');
    const aws = ['AKIA', 'B'.repeat(16)].join('');
    const text = [
      'leak', gh, 'and', aws,
      ['password', 'hunter2'].join('='),
      ['token', 'dummy1'].join(':'),
      'password: "my secret value"',
      '{"password":"secret"}',
    ].join(' ');
    const out = sanitizeString(text);
    expect(out).not.toContain(gh);
    expect(out).not.toContain(aws);
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('my secret value');
    expect(out).not.toContain('"secret"');
    expect(out).toContain(REDACTED);
  });

  it('redacts PEM blocks, bearer/JWT and PII while leaving ordinary text intact', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
    expect(sanitizeString(pem)).toBe(REDACTED);
    const jwtSegments = ['eyJ', 'a'.repeat(10), '.', 'b'.repeat(10), '.', 'c'.repeat(10)].join('');
    const jwt = `Bearer ${jwtSegments}`;
    expect(sanitizeString(jwt)).not.toContain(jwtSegments);
    const pii = 'contact dev@example.com or +1 555-123-4567 or +14155552671';
    expect(sanitizeString(pii)).not.toContain('dev@example.com');
    expect(sanitizeString(pii)).not.toContain('555-123-4567');
    expect(sanitizeString(pii)).not.toContain('14155552671');
    expect(sanitizeString('clean finding: unused variable foo')).toBe('clean finding: unused variable foo');
  });

  it('walks nested objects, arrays, keys, shared refs and machine-key values', () => {
    const secretText = ['token', 'dummy1'].join('=');
    const secret = { note: secretText };
    const report = {
      detail: 'email dev@example.com',
      metrics: secret,
      again: secret,
      findings: [{ message: ['ghp_', 'x'.repeat(30)].join('') }],
      'user@example.com': 'key must be redacted',
      file: 'user@example.com/file.ts',
      target: '/home/user@example.com/repo',
      count: 3,
    };
    const out = sanitizeReport(report);
    expect(out.detail).not.toContain('dev@example.com');
    expect(out.metrics.note).not.toContain('dummy1');
    expect(out.again.note).not.toContain('dummy1');
    expect(out.findings[0].message).not.toContain('ghp_');
    expect(out.count).toBe(3);
    expect(Object.keys(out).join(',')).not.toContain('user@example.com');
    expect(out.file).not.toContain('user@example.com');
    expect(out.target).not.toContain('user@example.com');
    expect(report.detail).toContain('dev@example.com');
  });

  it('deduplicates colliding sanitized keys and keeps their values', () => {
    const out = sanitizeReport({ 'user@example.com': 'a', 'admin@example.com': 'b' });
    expect(Object.keys(out).length).toBe(2);
    expect(Object.values(out).sort()).toEqual(['a', 'b']);
  });

  it('defines own properties so __proto__ cannot pollute the clone', () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"x":"y"}');
    const out = sanitizeReport(input);
    expect({}.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
  });

  it('fails closed on Buffer/Map/Set and unexpected objects', () => {
    const secretText = ['token', 'dummy1'].join('=');
    const out = sanitizeReport({
      buf: Buffer.from(secretText),
      map: new Map([['k', secretText]]),
      set: new Set([secretText]),
      stamp: new Date(0),
    });
    expect(out.buf).toBe(SANITIZER_ERROR);
    expect(out.map.k).not.toContain('dummy1');
    expect(out.set.join('')).not.toContain('dummy1');
  });

  it('fallback path redacts Buffer/Map/Set when sanitizeValue throws', () => {
    const secretText = ['token', 'dummy1'].join('=');
    let first = true;
    const report = {
      'user@example.com': 'value',
      get payload() {
        if (first) { first = false; throw new Error('boom'); }
        return { buf: Buffer.from(secretText), set: new Set([secretText]) };
      },
    };
    const out = sanitizeReport(report);
    expect(out.payload.buf).toBe(SANITIZER_ERROR);
    expect(out.payload.set).toBe(SANITIZER_ERROR);
    expect(Object.keys(out).join(',')).not.toContain('user@example.com');
    expect(JSON.stringify(out)).not.toContain('dummy1');
  });

  it('sanitizes check-all finding messages and details but keeps ids stable', () => {
    const report = buildAllReport({
      execution: { results: { 'lint/full': {
        status: 'findings', mode: 'full', errors: 1, warnings: 0, duration_ms: 1,
        findings: [{ file: 'a.ts', line: 1, column: 1, rule: 'x', severity: 'error', message: ['token', 'a'.repeat(20)].join('=') }],
        detail: 'contact dev@example.com', metrics: null,
      } } },
      catalog: { lint: { gate: 'G-LINT' } },
      checkToGate: { lint: 'G-LINT' },
      notApplicable: [], skipped: [], excluded: [], target: '/tmp',
    });
    expect(report.checks[0].findings[0].message).not.toContain('a'.repeat(20));
    expect(report.checks[0].findings[0].id).toContain('lint:a.ts:1:1:x:error');
    expect(report.checks[0].detail).not.toContain('dev@example.com');
  });
});
