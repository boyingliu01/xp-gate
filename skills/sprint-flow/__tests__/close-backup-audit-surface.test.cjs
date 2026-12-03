#!/usr/bin/env node
/**
 * @test REQ-836
 * @intent CLOSE backs up `.sprint-state/` and nothing else. But the tool writes its own
 *         audit surface to a DIFFERENT directory, `<worktree>/.xp-gate/`:
 *
 *           src/npm-package/lib/phase-transition.js records the `--skip-evidence`
 *           REASON there, alongside the gate-result snapshots.
 *
 *         Both directories are gitignored and both live inside the worktree, so
 *         `git worktree remove` destroys the audit trail exactly as it destroys the
 *         state -- and the skip reason and the retro's evidence surface go with it.
 *
 *         This is the half of #318 that was left: the backup list was updated to
 *         cover state and never extended to cover audit. The sprint closes looking
 *         complete while the record of WHY a gate was skipped no longer exists.
 *
 * @intent WHY THIS IS TESTABLE AT ALL. The backup step is prose in a markdown
 *         reference, and prose with no assertion is this repository's most repeated
 *         defect. The check therefore runs the DOCUMENTED commands against a fixture
 *         rather than searching for the word `.xp-gate/`: a grep would pass on a
 *         comment that mentions the directory and still lose the data.
 * @covers AC-836-01, AC-836-02
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const REF = path.join(__dirname, '..', 'references', 'phase-6-close.md');

/** The close reference, as text. */
function closeDoc() {
  try {
    return fs.readFileSync(REF, 'utf8');
  } catch (err) {
    throw new Error(`could not read ${REF}: ${String(err)}`);
  }
}

/**
 * The backup shell block the reference tells an agent to run.
 *
 * Extracted from the ```bash fence that contains `BACKUP_DIR=`, so the thing under
 * test is the snippet a reader would copy -- not a paraphrase of it.
 */
function backupScript() {
  const doc = closeDoc();
  const fences = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  const block = fences.find((f) => f.includes('BACKUP_DIR='));
  assert.ok(block, 'phase-6-close.md no longer contains a BACKUP_DIR shell block');
  return block;
}

/** Build a worktree-shaped fixture and run the documented backup inside it. */
function runBackup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-836-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(path.join(worktree, '.sprint-state', 'phase-outputs'), { recursive: true });
  fs.mkdirSync(path.join(worktree, '.xp-gate'), { recursive: true });

  fs.writeFileSync(
    path.join(worktree, '.sprint-state', 'sprint-state.json'),
    JSON.stringify({ id: 'sprint-836-01', phase: 6 }),
  );
  fs.writeFileSync(path.join(worktree, '.sprint-state', 'phase-outputs', 'p1.md'), '# phase 1\n');
  // The audit surface: the skip reason lives here.
  fs.writeFileSync(
    path.join(worktree, '.xp-gate', 'audit.jsonl'),
    `${JSON.stringify({ gate_id: 'gate-5', skip_reason: 'no-tests-in-this-sprint' })}\n`,
  );

  const script = `set -e\ncd "$1"\n${backupScript()}\n`;
  try {
    execFileSync('bash', ['-c', script, '_', worktree], { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`the documented backup step failed: ${err.message}`);
  }

  return path.join(worktree, '.sprint-history', 'sprint-836-01');
}

test('AC-836-01: the audit surface survives the documented backup', (t) => {
  const backupDir = runBackup(t);

  // Nothing in the worktree is left to lose, so look for the record itself: a copy
  // under the tracked history is the only thing that survives `worktree remove`.
  const carried = [];
  const walk = (dir) => {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else carried.push(fs.readFileSync(full, 'utf8'));
      }
    } catch (err) {
      throw new Error(`could not read the backup at ${dir}: ${String(err)}`);
    }
  };
  walk(backupDir);

  const all = carried.join('\n');
  assert.match(all, /no-tests-in-this-sprint/,
    'the --skip-evidence reason is not in the backup; `git worktree remove` deletes '
      + 'it along with the worktree, which is the loss this issue reports (#836)');
});

test('AC-836-02 anti-vacuity: the state backup still happens', (t) => {
  // A backup step that copies the audit surface and forgets the state would satisfy
  // the case above and lose the thing #318 was fixed for.
  const backupDir = runBackup(t);
  assert.ok(fs.existsSync(path.join(backupDir, 'sprint-state.json')),
    'sprint-state.json is no longer in the backup');
});

test('AC-836-03: the reference TELLS the reader the audit surface is backed up', () => {
  // The command has to work, and the instruction has to say why -- an agent reading
  // the phase file must not have to discover this by losing a sprint.
  const doc = closeDoc();
  assert.match(doc, /\.xp-gate/,
    'phase-6-close.md does not mention `.xp-gate/`; a reader cannot know the audit '
      + 'surface is part of the backup');
});
