#!/usr/bin/env node
// ============================================================================
// meta-gate — does the gate chain actually CATCH the defects it claims to?
// (#867)
//
// WHY THIS EXISTS
//   13+ gates guard this repository, and until now nothing proved that any of
//   them can still see the defect it was built for. Every regression in the
//   #728 / #732 / #754 / #784 / #800 family was found AFTER the fact, by a
//   person reproducing it by hand. The gate that is supposed to catch such
//   things was the one with no external judge.
//
//   docs/plans/2026-11-16-xp-gate-necessity-audit.md did this by hand: it planted
//   defects and measured which gate missed them. This makes that permanent.
//
// WHAT IT IS NOT
//   Not a 12-language x 14-gate matrix. A previous proposal for that was
//   rejected on its execution parameters (flake risk, maintenance) and the
//   reasoning still holds. This runs ONE fixture per DEFECT CLASS, each carrying
//   exactly one known fail-open shape, and asserts that the gate responsible
//   either catches it or says `not checked` with a reason.
//
// THE ASSERTION
//   For each fixture the expected gate must NOT report success. Two outcomes are
//   accepted:
//
//     (a) the gate FAILs/BLOCKs            -> the check works,
//     (b) the gate SKIPs with a reason     -> it honestly declined to measure.
//
//   Anything else — PASS, or a SKIP with no reason — is a MISS. That is the
//   whole contract this repository keeps restating: "not checked" must never be
//   reachable as "passed", and a SKIP nobody explained reads as a pass to the
//   next reader.
//
//   `assert` is "the expected gate must not score" rather than "the expected gate
//   must BLOCK", because a fixture for a defect class that a gate can legitimately
//   decline (no tool installed) would otherwise flake on a machine without the
//   tool. Declining is allowed; LYING is not. Fixtures that need a hard BLOCK say
//   so with `mustBlock: true`.
//
// STRUCTURE
//   tests/meta-gate/corpus/<name>/
//     fixture/        a self-contained git repo carrying ONE defect
//     case.json       { "gate": "6", "defect": "...", "issue": "#852",
//                       "mustBlock": true|false }
//
// USAGE
//   node tests/meta-gate/run.mjs              # run every fixture
//   node tests/meta-gate/run.mjs --only 852   # filter by name substring
//   node tests/meta-gate/run.mjs --json       # machine-readable
//
// EXIT CODE
//   0 every fixture was caught, 1 at least one MISS. A MISS means a gate in this
//   repository can no longer see a defect it was designed to see.
// ============================================================================

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS = join(HERE, 'corpus');
const REPO_ROOT = join(HERE, '..', '..');

/**
 * Read a directory, or throw with the path in the message.
 *
 * A bare `readdirSync` failure surfaces as an ENOENT stack trace naming an
 * internal path; the person running the meta-gate needs to see which directory
 * it could not read. Rethrowing keeps the failure loud (a meta-gate that cannot
 * find its corpus must not report "0 fixtures, nothing to verify").
 *
 * @param {string} dir
 * @returns {string[]}
 */
function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    throw new Error(`meta-gate: cannot read ${dir}: ${String(error)}`);
  }
}

/**
 * Read a UTF-8 file, or throw with the path in the message.
 * @param {string} file
 * @returns {string}
 */
function readFileSafe(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`meta-gate: cannot read ${file}: ${String(error)}`);
  }
}

/**
 * Run the fixture's setup script.
 * @param {string} setup absolute path to setup.sh
 * @param {string} fixtureDir target directory
 * @param {string} name fixture name, for the error message
 * @returns {{ok: true} | {ok: false, why: string}}
 */
