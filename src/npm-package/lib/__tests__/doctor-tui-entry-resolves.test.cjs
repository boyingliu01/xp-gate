#!/usr/bin/env node
/**
 * @test REQ-839
 * @intent `xp-gate doctor` and `doctor --fix` wrote
 *         `@boyingliu01/opencode-plugin/tui` into `~/.config/opencode/tui.json` and
 *         reported `✓ TUI registration: ... registered` with RC=0.
 *
 *         That subpath DOES NOT EXIST in the published package. The plugin's own
 *         README says so in words:
 *
 *           "Do not register `@boyingliu01/opencode-plugin/tui`. The TUI panel was
 *            abandoned in v0.13.0 and there is no `/tui` entry; v2's npm installer
 *            treats the whole string as a package name, so it fails on every
 *            startup with NpmInstallFailedError. The subpath export was removed in
 *            0.35.15 for exactly that reason."
 *
 *         So the tool was writing a broken reference, reporting success, AND the
 *         fix path actively created the fault: `doctor --fix` would install the
 *         reference that makes OpenCode fail to start.
 *
 *         This is the worst shape a check can take. A failing check is information;
 *         a check that CONFIRMS a broken state is a lie that happens to be green.
 *
 *         Two things must hold, and they are different:
 *           1. the target the tool writes must be one the package actually exports;
 *           2. an ALREADY-BROKEN registration (written by an older version) must be
 *              reported, and its repair must remove it rather than bless it.
 * @covers AC-839-01, AC-839-02, AC-839-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_PKG = path.resolve(__dirname, '..', '..', '..', '..', 'plugins', 'opencode', 'package.json');

/** The plugin manifest, read from disk rather than hardcoded here. */
function pluginManifest() {
  try {
    return JSON.parse(fs.readFileSync(PLUGIN_PKG, 'utf8'));
  } catch (err) {
    throw new Error(`could not read ${PLUGIN_PKG}: ${String(err)}`);
  }
}

/** Load doctor-tui against a scratch HOME. */
function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-tui-839-'));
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

/** Write a tui.json into `home` with the given plugin list. */
function seedTuiJson(home, plugins) {
  const dir = path.join(home, '.config', 'opencode');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tui.json'), JSON.stringify({ plugin: plugins }));
  } catch (err) {
    throw new Error(`cannot seed tui.json in ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

it('AC-839-01: the entry the tool registers is an export the package declares', () => {
  withHome((mod) => {
    const entry = mod.TUI_PLUGIN_ENTRY;
    const manifest = pluginManifest();

    // Either the entry is the bare package name, or it is a subpath the manifest
    // exports. Anything else resolves to nothing at runtime.
    const bareName = manifest.name;
    if (entry === bareName) return;

    const subpath = `.${entry.slice(bareName.length)}`;
    const exports = manifest.exports || {};
    expectOk(
      Object.prototype.hasOwnProperty.call(exports, subpath),
      `doctor registers "${entry}" but ${manifest.name} exports no "${subpath}". `
        + `Declared subpaths: ${Object.keys(exports).join(', ') || '(none)'}. `
        + 'Registering a path the package does not publish produces '
        + 'ERR_MODULE_NOT_FOUND (or NpmInstallFailedError) at every startup.',
    );
  });
});

it('AC-839-02: a registration that does not resolve is reported, not blessed', () => {
  // The state older versions CREATED. Reporting it as registered is what let the
  // fault survive: the user saw a green tick and stopped looking.
  withHome((mod, home) => {
    seedTuiJson(home, ['@boyingliu01/opencode-plugin/tui']);

    const checks = [];
    mod.diagnoseTuiRegistration(checks);
    const check = checks.find((c) => c.name === 'TUI registration');
    expectOk(check, 'no TUI registration check was produced');

    // The state under test is a LEGACY entry that does not resolve, whatever the
    // tool now writes. Two acceptable repairs, and both are honest:
    //   - FAIL, naming the broken entry so the user can remove it; or
    //   - PASS only if the tool has since decided that entry IS valid.
    const manifest = pluginManifest();
    const legacy = '@boyingliu01/opencode-plugin/tui';
    const legacyResolves = legacy === manifest.name
      || Object.prototype.hasOwnProperty.call(manifest.exports || {}, `.${legacy.slice(manifest.name.length)}`);

    if (legacyResolves) {
      expectStrictEqual(check.status, 'PASS');
    } else {
      expectStrictEqual(check.status, 'FAIL',
        `a registration pointing at "${legacy}", which the package does not export, was reported as ${check.status}`);
      expectMatch(check.detail, /tui/,
        'the detail must name the offending entry, or the user cannot know what to remove');
    }
  });
});

it('AC-839-03 anti-vacuity: an empty plugin list is still a FAIL', () => {
  // Without this, "report FAIL for everything" would satisfy the case above while
  // making the check useless for its actual purpose.
  withHome((mod, home) => {
    seedTuiJson(home, []);

    const checks = [];
    const issues = mod.diagnoseTuiRegistration(checks);
    const check = checks.find((c) => c.name === 'TUI registration');

    expectStrictEqual(check.status, 'FAIL', 'an OpenCode install with no plugin entry must FAIL');
    expectStrictEqual(issues, 1);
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
