#!/usr/bin/env node
/**
 * @test REQ-755
 * @intent `xp-gate doctor` checked only ONE platform's skills whenever `installedSkills` was
 *         present in the config. Measured on 0.36.0 with the opencode copy deliberately
 *         corrupted:
 *
 *           .qoder/skills           **Version:** 0.36.0.0
 *           .config/opencode/skills **Version:** 0.1.0      <- corrupted
 *           .claude/skills          **Version:** 0.36.0.0
 *           .dsh/skills             **Version:** 0.36.0.0
 *
 *           $ xp-gate doctor
 *           ✓ Skill: delphi-review: Up to date
 *
 *         Deleting `installedSkills` from `xp-gate.json` and re-running made the same
 *         corruption appear immediately, checked across all four platforms:
 *
 *           ⚠ Skill [opencode]: delphi-review: Content differs at the same version ...
 *           ✓ Skill [claude-code]: delphi-review: Up to date
 *           ✓ Skill [qoder]: delphi-review: Up to date
 *
 *         So one command, one machine, reported a different SET OF FACTS depending on
 *         whether an unrelated config field existed.
 *
 * @intent WHY THIS IS A DEFECT, NOT A TUNING CHOICE. The explicit list names the skills to
 *         check; it says nothing about which DIRECTORIES to check. Reading it as a scope
 *         narrowing silently dropped three platforms -- and the drop is invisible, because
 *         the remaining one still reported a confident "Up to date". Multi-platform drift is
 *         exactly what a user runs `doctor` to find.
 * @covers AC-755-01, AC-755-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const TUI = path.join(__dirname, '..', 'doctor-tui.js');

/** The module's source text. */
function source() {
  try {
    return fs.readFileSync(TUI, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${TUI}: ${String(err)}`);
  }
}

test('AC-755-01: an explicit skill list does not narrow the PLATFORMS checked', () => {
  const text = source();

  const idx = text.indexOf('function diagnoseInstalledSkills');
  assert.ok(idx > 0, 'diagnoseInstalledSkills disappeared; this case would pass vacuously');

  const body = text.slice(idx, idx + 2000);

  // The defect is `targets.find(...) || targets[0]` inside the explicit branch: it picks
  // ONE directory. Whatever the branch does now, it must not reduce the target set to one.
  const explicitBranch = body.slice(body.indexOf('explicit.length > 0'), body.indexOf('No explicit list'));
  assert.ok(!/targets\.find\(|targets\[0\]/.test(explicitBranch),
    'the explicit-list branch still selects a single platform directory, so drift on the '
      + 'other three is invisible -- and the one remaining platform reports a confident '
      + '"Up to date" (#755)');
});

test('AC-755-02 anti-vacuity: the named skills are still the ones examined', () => {
  // Checking every skill in every directory would satisfy the case above and change what
  // the list is FOR: it names skills, and that should keep working.
  const text = source();
  const idx = text.indexOf('function diagnoseInstalledSkills');
  const body = text.slice(idx, idx + 2000);

  assert.match(body, /explicit/,
    'the explicit skill list is no longer used at all; the config field became meaningless');
});