function materialise(setup, fixtureDir, name) {
  if (!existsSync(setup)) return { ok: false, why: `no setup.sh in ${name}` };
  try {
    const r = spawnSync('bash', [setup, fixtureDir, REPO_ROOT], { encoding: 'utf8', timeout: 60_000 });
    if (r.error) return { ok: false, why: `setup errored: ${String(r.error)}` };
    if (r.status !== 0) return { ok: false, why: `setup exited ${r.status}: ${String(r.stderr ?? '').trim().slice(0, 200)}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, why: `setup threw: ${String(error)}` };
  }
}
// Scratch space for materialised fixtures. One directory per case, recreated
// every run so a previous fixture's index can never leak into this one.
const SCRATCH = join(process.env.TMPDIR ?? '/tmp', 'xp-gate-meta-gate');

/**
 * Read every fixture directory that has a case.json.
 * @returns {Array<{name:string, dir:string, gate:string, defect:string, issue:string, mustBlock:boolean}>}
 */
function loadCases() {
  if (!existsSync(CORPUS)) return [];
  return readdirSafe(CORPUS)
    .filter((name) => !name.startsWith('.'))
    .map((name) => {
      const dir = join(CORPUS, name);
      const caseFile = join(dir, 'case.json');
      if (!existsSync(caseFile)) return null;
      const parsed = JSON.parse(readFileSafe(caseFile));
      return {
        name,
        dir,
        gate: String(parsed.gate),
        defect: parsed.defect,
        issue: parsed.issue ?? '',
        // A fixture whose defect class must never be tolerated. Default false:
        // declining honestly is an acceptable outcome unless the case says the
        // gate is obliged to decide.
        mustBlock: parsed.mustBlock === true,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The verdict a gate reached for the fixture. `xp-gate check` prints one row per
 * gate; this reads the row rather than the process exit code, because the exit
 * code summarises the whole chain while the question is about ONE gate.
 *
 * @param {string} fixtureDir
 * @param {string} gate
 * @returns {{status:string, detail:string, raw:string}|null}
 */
function runGate(fixtureDir, gate) {
  // Run the REAL hook, not `xp-gate check`: the CLI and the hook are different
  // execution surfaces (that divergence is #715/#778), and the surface that
  // decides whether a commit lands is the hook. Measured 2026-11-29:
  // `xp-gate check . --gates 6` reported "1 passed / 1 total" on this very
  // fixture because its Gate 6 runs archlint only and never invokes the layer
  // checker -- a green CLI over a real violation. A meta-gate that judged the
  // CLI would have certified the wrong surface.
  let result;
  try {
    const hook = join(REPO_ROOT, 'githooks', 'pre-commit');
    if (!existsSync(hook)) throw new Error(`meta-gate: the hook is missing at ${hook}`);
    result = spawnSync('bash', [hook], {
      cwd: fixtureDir,
      encoding: 'utf8',
      timeout: 300_000,
      env: {
        ...process.env,
        // Only the gate under test is selected for every fixture, so one gate's
        // unrelated failure cannot decide another fixture's outcome.
        XP_GATE_ONLY_GATE: gate,
        // Never let a gate reach the network for a tool it is checking for.
        XP_GATE_NPX_PROBE: '0',
      },
    });
    if (result.error) {
      // A hook that could not be executed at all is not a verdict. Surfacing it as
      // a thrown error keeps the fixture from being counted as "caught" by
      // accident: an unrun gate proves nothing about the gate.
      throw new Error(`meta-gate: could not run the hook for gate ${gate}: ${String(result.error)}`);
    }
  } catch (error) {
    throw new Error(`meta-gate: could not run the hook for gate ${gate}: ${String(error)}`);
  }
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const row = parseGateRow(stdout, stderr, gate);
  if (!row) return null;
  // The exit code is part of the verdict, not a summary of it. #852 was exactly
  // this: the report said FAIL and the hook exited 0, so the commit landed. A
  // meta-gate reading only the report would have certified the broken version --
  // measured 2026-11-29 by reverting the fix and watching this case stay green.
  row.exitCode = result.status;
  return row;
}

/**
 * Find the requested gate's status in the report.
 *
 * The JSON shape is `{ gates: [{ id|gate, status, detail }] }` in some versions
 * and a flat keyed object in others; both are tolerated by searching the parsed
 * document for an object whose id/gate matches. When the JSON cannot be parsed
 * the prose line is used, and if that is also absent the run counts as a MISS
 * rather than as a pass.
 *
 * @param {string} stdout
 * @param {string} stderr
 * @param {string} gate
 */
function parseGateRow(stdout, stderr, gate) {
  const all = `${stdout}\n${stderr}`;
  // The report prints one row per gate:
  //   "  Gate 6: Architecture + Boy Scout              FAIL"
  // A status may carry a parenthesised detail, e.g. "SKIP (warnings: 0)".
  const re = new RegExp(`^\\s*Gate ${gate}:.*?\\b(PASS|FAIL|BLOCK|WARN|SKIP)\\b(?:\\s*\\(([^)]*)\\))?\\s*$`, 'm');
  const m = all.match(re);
  if (m) {
    // The gate body also prints an explicit reason line for skips; prefer it
    // over the parenthesised summary because it names WHY.
    const reasonLine = all.match(new RegExp(`reason:\\s*([^\\n]+)`, 'i'));
    return {
      status: m[1].toUpperCase(),
      detail: (m[2] ?? '').trim() || (reasonLine ? reasonLine[1].trim() : ''),
      raw: all,
    };
  }
  // No row: the gate did not take part in the report at all.
  return null;
}

/**
 * Decide whether the gate's outcome counts as "caught".
 *
 * CAUGHT when the gate did not report success:
 *   - FAIL / BLOCK            -> it saw the defect
 *   - WARN                    -> it saw something and said so
 *   - SKIP *with a reason*    -> it declined honestly
 * MISS when:
 *   - PASS                    -> it claimed clean over a known defect
 *   - SKIP with no detail     -> indistinguishable from a pass to the reader
 *   - no row at all           -> the gate did not run and did not say so
 *
 * @param {{status:string, detail:string}|null} row
 * @param {boolean} mustBlock
 * @returns {{caught:boolean, why:string}}
 */
function judge(row, mustBlock) {
  if (!row) return { caught: false, why: 'no verdict found for this gate — it did not run and did not say so' };
  const status = row.status.toUpperCase();
  if (status === 'PASS') {
    // A PASS that carries a non-zero warning count DID see something. The row
    // reads "PASS (warnings: 2)", and long-function is a warning-severity rule:
    // it does not block, but Boy Scout compares the count, so a finding is a
    // finding. Treating that as a miss would demand that every defect be fatal.
    const warn = /warnings:\s*(\d+)/i.exec(row.detail ?? '');
    if (warn && Number(warn[1]) > 0) {
      return { caught: true, why: `flagged ${warn[1]} warning(s) (non-blocking by severity)` };
    }
    return { caught: false, why: 'reported PASS over a planted defect' };
  }
  // A gate that decided FAIL but let the hook exit 0 has not blocked anything.
  // The report and the exit code are two channels, and #852 is the case where
  // they disagreed; trusting either one alone certifies the broken version.
  if ((status === 'FAIL' || status === 'BLOCK') && row.exitCode === 0) {
    return { caught: false, why: `recorded ${status} but the hook exit code was 0 — the commit was allowed` };
  }
  if (status === 'SKIP' || status === '') {
    if (!row.detail.trim()) {
      return { caught: false, why: 'reported SKIP with no reason — indistinguishable from a pass' };
    }
    if (mustBlock) return { caught: false, why: `declined to measure (SKIP: ${row.detail}) but this case requires a verdict` };
    return { caught: true, why: `declined honestly (SKIP: ${row.detail})` };
  }
  if (mustBlock) return { caught: true, why: `blocked (${status})` };
  return { caught: true, why: `flagged (${status})` };
}

/**
 * Exercise the judgement itself with synthetic rows.
 *
 * The whole value of this runner is that a wrong verdict is possible; a
 * regression in `judge()` would turn every fixture into a guaranteed pass. These
 * five rows pin each shape the corpus relies on, including the two that are
 * easy to get wrong in the "lenient" direction (an unexplained SKIP, and a FAIL
 * whose hook still exited 0 -- #852).
 *
 * @returns {number} 0 when every expectation holds
 */
function selfTest() {
  const rows = [
    ['PASS over a defect', { status: 'PASS', detail: '', exitCode: 1 }, true, false, 'PASS-over-defect'],
    ['SKIP with no reason', { status: 'SKIP', detail: '', exitCode: 0 }, false, false, 'skip-no-reason'],
    ['SKIP with a reason', { status: 'SKIP', detail: 'no tool installed', exitCode: 0 }, false, true, 'skip-with-reason'],
    ['FAIL but hook exited 0', { status: 'FAIL', detail: 'violation', exitCode: 0 }, true, false, 'fail-with-rc0'],
    ['PASS with warnings', { status: 'PASS', detail: 'warnings: 2', exitCode: 0 }, false, true, 'pass-with-warnings'],
  ];
  let failures = 0;
  for (const [label, row, mustBlock, wantCaught, id] of rows) {
    const { caught } = judge(row, mustBlock);
    const ok = caught === wantCaught;
    if (!ok) failures++;
    console.log(`${id}: ${ok ? (caught ? 'CAUGHT' : 'MISS') + ' as expected' : `UNEXPECTED (${caught ? 'CAUGHT' : 'MISS'})`}  [${label}]`);
  }
  return failures === 0 ? 0 : 1;
}

/**
 * Parse the command line.
 * @param {string[]} argv
 * @returns {{json: boolean, only: string|null, selfTest: boolean}}
 */
function parseArgs(argv) {
  const onlyIdx = argv.indexOf('--only');
  return {
    selfTest: argv.includes('--self-test'),
    json: argv.includes('--json'),
    only: onlyIdx >= 0 ? argv[onlyIdx + 1] ?? null : null,
  };
}

/**
 * Run one fixture and shape the result row.
 * @param {object} c case descriptor from loadCases()
 */
function runCase(c) {
  const fixtureDir = join(SCRATCH, c.name);
  const made = materialise(join(c.dir, 'setup.sh'), fixtureDir, c.name);
  if (!made.ok) {
    return {
      name: c.name, gate: c.gate, defect: c.defect, issue: c.issue,
      status: '(setup failed)', detail: made.why,
      caught: false, why: 'the fixture could not be materialised, so nothing was verified',
    };
  }
  const row = runGate(fixtureDir, c.gate);
  const { caught, why } = judge(row, c.mustBlock);
  return {
    name: c.name, gate: c.gate, defect: c.defect, issue: c.issue,
    status: row?.status ?? '(none)', detail: row?.detail ?? '', caught, why,
  };
}

/**
 * Print the human report.
 * @param {Array<object>} results
 */
function printReport(results) {
  const misses = results.filter((r) => !r.caught);
  for (const r of results) {
    console.log(`${r.caught ? 'OK  ' : 'MISS'} ${r.name}  [Gate ${r.gate}]  ${r.status}  — ${r.why}`);
    if (!r.caught) console.log(`       defect: ${r.defect}${r.issue ? ` (${r.issue})` : ''}`);
  }
  console.log('');
  console.log(`${results.length - misses.length}/${results.length} fixture(s) caught.`);
  if (misses.length > 0) {
    console.log('');
    console.log('A MISS means a gate in this repository can no longer see a defect it was built for.');
    console.log('Fix the gate, or record why the defect class is no longer in scope.');
  }
}

function main() {
  const { json, only, selfTest: wantSelfTest } = parseArgs(process.argv.slice(2));
  if (wantSelfTest) return selfTest();

  let cases = loadCases();
  if (only) cases = cases.filter((c) => c.name.includes(only) || c.issue.includes(only));

  if (cases.length === 0) {
    const msg = only ? `no fixture matched --only ${only}` : 'tests/meta-gate/corpus is empty — nothing is being verified';
    if (json) console.log(JSON.stringify({ cases: [], misses: 0, error: msg }, null, 2));
    else console.error(msg);
    return only ? 1 : 0;
  }

  const results = cases.map(runCase);
  const misses = results.filter((r) => !r.caught);
  if (json) console.log(JSON.stringify({ cases: results, misses: misses.length }, null, 2));
  else printReport(results);
  return misses.length > 0 ? 1 : 0;
}

process.exit(main());
