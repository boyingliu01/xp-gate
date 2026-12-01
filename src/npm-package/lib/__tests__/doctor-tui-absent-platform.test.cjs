#!/usr/bin/env node
/**
 * @test REQ-840
 * @intent On a machine that has never had OpenCode installed, `xp-gate doctor`
 *         reported:
 *
 *           ✗ TUI registration: Not registered
 *
 *         and exited 1, so "the health check failed". But that machine has no
 *         `~/.config/opencode` directory at all -- there is nothing to register a
 *         TUI INTO, and no OpenCode-specific check should exist there.
 *
 *         The control case is on the same machine: the neighbouring OpenCode check
 *         already says so correctly.
 *
 *           [SKIP] opencode plugin: 未检测到 OpenCode
 *           [PASS] dsh plugin: web=0.38.9 vs cli 0.38.9
 *
 *         So this is one check disagreeing with the policy the rest of the file
 *         already follows, not a policy question.
 *
 *         The distinction that matters is the one this repository keeps getting
 *         wrong: "the platform is absent" is not "the user failed to configure it".
 *         A missing directory means nothing to check; a PRESENT directory with no
 *         registration means the auto-registration did not happen, which IS the
 *         finding. Collapsing those two into FAIL makes doctor cry wolf on every
 *         machine that does not use a given plugin.
 * @covers AC-840-01, AC-840-02, AC-840-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Load doctor-tui against a scratch HOME.
 *
 * The module computes its registration path from HOME at load time, so HOME has to
 * be set BEFORE the require -- a mutation afterwards would test a path the module
 * never used.
 */
function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-tui-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  const modulePath = require.resolve('../doctor-tui.js');
  delete require.cache[modulePath];
  try {
    return fn(require(modulePath), home);
  } finally {
    process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** The TUI-registration check out of the list the module produced. */
function tuiCheck(checks) {
  const found = checks.filter((c) => c.name === 'TUI registration');
  expectStrictEqual(found.length, 1, `expected one TUI registration check, got ${found.length}`);
  return found[0];
}

it('AC-840-01: no OpenCode config directory means SKIP, not FAIL', () => {
  withHome((mod) => {
    const checks = [];
    const issues = mod.diagnoseTuiRegistration(checks);
    const check = tuiCheck(checks);

    expectStrictEqual(check.status, 'SKIP',
      `a machine without OpenCode got ${check.status}: ${check.detail}`);
    expectStrictEqual(issues, 0, 'an absent platform must not count as an issue');
    // The detail has to say WHY, or a reader cannot tell "not installed" from
    // "this check is broken" -- the same rule the rest of the doctor follows.
    expectMatch(check.detail, /OpenCode|opencode/);
  });
});

it('AC-840-02: an OpenCode config WITHOUT the registration is still FAIL', () => {
  // Anti-vacuity in the direction that matters most. Returning SKIP for everything
  // would satisfy the case above while switching the check off entirely -- and a
  // TUI that silently fails to register is exactly what doctor exists to catch.
  withHome((mod, home) => {
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'opencode', 'tui.json'), JSON.stringify({ plugin: [] }));

    const checks = [];
    const issues = mod.diagnoseTuiRegistration(checks);
    const check = tuiCheck(checks);

    expectStrictEqual(check.status, 'FAIL',
      `an OpenCode install missing the TUI plugin got ${check.status}, expected FAIL`);
    expectStrictEqual(issues, 1);
  });
});

it('AC-840-03: a registered TUI still passes', () => {
  withHome((mod, home) => {
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.config', 'opencode', 'tui.json'),
      JSON.stringify({ plugin: ['@boyingliu01/opencode-plugin'] }),
    );

    const checks = [];
    const issues = mod.diagnoseTuiRegistration(checks);
    expectStrictEqual(tuiCheck(checks).status, 'PASS');
    expectStrictEqual(issues, 0);
  });
});

/** Minimal assertion shims so the same file runs under vitest and node --test. */
function expectStrictEqual(actual, expected, msg) {
  expect(actual, msg).toBe(expected);
}
function expectNotStrictEqual(actual, expected, msg) {
  expect(actual, msg).not.toBe(expected);
}
function expectDeepEqual(actual, expected, msg) {
  expect(actual, msg).toEqual(expected);
}
function expectOk(value, msg) {
  expect(Boolean(value), msg).toBe(true);
}
function expectMatch(value, pattern, msg) {
  expect(value, msg).toMatch(pattern);
}
function expectNotMatch(value, pattern, msg) {
  expect(value, msg).not.toMatch(pattern);
}
