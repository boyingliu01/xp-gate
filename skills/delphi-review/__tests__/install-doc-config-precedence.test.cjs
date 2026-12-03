#!/usr/bin/env node
/**
 * @test REQ-833
 * @intent `skills/delphi-review/INSTALL.md` told every project to put a
 *         `.delphi-config.json` in its REPO ROOT:
 *
 *           cp skills/delphi-review/.delphi-config.json.example .delphi-config.json
 *
 *         and never mentioned that a machine-wide config exists, or that a project file
 *         always wins over it. A consumer followed the document, then later fixed the
 *         Delphi seats in `~/.config/xp-gate/.delphi-config.json` and found reviews
 *         still using the old ones -- `xp-gate doctor delphi` reported
 *         `Delphi config shadow (#541)` against the repo-root copy. Deleting that copy
 *         made the same command agree with the global seats.
 *
 *         So the user did what the document said and, from then on, every edit to the
 *         global config was a no-op. The document did not merely omit a detail -- it
 *         instructed the exact thing that creates the shadow.
 *
 * @intent WHAT THIS ASSERTS. Not the wording. Three facts a reader must be able to
 *         get from the document:
 *           1. a machine-wide config exists and is the normal setup;
 *           2. a project-root file OVERRIDES it, always;
 *           3. therefore adding one to every repo is not the default advice.
 *         A test that matched prose would pass on any paraphrase that keeps the wrong
 *         advice, which is the failure being fixed.
 * @covers AC-833-01, AC-833-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const INSTALL = path.join(__dirname, '..', 'INSTALL.md');

/** The INSTALL document, as text. */
function installDoc() {
  try {
    return fs.readFileSync(INSTALL, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${INSTALL}: ${String(err)}`);
  }
}

test('AC-833-01: the document names the machine-wide config and the precedence', () => {
  const doc = installDoc();

  // 1. The machine-wide location has to appear -- a reader who does not know it exists
  //    cannot choose it.
  assert.match(doc, /~\/\.config\/xp-gate|\.config\/xp-gate\/\.delphi-config/,
    'INSTALL.md never mentions the machine-wide config path');

  // 2. And it must say a project file wins, because that is the trap.
  assert.match(doc, /(override|wins|takes precedence|优先|覆盖|胜过)/i,
    'INSTALL.md does not state which config wins when both exist');
});

test('AC-833-02: the copy-to-repo-root instruction carries the warning', () => {
  // The instruction itself is legitimate -- a project MAY pin its own seats. What must
  // not happen is the instruction standing alone, because that is how the shadow is
  // created: a reader copies it once, then edits the global file forever afterwards.
  const doc = installDoc();
  const lines = doc.split('\n');

  const copyLines = lines
    .map((l, i) => ({ line: l, index: i }))
    .filter(({ line }) => /cp\s+\S*\.delphi-config\.json\.example/.test(line));

  assert.ok(copyLines.length > 0, 'the copy instruction disappeared; this case would pass vacuously');

  for (const { index } of copyLines) {
    // The warning has to be NEAR the instruction: a note three sections away is not
    // read by someone copying a command.
    const window = lines.slice(Math.max(0, index - 6), index + 12).join('\n');
    assert.match(window, /~\/\.config\/xp-gate|override|wins|precedence|优先|覆盖/i,
      `the copy instruction at line ${index + 1} does not mention the machine-wide config `
        + 'or its precedence -- a reader will create a shadow config (#833)');
  }
});
