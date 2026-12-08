import test from 'node:test';
import assert from 'node:assert/strict';
import {
  npmLatestDetail, classifyNpmFailure, NPM_LOOKUP_TOTAL_BUDGET_MS,
  NPM_LOOKUP_TIMEOUT_MS,
} from '../scripts/lib/probes.mjs';

/**
 * The retry policy exists because two failure classes behave differently, and
 * retrying the wrong one wastes the budget. These pin the classification using
 * signatures captured from real `npm` invocations on 2026-12-01:
 *   unknown package -> status 1, stderr contains "npm error code E404"
 *   dead registry   -> status null, stderr empty
 */

const noSleep = () => {};

const ok = (v) => ({ status: 0, stdout: `${v}\n`, stderr: '' });
const timeout = () => ({ status: null, stdout: '', stderr: '' });
const e404 = () => ({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found\n' });
const es5xx = () => ({ status: 1, stdout: '', stderr: 'npm error code E503\nnpm error 503 Service Unavailable\n' });

test('a successful first attempt returns immediately, no retry', () => {
  let calls = 0;
  const r = npmLatestDetail('x', () => { calls += 1; return ok('1.2.3'); }, noSleep);
  assert.equal(r.version, '1.2.3');
  assert.equal(r.error, '');
  assert.equal(calls, 1);
});

test('a transient failure is retried and can recover', () => {
  // Measured: an SSL reset on the first attempt often succeeds on the second.
  let calls = 0;
  const r = npmLatestDetail('x', () => { calls += 1; return calls === 1 ? timeout() : ok('1.2.3'); }, noSleep);
  assert.equal(r.version, '1.2.3');
  assert.equal(calls, 2, 'exactly one retry');
});

test('a 404 is permanent and is not retried', () => {
  let calls = 0;
  const r = npmLatestDetail('x', () => { calls += 1; return e404(); }, noSleep);
  assert.equal(r.version, '');
  assert.equal(calls, 1, 'a 404 cannot change its answer; retrying only burns the budget');
  assert.match(r.error, /E404/);
  assert.match(r.error, /permanent/);
});

test('a 5xx is transient and is retried', () => {
  let calls = 0;
  const r = npmLatestDetail('x', () => { calls += 1; return es5xx(); }, noSleep);
  assert.ok(calls > 1, 'a 5xx is worth another attempt');
  assert.match(r.error, /E503/);
});

test('a persistent transient failure stops at the attempt cap', () => {
  let calls = 0;
  const r = npmLatestDetail('x', () => { calls += 1; return timeout(); }, noSleep);
  assert.equal(r.version, '');
  assert.equal(calls, 3, 'first attempt plus two retries');
  assert.match(r.error, /timeout/);
  assert.match(r.error, /3 attempt/);
});

test('the failure reason distinguishes timeout from an npm error', () => {
  // Collapsing both into "" is what made the report unreadable.
  assert.equal(classifyNpmFailure({ status: null, stderr: '' }), 'timeout');
  assert.equal(classifyNpmFailure({ status: 1, stderr: 'npm error code E404' }), 'E404');
  assert.equal(classifyNpmFailure({ status: 1, stderr: 'something odd' }), 'npm-error');
  assert.equal(classifyNpmFailure({ status: 7, stderr: '' }), 'exit-7');
});

test('the total budget is bounded even if every attempt is slow', () => {
  // Delphi review: 2 x 90 s = 180 s was longer than a typical CI step budget.
  assert.ok(NPM_LOOKUP_TOTAL_BUDGET_MS <= 120000, `total budget ${NPM_LOOKUP_TOTAL_BUDGET_MS}ms must stay bounded`);
  const r = npmLatestDetail('x', () => timeout(), noSleep);
  assert.equal(r.version, '');
  assert.notEqual(r.error, '', 'a failure must always carry a reason');
});

/**
 * The defect Delphi round 2 (2026-12-04) caught: with a FIXED per-attempt cap,
 * a lookup that keeps timing out burned the whole ceiling on one attempt, so
 * "up to 3 attempts" silently became 1 and the retry only existed for fast
 * failures. These pin the budget arithmetic against a fake clock, because a
 * real timing-out lookup takes two minutes.
 */


/** Run `fn` with Date.now() driven by an array of elapsed values. */
function withFakeClock(fn) {
  const real = Date.now;
  let t = 0;
  Date.now = () => t;
  try {
    return fn((delta) => { t += delta; });
  } finally {
    Date.now = real;
  }
}

test('slow attempts are still retried instead of consuming the whole ceiling', () => {
  const budgets = [];
  withFakeClock((advance) => {
    const slow = (args, opts) => {
      budgets.push(opts.timeout);
      advance(opts.timeout);            // the attempt spends its entire budget
      return { status: null, stdout: '', stderr: '' };
    };
    const r = npmLatestDetail('x', slow, (ms) => advance(ms));
    assert.equal(r.version, '');
    assert.ok(budgets.length >= 2,
      `a timing-out lookup must reach a retry, got ${budgets.length} attempt(s)`);
    assert.ok(budgets.length <= 3, 'must not exceed the attempt cap');
  });
});

test('no attempt may exceed the per-attempt cap', () => {
  const budgets = [];
  withFakeClock((advance) => {
    const slow = (args, opts) => {
      budgets.push(opts.timeout);
      advance(opts.timeout);
      return { status: null, stdout: '', stderr: '' };
    };
    npmLatestDetail('x', slow, (ms) => advance(ms));
  });
  for (const b of budgets) {
    assert.ok(b <= NPM_LOOKUP_TIMEOUT_MS, `attempt budget ${b}ms exceeds cap ${NPM_LOOKUP_TIMEOUT_MS}ms`);
    assert.ok(b >= 1000, 'a degenerate near-zero budget is not a real attempt');
  }
});

test('the first attempt is capped so a retry still fits', () => {
  // 120 s ceiling, first attempt may not take more than 60% of it.
  assert.ok(NPM_LOOKUP_TIMEOUT_MS < NPM_LOOKUP_TOTAL_BUDGET_MS,
    'the first attempt must leave room for at least one retry');
});

test('total elapsed never exceeds the ceiling', () => {
  const real = Date.now;
  let t = 0;
  Date.now = () => t;
  try {
    const slow = (args, opts) => { t += opts.timeout; return { status: null, stdout: '', stderr: '' }; };
    npmLatestDetail('x', slow, (ms) => { t += ms; });
    assert.ok(t <= NPM_LOOKUP_TOTAL_BUDGET_MS,
      `elapsed ${t}ms exceeded the ${NPM_LOOKUP_TOTAL_BUDGET_MS}ms ceiling`);
  } finally {
    Date.now = real;
  }
});
