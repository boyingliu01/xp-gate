// @test REQ-898 the recall history must survive the CI run that records it
// @intent meta-gate answers "did we catch the planted defects TODAY". The trend
//         answers the question that actually matters: is recall DEGRADING, and
//         which fixture started it.
//
//         The recording pipeline existed and reported success every night:
//
//             history: recorded 5/5 caught -> .meta-gate-history.jsonl
//             Record the recall in the history -> success
//
//         -- and the artifact carried exactly ONE file, `meta-gate-result.json`.
//         Two independent causes, each of which alone was enough to destroy the
//         series:
//
//           1. `upload-artifact@v4` EXCLUDES dotfiles by default, so the history
//              was written, logged, and silently dropped from the upload.
//           2. The file was never written BACK to the repository, so even a
//              successful upload was per-run: the next night started from nothing
//              and `--trend` always saw a single entry.
//
//         Both share a shape worth pinning: the step SUCCEEDS and the artefact it
//         exists to produce does not exist. That is the fail-open family this
//         repository keeps closing, one level up in the pipeline.
//
// @covers AC-898-01 the artifact keeps dotfiles, so the history is uploaded
// @covers AC-898-02 the history is committed back, making the series survive runs
// @covers AC-898-03 `--append` accumulates rather than replacing
// @covers AC-898-04 `--trend` reports a fixture change across runs (anti-vacuity)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'meta-gate.yml');
const HISTORY = path.join(REPO_ROOT, 'tests', 'meta-gate', 'history.mjs');

const read = () => fs.readFileSync(WORKFLOW, 'utf8');

describe('meta-gate recall history (#898)', () => {
  test('AC-898-01: the artifact step opts in to hidden files', () => {
    const workflow = read();
    expect(workflow).toMatch(/include-hidden-files:\s*true/);
    // ...and the history is actually in the uploaded path list, or the flag is moot.
    expect(workflow).toMatch(/\.meta-gate-history\.jsonl/);
  });

  test('AC-898-02: the history is pushed back to the repository', () => {
    // An artifact alone is per-run. Without a write-back, --trend can only ever
    // see one entry, which is the state this issue was filed against.
    const workflow = read();
    expect(workflow).toMatch(/git push origin HEAD:main/);
    expect(workflow).toMatch(/contents:\s*write/);
  });

  test('AC-898-03: --append accumulates, and AC-898-04 --trend detects a change', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-history-'));
    const historyFile = path.join(dir, 'h.jsonl');
    // Fixture writes must fail LOUDLY: a silently failed write would make the
    // accumulation assertion below pass against a file that never grew.
    const write = (name, caught) => {
      const file = path.join(dir, `${name}.json`);
      try {
        fs.writeFileSync(file, JSON.stringify({ cases: [{ name: 'fx', caught }] }));
      } catch (err) {
        throw new Error(`fixture write failed for ${name}: ${err.message}`);
      }
      return file;
    };

    const record = (name, caught) => {
      const file = write(name, caught);
      execFileSync(process.execPath, [HISTORY, '--append', historyFile, '--json', file, '--version', 'v1']);
      return file;
    };

    const first = record('a', true);
    record('b', true);
    // A regression: the same fixture stops being caught.
    const third = record('c', false);

    const lines = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
    expect(lines.length).toBe(3);

    // The trend must NAME the fixture that changed, not just move a total.
    //
    // A detected REGRESSION exits non-zero on purpose -- it is the signal a CI step
    // should act on -- so the output is captured rather than the status demanded.
    let trend = '';
    try {
      trend = execFileSync(process.execPath, [HISTORY, '--trend', historyFile], { encoding: 'utf8' });
    } catch (err) {
      trend = String(err.stdout ?? '');
    }
    expect(trend).toMatch(/fx/);
    expect(trend).toMatch(/CAUGHT\s*->\s*MISS|REGRESSED|changed state/i);

    fs.rmSync(dir, { recursive: true, force: true });
    void first; void third;
  });
});
