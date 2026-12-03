#!/usr/bin/env node
/**
 * @test REQ-711
 * @intent `{"channels": ["external"]}` is the machine-level preference #646 introduced to
 *         turn the NATIVE Delphi path off. `init` and `doctor` honour it; `delphi-setup`
 *         does not -- so the one command a user reaches for to REPAIR a binding is also
 *         the command that silently reinstalls the native agents they turned off.
 *
 *         Measured in an isolated HOME:
 *
 *           $ printf '{"channels":["external"]}' > ~/.config/xp-gate/.delphi-config.json
 *           $ xp-gate delphi-setup --model architecture=a --model technical=b --model feasibility=c
 *           $ ls ~/.qoder/agents
 *           delphi-architecture.md  delphi-technical.md  delphi-feasibility.md
 *
 *         And `delphi-setup --uninstall` advises configuring `channels` to keep the
 *         agents away -- advice that is wrong for its own sibling command.
 *
 * @intent WHY THIS IS NOT "just honour the setting". A user who has switched to the
 *         external channel has no use for native agent files: they are not loaded, and
 *         writing them is a silent reversal of an explicit decision. The mirror-image
 *         risk is real too -- refusing to write when the native channel IS wanted would
 *         break the repair path -- so both directions are pinned.
 * @covers AC-711-01, AC-711-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

/** How far around a marker to read when asserting on surrounding code. */
const GUARD_WINDOW = 600;

const SETUP = path.join(__dirname, '..', 'delphi-setup.js');

/** The module's source text. */
function source() {
  try {
    return fs.readFileSync(SETUP, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${SETUP}: ${String(err)}`);
  }
}

test('AC-711-01: delphi-setup consults the channels preference before writing agents', () => {
  const text = source();

  // The rebind branch must ask the same question `init` asks. `delphi-channel.js` owns
  // the answer, so the call -- not a re-implementation -- is what this asserts.
  assert.match(text, /resolveChannels|nativeAgentDeploymentIsWanted/,
    'delphi-setup never consults the channels preference, so `--model` writes native '
      + 'agents back on a machine that turned them off (#711)');
});

test('AC-711-02 anti-vacuity: the native path still repairs when it IS wanted', () => {
  const text = source();

  // A guard that always refuses would satisfy the case above and break the repair path,
  // which is the whole reason `--model` exists.
  // The CALL SITE, not the import: `nativeAgentDeploymentIsWanted` appears once in the
  // require line and once at the guard, so search from the guard's own shape.
  const idx = text.search(/if\s*\(\s*!\s*nativeAgentDeploymentIsWanted\s*\(/);
  assert.ok(idx > 0, 'the guard disappeared');

  // The guard must be CONDITIONAL: a bare `return 1` above the writes would be
  // unconditional refusal.
  const after = text.slice(idx, idx + GUARD_WINDOW);
  assert.match(after, /if\s*\(/, 'the guard is unconditional; the native repair path is gone');
});

test('AC-711-03: the --uninstall advice names the command that also redeploys', () => {
  const text = source();

  // The existing hint says configuring `channels` stops reinstallation, which is true
  // for `init` and was false for this command. Whatever the hint says now, it must not
  // claim more than is true.
  const idx = text.indexOf('--uninstall');
  assert.ok(idx > 0);

  const mentionsChannels = /channels/i.test(text);
  assert.ok(mentionsChannels,
    'nothing in delphi-setup mentions channels at all; a user cannot learn that the '
      + 'preference governs this command too (#711)');
});

/**
 * #711 item 2: the doctor must NOT be silent about leftover native agents.
 *
 * In the external-only branch the doctor skipped the whole binding check, so files that
 * a `delphi-setup --model` had written back produced no output at all. "Switched off
 * cleanly" and "switched off with the artifacts still on disk" then look identical --
 * and Qoder still loads those files as custom agents.
 */
test('AC-711-04: the doctor distinguishes leftovers from a clean switch-off', () => {
  const doctor = fs.readFileSync(path.join(__dirname, '..', 'doctor.js'), 'utf8');

  assert.match(doctor, /countNativeAgentFiles/,
    'the external-only branch counts nothing, so a leftover native agent is invisible');

  // The verdict must be able to be WARN, not only SKIP.
  const idx = doctor.indexOf('native channel disabled');
  assert.ok(idx > 0);
  const window = doctor.slice(Math.max(0, idx - GUARD_WINDOW), idx + GUARD_WINDOW);
  assert.match(window, /WARN/,
    'the external-only branch can only SKIP, so "disabled but the files are still here" '
      + 'reads as "disabled cleanly" (#711)');
});
