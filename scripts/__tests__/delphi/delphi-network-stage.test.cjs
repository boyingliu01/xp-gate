#!/usr/bin/env node
/**
 * @test REQ-844
 * @intent When a seat's connection drops before any response header, the recorded
 *         result used to be `{"message":"Network error."}` and nothing else. The
 *         report that prompted this could not tell a gateway queue from a TLS
 *         failure from a provider closing the socket -- three situations whose
 *         remedies have nothing in common.
 *
 *         The cause itself still must NOT be recorded, and the comment explaining
 *         why is correct: provider errors can carry tokens, keys and hostnames into
 *         the evidence file, and a test asserts that redaction. So what is added is
 *         a CLASSIFICATION of the cause, from a CLOSED vocabulary:
 *
 *           connect_dns | tls | connection_reset | socket_hangup | unknown
 *
 *         Nothing the provider said can ride along, because nothing the provider
 *         said is copied -- the token is computed here, and the vocabulary cannot
 *         express free text.
 *
 *         NOT ADDRESSED, deliberately: the seat's intermittent throughput
 *         degradation reported alongside. That is a property of the gateway, not of
 *         this repository, and no change here would move it. What this does is make
 *         the NEXT occurrence diagnosable instead of a dead end.
 *
 * @intent WHY A SEPARATE FILE. `delphi-external-review.test.cjs` is 1644 lines
 *         against a 1050-line limit with three findings that the Boy Scout rule
 *         must clear before that file can be touched. New assertions go here
 *         instead of growing it further; the one line it needed was changed in
 *         place without adding any.
 * @covers AC-844-01, AC-844-02
 */
'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { test } = require('node:test');

/** Load the module under review with a clean require cache. */
function loadModule() {
  const modulePath = path.resolve(__dirname, '..', '..', '..', 'scripts', 'delphi-external-review.cjs');
  delete require.cache[modulePath];
  return require(modulePath);
}

const { classifyDropStage } = loadModule();

/** An error carrying only the fields a classification is allowed to read. */
function errorWith(code, name = 'Error') {
  const err = new Error(`provider said something secret about ${code}`);
  err.code = code;
  err.name = name;
  return err;
}

test('AC-844-01: each failure code maps to its stage', () => {
  const cases = [
    ['ENOTFOUND', 'connect_dns'],
    ['EAI_AGAIN', 'connect_dns'],
    ['EAI_NODATA', 'connect_dns'],
    ['ECONNREFUSED', 'connect_dns'],
    ['ECONNRESET', 'connection_reset'],
    ['ECONNABORTED', 'socket_hangup'],
    ['EPIPE', 'socket_hangup'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
    ['CERT_HAS_EXPIRED', 'tls'],
    ['WHATEVER_ELSE', 'unknown'],
  ];
  for (const [code, expected] of cases) {
    assert.strictEqual(classifyDropStage(errorWith(code)), expected,
      `${code} should classify as ${expected}`);
  }
});

test('AC-844-02: the vocabulary is CLOSED, so provider text cannot ride along', () => {
  // This is the whole reason the raw cause is not recorded. If a classification
  // could ever echo part of the error, it would reopen the leak the redaction test
  // guards -- a token or a hostname reaching the evidence file under a new name.
  const closed = new Set(['connect_dns', 'tls', 'connection_reset', 'socket_hangup', 'unknown']);

  const hostile = [
    errorWith('sk-ant-api03-SECRETSECRETSECRET'),
    errorWith('SECRET', 'SECRET_NAME'),
    new Error('https://secret-host.internal/ leaked into the message'),
    null,
    undefined,
    'a bare string',
    { code: 42 },
  ];

  for (const err of hostile) {
    const token = classifyDropStage(err);
    assert.ok(closed.has(token), `classification "${token}" is outside the closed vocabulary`);
  }
});

test('AC-844-01 anti-vacuity: unknown is not the answer for everything', () => {
  // A function returning "unknown" unconditionally would pass the closed-vocabulary
  // case while telling the operator nothing -- exactly the symptom being fixed.
  const distinct = new Set([
    classifyDropStage(errorWith('ENOTFOUND')),
    classifyDropStage(errorWith('ECONNRESET')),
    classifyDropStage(errorWith('DEPTH_ZERO_SELF_SIGNED_CERT')),
  ]);
  assert.strictEqual(distinct.size, 3, 'three different failures must not collapse to one stage');
  assert.ok(!distinct.has('unknown'), 'known codes must not fall through to unknown');
});
