#!/usr/bin/env node
/**
 * @test REQ-812
 * @intent `xp-gate doctor delphi` reported FAIL on a WORKING DSH setup:
 *
 *           ✗ DSH subagent model selection: ~/.dsh exists but no settings file found
 *             — subagent model selection defaults to disabled (#443)
 *
 *         The check looked for exactly three names -- `settings.json`,
 *         `settings/settings.json`, `config.json` -- and none of them is where DSH
 *         keeps its configuration. Measured on this machine:
 *
 *           ~/.dsh/profiles/headless/cordis.patch.yml   (empty `[]`)
 *           ~/.dsh/profiles/web/cordis.patch.yml        (628 lines)
 *
 *         So the directory existed, the configuration existed, and the check called it
 *         absent. Worse than a false alarm: the message asserted a CONSEQUENCE
 *         ("defaults to disabled") about a setting it had not looked at.
 *
 * @intent THE DISTINCTION THAT MATTERS. A directory with no recognisable configuration
 *         is not the same as a directory with configuration that does not mention
 *         subagents. The first means "this check cannot tell" (SKIP); the second means
 *         "the profile is loaded and says nothing about seats", which is the platform
 *         default and NOT a defect. Collapsing them into one FAIL is what told a working
 *         setup it was broken -- the same bug family as #646, one level down.
 * @covers AC-812-01, AC-812-02, AC-812-03
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

/**
 * Load doctor against a scratch HOME with a given `~/.dsh` layout.
 *
 * HOME is set before the require because doctor resolves HOME_DIR at module load -- a
 * mutation afterwards would describe a directory the module never used.
 */
function withDsh(t, layout, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-812-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const dsh = path.join(home, '.dsh');
  fs.mkdirSync(dsh, { recursive: true });
  for (const [rel, content] of Object.entries(layout)) {
    const full = path.join(dsh, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  const previous = process.env.HOME;
  process.env.HOME = home;
  for (const m of ['../doctor.js', '../doctor-tui.js', '../shared-paths.js']) {
    delete require.cache[require.resolve(m)];
  }
  try {
    return fn(require('../doctor.js'), dsh);
  } finally {
    process.env.HOME = previous;
  }
}


/**
 * Run the DSH readiness check and collect what it reported.
 *
 * The check takes an `add(status, detail)` callback rather than returning a value, so
 * this adapter is the whole interface -- and it keeps the cases reading as "what did
 * the check say" instead of "how is the check plumbed".
 */
function collect(doctor) {
  const out = [];
  doctor.checkDshChannelReadiness((name, status, detail) => out.push({ name, status, detail }));
  return out;
}

/** The DSH check's entry out of the list doctor produced. */
function dshCheck(checks) {
  const found = checks.filter((c) => /DSH subagent model/i.test(c.name));
  assert.strictEqual(found.length, 1, `expected one DSH check, got ${found.length}`);
  return found[0];
}

test('AC-812-01: a profile-layer config is recognised, not reported as missing', (t) => {
  withDsh(t, {
    'profiles/web/cordis.patch.yml': '- id: some-plugin\n  config:\n    enabled: true\n',
  }, (doctor) => {
    const list = collect(doctor);
    const check = dshCheck(list);

    assert.ok(!/no settings file found/i.test(check.detail ?? ''),
      `a configured DSH home was reported as having no configuration: ${check.detail}`);
  });
});

test('AC-812-02: a profile that says nothing about subagents is NOT a FAIL', (t) => {
  // The platform default. Reporting it as broken is the reported defect.
  withDsh(t, {
    'profiles/web/cordis.patch.yml': '- id: some-plugin\n  config:\n    enabled: true\n',
  }, (doctor) => {
    const list = collect(doctor);
    const check = dshCheck(list);

    assert.notStrictEqual(check.status, 'FAIL',
      'a DSH home with a valid profile layer but no seat override is the platform '
        + 'default, not a misconfiguration (#812)');
  });
});

test('AC-812-03 anti-vacuity: an EMPTY DSH home is still reported unusable', (t) => {
  // Returning SKIP for everything would satisfy both cases above while switching the
  // check off -- and a DSH home with no readable configuration at all genuinely cannot
  // be judged.
  withDsh(t, {}, (doctor) => {
    const list = collect(doctor);
    const check = dshCheck(list);

    assert.notStrictEqual(check.status, 'PASS',
      'a DSH home with no configuration whatsoever must not pass');
    assert.match(String(check.detail ?? ''), /DSH|dsh/i);
  });
});
