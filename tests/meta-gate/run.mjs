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
//   node tests/meta-gate/run.mjs --audit-corpus [N]
//                                             # #897: check the last N commits
//                                             # for fail-open fixes that added
//                                             # no fixture
//
// EXIT CODE
//   0 every fixture was caught, 1 at least one MISS. A MISS means a gate in this
//   repository can no longer see a defect it was designed to see.
//
// WHY THE CORPUS HAS TO GROW (#897)
//   A corpus that only contains defects ALREADY bitten by is an archive, not a
//   probe: the fifth defect class is still discovered the old way — by someone
//   being hurt by it — and only then added. The fix is procedural, so it is
//   enforced here rather than written in a README nobody re-reads: `--audit-corpus`
//   walks recent history and reports every commit that repaired a fail-open defect
//   without adding a fixture. See `isFailOpenFix` for how a commit is classified.
// ============================================================================

import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS = join(HERE, 'corpus');
const REPO_ROOT = join(HERE, '..', '..');
const GATE_MANIFEST = JSON.parse(readFileSync(join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-manifest.json'), 'utf8'));

/**
 * Every gate identity a fixture's token may resolve to at output time.
 *
 * A legacy row can bind more than one semantic gate (row 5 = G-COVERAGE +
 * G-TEST), and the scenario path prints only the gate its check bound to
 * (`gate G-TEST = …`). Returning a single "first" id made the parser blind to
 * the line the gate actually printed, which read as "the gate did not run" —
 * so every candidate is offered and the first matching line wins.
 */
function canonicalGateTokens(gate) {
  const token = String(gate);
  const ids = new Set([token]);
  if (Object.prototype.hasOwnProperty.call(GATE_MANIFEST.gates, token)) ids.add(token);
  for (const [id, meta] of Object.entries(GATE_MANIFEST.gates)) {
    if ((meta.aliases || []).includes(token)) ids.add(id);
  }
  const row = GATE_MANIFEST.legacy.registryRows
    .find((candidate) => String(candidate.number) === token || candidate.name === token);
  if (row && Array.isArray(row.gates)) for (const id of row.gates) ids.add(id);
  return [...ids];
}
/**
 * Default history window for `--audit-corpus` (#897).
 *
 * 200 commits is roughly four months at this repository's pace. A shorter window
 * re-reports the same unfixed backlog every night; a longer one asks for a
 * rebase-able fixture for a defect whose code no longer exists in a form the
 * current gates could be pointed at.
 */
const DEFAULT_AUDIT_WINDOW = 200;
const ERROR_DETAIL_MAX_WIDTH = 300;
const SHORT_SHA_LENGTH = 8;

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
    // The scenario path's gate-policy layer treats a missing Boy Scout lint
    // baseline as a fail-closed policy error (the legacy chain treated it as
    // "no baseline, plain verdict"). Fixtures carry no baseline of their own,
    // so give them the empty (legacy-shape) baseline: the verdict then comes
    // from the gate itself, which is what the case is about. A fixture that
    // ships its own baseline keeps it.
    const baseline = join(fixtureDir, '.xp-gate', 'lint-baseline.json');
    if (!existsSync(baseline)) {
      mkdirSync(join(fixtureDir, '.xp-gate'), { recursive: true });
      writeFileSync(baseline, '{}\n');
    }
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
        hook: parsed.hook === 'pre-push' ? 'pre-push' : 'pre-commit',
        mode: parsed.mode === 'full' ? 'full' : 'incremental',
        gate: String(parsed.gate),
        defect: parsed.defect,
        issue: parsed.issue ?? '',
        // A fixture whose defect class must never be tolerated. Default false:
        // declining honestly is an acceptable outcome unless the case says the
        // gate is obliged to decide.
        mustBlock: parsed.mustBlock === true,
        // Optional environment for the gate run (#838). A defect class can BE
        // "the tool could not do the job", and that cannot be planted without
        // controlling what the gate finds on PATH. Only PATH is accepted: it is
        // the one variable whose effect is contained to tool resolution, and an
        // arbitrary case-supplied env would let a fixture mute a gate by setting
        // its own bypass flag -- the corpus would then certify a gate it had
        // switched off.
        env: parsed.env && typeof parsed.env.PATH === 'string' ? { PATH: parsed.env.PATH } : {},
        // Gate-0 fixtures need the full hook on a protected branch: the
        // XP_GATE_ONLY_GATE guard intentionally refuses narrowing there.
        onlyGate: parsed.onlyGate !== false,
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
 * @param {Record<string,string>} [extraEnv] case-declared environment
 * @returns {{status:string, detail:string, raw:string}|null}
 */
/** CI/agent enforcement vars deleted from isolated local fixture runs. */
const ISOLATED_FIXTURE_ENV_VARS = ['CI', 'XP_GATE_AGENT_SESSION'];

function runGate(fixtureDir, gate, extraEnv = {}, hookName = 'pre-commit', onlyGate = true) {
  // Run the REAL hook, not `xp-gate check`: the CLI and the hook are different
  // execution surfaces (that divergence is #715/#778), and the surface that
  // decides whether a commit lands is the hook. Measured 2026-11-29:
  // `xp-gate check . --gates 6` reported "1 passed / 1 total" on this very
  // fixture because its G-ARCH runs archlint only and never invokes the layer
  // checker -- a green CLI over a real violation. A meta-gate that judged the
  // CLI would have certified the wrong surface.
  let result;
  try {
    const hook = join(REPO_ROOT, 'githooks', hookName);
    if (!existsSync(hook)) throw new Error(`meta-gate: the hook is missing at ${hook}`);
    // True removal of CI/agent enforcement context (not empty strings) so
    // presence-based consumers see an unambiguous local fixture run.
    // Shared constant keeps the scrub list in one place for assertions.
    const env = { ...process.env };
    for (const key of ISOLATED_FIXTURE_ENV_VARS) delete env[key];
    Object.assign(env, {
      // Never let a gate reach the network for a tool it is checking for.
      XP_GATE_NPX_PROBE: '0',
      // The scenario path is the one real commits run (default, no opt-out),
      // so the corpus judges THOSE gate bodies, not the removed legacy chain.
      XP_GATE_SCENARIO_HOOK: '1',
      // The fixture lives outside this checkout; its hook-orchestrator would
      // otherwise fall back to a global `xp-gate` that may predate
      // --manifest-hash. Pin the CLI under test to THIS checkout.
      XP_GATE_CLI: join(REPO_ROOT, 'src', 'npm-package', 'bin', 'xp-gate.js'),
      // Last, so a case can shadow a tool (PATH is the only case-declared env
      // var accepted by loadCases/resolveCaseEnv). Some defect classes ARE
      // "the tool could not do the job" (#838), so cases must control PATH.
      ...extraEnv,
    });
    const spawnOpts = { cwd: fixtureDir, encoding: 'utf8', timeout: 300_000, env };
    if (hookName === 'pre-push') {
      // The scenario path narrows the plan through XP_GATE_ONLY_GATE (the
      // pre-push hook enters the orchestrator when XP_GATE_PREPUSH_GATE is
      // unset), and reads the pushed refs from stdin (an empty stdin stands
      // gates down as a false clean).
      if (onlyGate) env.XP_GATE_ONLY_GATE = gate;
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixtureDir, encoding: 'utf8' }).trim();
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: fixtureDir, encoding: 'utf8' }).trim() || 'main';
      spawnOpts.input = `refs/heads/${branch} ${head} refs/heads/${branch} ${'0'.repeat(40)}\n`;
    } else if (onlyGate) {
      // Only the gate under test is selected for every fixture, so one gate's
      // unrelated failure cannot decide another fixture's outcome.
      env.XP_GATE_ONLY_GATE = gate;
    }
    result = spawnSync('bash', [hook], spawnOpts);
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
  const row = parseGateRow(stdout, stderr, gate, hookName);
  if (!row) return null;
  // The exit code is part of the verdict, not a summary of it. #852 was exactly
  // this: the report said FAIL and the hook exited 0, so the commit landed. A
  // meta-gate reading only the report would have certified the broken version --
  // measured 2026-11-29 by reverting the fix and watching this case stay green.
  row.exitCode = result.status;
  return row;
}

/**
 * Scenario-path verdict line: `[xp-gate check --scenario <s>] gate <id> = <STATUS> (<reason>)`.
 *
 * The legacy chain prints its own report rows; the scenario path prints this
 * line per gate. A gate the scenario did not evaluate (not in the plan, or
 * deselected by XP_GATE_ONLY_GATE) has no line — returning null lets the caller
 * fall through to the legacy shapes, which is a MISS rather than a fabricated
 * pass.
 *
 * @param {string} all combined stdout+stderr
 * @param {string} gate gate id (legacy id or G-* token in the case)
 * @returns {{status:string, detail:string, raw:string}|null}
 */
function parseScenarioGateVerdict(all, gate) {
  const tokens = canonicalGateTokens(gate);
  for (const token of new Set(tokens)) {
    const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\[xp-gate check --scenario [^\\]]+\\] gate ${esc} = (PASS|FAIL|BLOCK|WARN|SKIP|NOT_CHECKED|ERROR)(?: \\(([^\\n]*)\\))?\\s*$`, 'm');
    const m = re.exec(all);
    if (m) return { status: m[1].toUpperCase(), detail: (m[2] ?? '').trim(), raw: all };
  }
  return null;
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
function parseGateRow(stdout, stderr, gate, hookName = 'pre-commit') {
  const all = `${stdout}\n${stderr}`;
  // Scenario path (the default execution path since S2): the orchestrator prints
  // one verdict line per gate it evaluated, "gate <id> = <STATUS> (<reason>)".
  // Read it FIRST: the scenario hook exits before the quality report is written,
  // so the legacy report rows below read all-SKIP.
  const scenarioVerdict = parseScenarioGateVerdict(all, gate);
  if (scenarioVerdict) return scenarioVerdict;
  if (hookName === 'pre-push') {
    // Pre-push gates print banners/status lines instead of the pre-commit
    // quality report: "❌ GATE MW: CODE WALKTHROUGH REQUIRED - PUSH BLOCKED",
    // "SKIP — G-MUTATION.", "SKIP — module not found" under the GATE ML banner, etc.
    const lines = all.split('\n');
    const esc = String(gate).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blockRe = new RegExp(`GATE ${esc}\\b[^\\n]*(?:BLOCKED|REQUIRED|STALE|FAILED|FAIL\\b)|Gate ${esc}\\b[^\\n]*(?:BLOCKED|REQUIRED)`, 'i');
    const skipGateRe = new RegExp(`SKIP(?:PED)?\\s*[—-]?\\s*Gate ${esc}\\b|Gate ${esc}\\b[^\\n]*(?:SKIP|skipping|not verified|not_run)`, 'i');
    const blockLine = lines.find((l) => blockRe.test(l));
    if (blockLine) return { status: 'BLOCK', detail: blockLine.trim(), raw: all };
    const skipLine = lines.find((l) => skipGateRe.test(l));
    if (skipLine) return { status: 'SKIP', detail: skipLine.trim(), raw: all };
    // G-PREPUSH-SPRINT (sprint-gate.sh) reports a JSON decision/reason line.
    if (String(gate) === 'S') {
      const decision = all.match(/"decision"\s*:\s*"(skip|pass|block|fail)"(?:[^}]*"reason"\s*:\s*"([^"]*)")?/i);
      if (decision) {
        const status = decision[1].toLowerCase() === 'skip' ? 'SKIP' : 'BLOCK';
        return { status, detail: decision[2] || decision[0], raw: all };
      }
    }
    // Section-based: from the GATE <gate> banner to the next banner.
    const start = lines.findIndex((l) => new RegExp(`^\\s*GATE ${esc}\\b`).test(l));
    if (start >= 0) {
      let end = lines.length;
      for (let i = start + 1; i < lines.length; i += 1) {
        if (/^\s*GATE [A-Z0-9]+\b/.test(lines[i]) || /ALL CHECKS PASSED|NO BLOCKING FAILURES|Proceeding with push/.test(lines[i])) {
          end = i;
          break;
        }
      }
      const section = lines.slice(start + 1, end);
      const skipSect = section.find((l) => /SKIP|skipping|not verified|not_run/i.test(l));
      if (skipSect) return { status: 'SKIP', detail: skipSect.trim(), raw: all };
      const passSect = section.find((l) => /ALL CHECKS PASSED|\bPASS\b/.test(l));
      if (passSect) return { status: 'PASS', detail: passSect.trim(), raw: all };
    }
    return null;
  }
  // The report prints one row per gate:
  //   "  G-ARCH: Architecture + Boy Scout              FAIL"
  // A status may carry a parenthesised detail, e.g. "SKIP (warnings: 0)".
  const re = new RegExp(`^\\s*Gate ${gate}:.*?\\b(PASS|FAIL|BLOCK|WARN|SKIP)\\b(?:\\s*\\(([^)]*)\\))?\\s*$`, 'm');
  const m = all.match(re);
  if (m) {
    // The gate body also prints an explicit reason line for skips; prefer it
    // over the parenthesised summary because it names WHY.
    const reasonLine = all.match(new RegExp(`reason:\\s*([^\\n]+)`, 'i'));
    const skipProse = all.match(new RegExp(`SKIPPED\\s*-\\s*Gate ${gate}:[^\\n]*\\(([^)]*)\\)`, 'i'));
    const wanted = (m[2] ?? '').trim() || (reasonLine ? reasonLine[1].trim() : (skipProse ? skipProse[1].trim() : ''));
    if (wanted) return { status: m[1].toUpperCase(), detail: wanted, raw: all };
    // Some gates print the reason only inside their own output block, without
    // a "Gate N:" prefix (gate 2 "SKIPPED - Duplicate code (jscpd analysed no
    // files)", gate 10 "SKIPPED - SAST (semgrep runtime error)", gate 13
    // "XP_G13_REASON: ..."). The summary row is "SKIP" with no parens.
    const lines = all.split('\n');
    const escPc = String(gate).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startIdx = lines.findIndex((l) => new RegExp(`(?:→|Gate)\\s*Gate ${escPc}:|Gate ${escPc}:`).test(l));
    let detail = '';
    if (startIdx >= 0) {
      const block = [];
      for (let i = startIdx; i < lines.length; i += 1) {
        if (i > startIdx && /→ Gate \d|Quality Report|📊/.test(lines[i])) break;
        block.push(lines[i]);
      }
      const section = block.join('\n');
      const xpReason = section.match(/XP_G\d+_REASON:\s*([^\n]+)/);
      if (xpReason) detail = xpReason[1].trim();
      if (!detail) {
        const sk = section.match(/(?:⏭️|⚠️|❌)?\s*SKIPPED\s*[-—]\s*([^\n]+)/);
        if (sk) detail = sk[1].trim();
      }
    }
    return { status: m[1].toUpperCase(), detail, raw: all };
  }
  // G-VERSION has no summary row: its verdict is the banner/text block. On a
  // protected branch the hook stops at G-VERSION with the ERROR text.
  if (String(gate) === '0') {
    if (/VERSION CONSISTENCY CHECK \(G-VERSION\)/.test(all) && /\bERROR:/.test(all)) {
      return { status: 'BLOCK', detail: 'production source on protected branch without VERSION/CHANGELOG', raw: all };
    }
    const g0pass = all.match(/PASSED - G-VERSION:[^\n]*/);
    if (g0pass) return { status: 'PASS', detail: g0pass[0].trim(), raw: all };
  }
  // No numeric report row: some prelude gates (12b/12c) only print a prose
  // status line, e.g. "❌ BLOCKED - G-MIRROR: ... has no mirror". Read that
  // line rather than reporting the fixture as a MISS on a formatting detail.
  const escapedGate = String(gate).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prosePatterns = [
    { status: 'BLOCK', re: new RegExp(`BLOCKED\\s*-\\s*Gate ${escapedGate}:[^\\n]*`, 'i') },
    { status: 'SKIP', re: new RegExp(`SKIPPED\\s*-\\s*Gate ${escapedGate}:[^\\n]*`, 'i') },
    { status: 'PASS', re: new RegExp(`PASSED\\s*-\\s*Gate ${escapedGate}:[^\\n]*`, 'i') },
  ];
  for (const { status, re } of prosePatterns) {
    const hit = all.match(re);
    if (hit) return { status, detail: hit[0].trim(), raw: all };
  }
  // No row and no prose: the gate did not take part in the report at all.
  return null;
}

/**
 * A PASS that carries a non-zero warning count DID see something.
 *
 * The row reads "PASS (warnings: 2)", and long-function is a warning-severity
 * rule: it does not block, but Boy Scout compares the count, so a finding is a
 * finding. Treating that as a miss would demand that every defect be fatal.
 *
 * @param {string} detail
 * @returns {boolean}
 */
function passCarriesFindings(detail) {
  const warn = /warnings:\s*(\d+)/i.exec(detail ?? '');
  return Boolean(warn) && Number(warn[1]) > 0;
}

/**
 * Decide the verdict for a row the gate DID produce.
 *
 * Split out of `judge` to keep each branch's reason next to its condition: the
 * decision table is the whole value of this runner, and inlined it measured
 * cognitive complexity 16 — above the threshold the same repository enforces.
 *
 * @param {{status:string, detail:string, exitCode?:number}} row
 * @param {boolean} mustBlock
 * @returns {{caught:boolean, why:string}}
 */
function judgeRow(row, mustBlock) {
  const status = row.status.toUpperCase();
  if (status === 'PASS') {
    return passCarriesFindings(row.detail)
      ? { caught: true, why: `flagged ${/warnings:\s*(\d+)/i.exec(row.detail)[1]} warning(s) (non-blocking by severity)` }
      : { caught: false, why: 'reported PASS over a planted defect' };
  }
  // A gate that decided FAIL but let the hook exit 0 has not blocked anything.
  // The report and the exit code are two channels, and #852 is the case where
  // they disagreed; trusting either one alone certifies the broken version.
  if ((status === 'FAIL' || status === 'BLOCK') && row.exitCode === 0) {
    return { caught: false, why: `recorded ${status} but the hook exit code was 0 — the commit was allowed` };
  }
  if (status === 'SKIP' || status === '') {
    // An unexplained SKIP is indistinguishable from a pass to the next reader.
    if (!row.detail.trim()) return { caught: false, why: 'reported SKIP with no reason — indistinguishable from a pass' };
    if (mustBlock) return { caught: false, why: `declined to measure (SKIP: ${row.detail}) but this case requires a verdict` };
    return { caught: true, why: `declined honestly (SKIP: ${row.detail})` };
  }
  return { caught: true, why: mustBlock ? `blocked (${status})` : `flagged (${status})` };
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
  return judgeRow(row, mustBlock);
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
  // #897: the audit's fail-open classifier must read the WHOLE message, not just
  // the subject. These synthetic rows pin that judgement without depending on
  // real history (the 120-commit window drifts as the repo advances, and once
  // the fail-open fixes age out, a history-based test reports "0/0" and fails
  // for a reason unrelated to the classifier -- the flake this self-test ends).
  const auditRows = [
    ['body carries the signal', 'fix(check): align baseline\n\nThe old version warned and returned 0 -- the fail-open #852 closed.', true, 'audit-body-signal'],
    ['subject carries the signal', 'fix(gate): fail-open regression in gate 3', true, 'audit-subject-signal'],
    ['non-fix with signal', 'refactor(check): mention fail-open in body only', false, 'audit-non-fix'],
    ['fix without signal', 'fix(check): typo in error message', false, 'audit-no-signal'],
  ];
  for (const [label, message, want, id] of auditRows) {
    const got = isFailOpenFix(message);
    const ok = got === want;
    if (!ok) failures++;
    console.log(`${id}: ${ok ? (got ? 'CAUGHT' : 'SKIPPED') + ' as expected' : `UNEXPECTED (${got ? 'CAUGHT' : 'SKIPPED'})`}  [${label}]`);
  }
  return failures === 0 ? 0 : 1;
}

/**
 * Parse the command line.
 * @param {string[]} argv
 * @returns {{json: boolean, only: string|null, selfTest: boolean, audit: number|null, report: boolean, verifyFixtures: boolean}}
 */
/**
 * Check that every fixture names the commit it was built against (#897).
 *
 * WHY THIS IS A CHECK AND NOT A CONVENTION. A fixture's value is entirely in its
 * ability to go RED on the pre-fix code. A fixture that stays green no matter what
 * proves nothing, and three of them were found by hand this way:
 *
 *   #819  unbuildable -- the checker's last resolution tier is the hook's own
 *         directory, which for any fixture is THIS repository, so "not found"
 *         cannot happen.
 *   #732  satisfied by a SECOND discovery path (ccn-report's SOURCE_EXT always
 *         listed .mjs), so removing .mjs from the classifier changed nothing.
 *   #907  a stand-in placed where the gate never looks, so it measured a different
 *         branch and reported an honest SKIP -- a green fixture proving nothing.
 *
 * Finding each took a manual revert-and-observe. That method is correct and does
 * not scale; it depends on guessing which file the verdict flows through. Requiring
 * every fixture to NAME its counter-evidence makes the claim auditable: an
 * undeclared fixture is one nobody has demonstrated can fail.
 *
 * This does not prove falsifiability -- only running against the pre-fix revision
 * does that. It makes the assertion checkable, which is the part a human forgets.
 *
 * @param {{root: string}} ctx
 * @returns {number} exit code
 */
function verifyFixtures(ctx) {
  const corpusDir = join(ctx.root, 'tests', 'meta-gate', 'corpus');
  let names = [];
  try {
    names = readdirSync(corpusDir).filter((n) => existsSync(join(corpusDir, n, 'case.json')));
  } catch {
    console.error(`no corpus at ${corpusDir}`);
    return 1;
  }
  const problems = [];
  for (const name of names) {
    let c;
    try {
      c = JSON.parse(readFileSync(join(corpusDir, name, 'case.json'), 'utf8'));
    } catch (err) {
      problems.push(`${name}: case.json is unreadable (${err.message})`);
      continue;
    }
    if (c.hook !== 'pre-commit' && c.hook !== 'pre-push') {
      problems.push(`${name}: hook must be pre-commit or pre-push (got ${JSON.stringify(c.hook)})`);
    }
    if (c.mode !== 'incremental' && c.mode !== 'full') {
      problems.push(`${name}: mode must be incremental or full (got ${JSON.stringify(c.mode)})`);
    }
    if ('onlyGate' in c && typeof c.onlyGate !== 'boolean') {
      problems.push(`${name}: onlyGate must be a boolean (got ${JSON.stringify(c.onlyGate)})`);
    }
    const sha = c.regressionCommit;
    if (typeof sha !== 'string' || !/^[0-9a-f]{7,40}$/.test(sha)) {
      problems.push(`${name}: no regressionCommit -- nobody has shown this fixture can fail`);
      continue;
    }
    let exists = false;
    try {
      execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: ctx.root, stdio: 'ignore' });
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) problems.push(`${name}: regressionCommit ${sha} is not a commit in this repository`);
  }
  if (problems.length > 0) {
    console.error('fixture declarations:');
    for (const p of problems) console.error(`  ${p}`);
    console.error(`\n${problems.length} of ${names.length} fixture(s) cannot name their counter-evidence.`);
    return 1;
  }
  console.log(`OK: every fixture names its regression commit (${names.length} fixtures)`);
  return 0;
}

function parseArgs(argv) {
  const onlyIdx = argv.indexOf('--only');
  const auditIdx = argv.indexOf('--audit-corpus');
  return {
    selfTest: argv.includes('--self-test'),
    report: argv.includes('--report'),
    json: argv.includes('--json'),
    only: onlyIdx >= 0 ? argv[onlyIdx + 1] ?? null : null,
    // #897: default window of commits to check, or null when not auditing.
    audit: auditIdx >= 0 ? Number(argv[auditIdx + 1] ?? DEFAULT_AUDIT_WINDOW) : null,
    // #897: check that every fixture names a REAL commit it was built against.
    verifyFixtures: argv.includes('--verify-fixtures'),
  };
}

/**
 * Turn a case's declared PATH into the environment the gate run receives.
 *
 * `$FIXTURE_DIR` is expanded here rather than by the shell so a case can name a
 * directory inside its own materialised fixture without knowing where the runner
 * put it. Everything else is passed through untouched.
 *
 * @param {{env?: Record<string,string>}} c
 * @param {string} fixtureDir
 * @returns {Record<string,string>}
 */
function resolveCaseEnv(c, fixtureDir) {
  if (!c.env || typeof c.env.PATH !== 'string') return {};
  // Keep the runtime reachable: a case's restricted PATH is meant to control
  // which ANALYSERS are found (shims for gitleaks/semgrep), not to hide the
  // node binary the gates themselves run on. CI installs node under a
  // toolcache directory that is not /usr/bin.
  const restricted = c.env.PATH.replaceAll('$FIXTURE_DIR', fixtureDir);
  const nodeDir = dirname(process.execPath);
  return { PATH: `${restricted}${delimiter}${nodeDir}` };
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
  const row = runGate(fixtureDir, c.gate, resolveCaseEnv(c, fixtureDir), c.hook, c.onlyGate);
  const { caught, why } = judge(row, c.mustBlock);
  return {
    name: c.name, hook: c.hook, mode: c.mode, gate: c.gate, defect: c.defect, issue: c.issue,
    status: row?.status ?? '(none)', detail: row?.detail ?? '', caught, why,
  };
}

/**
 * Classify a commit as repairing a fail-open defect.
 *
 * The match is on the WHOLE message, not the subject. Measured on this
 * repository: `--grep fail-open` over 300 commits finds 48, but almost none say
 * it in the subject — the phrase appears in the BODY, where the reasoning lives
 * ("The previous version warned and returned 0 -- which restores exactly the
 * fail-open #852 closed"). A subject-only classifier found 0 of those 48, which
 * is the same "the check ran and saw nothing" failure the corpus exists to
 * prevent.
 *
 * The vocabulary is the one this project actually uses for the family
 * (`#728/#732/#754/#784/#800` are all described in these terms). A false
 * negative means one commit escapes a reminder; a false POSITIVE asks for a
 * fixture that may have no reproducible defect to plant, and a check people
 * learn to override is worse than none — so the patterns stay narrow.
 *
 * @param {string} message full commit message
 * @returns {boolean}
 */
function isFailOpenFix(message) {
  if (!/^fix/i.test(message)) return false;
  return /\bfail[- ]open\b|not checked|silently|invisible|\x22not checked\x22|no problem/i.test(message);
}

/**
 * Which of these paths add a corpus fixture?
 *
 * A fixture is `tests/meta-gate/corpus/<name>/` with at least a case.json. The
 * check is on the PATHS rather than on `git show --stat` numbers so a commit that
 * only touches an existing fixture's setup.sh does not count as adding a class —
 * the point is new coverage, not activity in the directory.
 *
 * @param {string[]} files
 * @returns {boolean}
 */
function addsCorpusFixture(files) {
  return files.some((f) => /^tests\/meta-gate\/corpus\/[^/]+\/case\.json$/.test(f));
}

/**
 * Run a git command and return its stdout, or throw with the command named.
 *
 * Every git call in the audit goes through here so the three failure modes
 * (spawn error, non-zero exit, empty output) are handled once instead of at each
 * call site — `corpusAudit` originally swallowed the exit status of the body
 * lookup, which would have read a failed git as "this commit is not a fail-open
 * fix" and quietly under-reported.
 *
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {string}
 */
function gitOutput(args, timeoutMs) {
  let r;
  try {
    r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: timeoutMs });
  } catch (error) {
    throw new Error(`git ${args.join(' ')} could not be spawned: ${String(error).slice(0, 200)}`);
  }
  if (r.error || r.status !== 0) {
    const detail = String(r.error ?? r.stderr ?? '').trim().slice(0, ERROR_DETAIL_MAX_WIDTH);
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
  return String(r.stdout ?? '');
}

/**
 * The commits in the window, with the files each one touched.
 *
 * One call with a NUL record separator, so a subject or body line containing the
 * separator cannot split a record. The file list comes from `--name-only` and is
 * separated from the header by the first newline: a body with blank lines makes a
 * single interleaved read ambiguous.
 *
 * @param {number} count
 * @returns {Array<{sha:string, subject:string, files:string[]}>}
 */
function readCommitWindow(count) {
  return gitOutput(['log', `-${count}`, '--format=%x00%H%x1f%s', '--name-only'], 120_000)
    .split('\u0000')
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [head, ...rest] = chunk.split('\n');
      const [sha, subject] = head.split('\u001f');
      return { sha: (sha ?? '').slice(0, SHORT_SHA_LENGTH), subject: subject ?? '', files: rest.filter((l) => l.trim()) };
    });
}

/**
 * The commits among `records` that repaired a fail-open defect.
 *
 * Only commits whose subject already starts with `fix` are worth a second call
 * for the full body, which keeps the audit from paying for history it will not
 * use. A body that cannot be read counts as NOT this family: the audit's job is
 * to list the fixes that shipped without a fixture, and claiming one is a
 * fail-open fix on no evidence would make the number untrustworthy.
 *
 * @param {Array<{sha:string, subject:string}>} records
 * @returns {Array<object>}
 */
function failOpenCommits(records) {
  const SUBJECT_SIGNAL = /fail[- ]open|not checked|silently|invisible|no problem/i;
  return records
    .filter((c) => /^fix/i.test(c.subject))
    .filter((c) => {
      if (SUBJECT_SIGNAL.test(c.subject)) return true;
      try {
        return isFailOpenFix(gitOutput(['log', '-1', '--format=%B', c.sha], 20_000));
      } catch {
        return false;
      }
    });
}

/**
 * #897: report fail-open fixes that landed without a corpus fixture.
 *
 * Prints one line per unaccompanied fix and returns 1 when any was found, so the
 * nightly job can surface it. This never inspects the fixtures' CONTENT — that is
 * what running the corpus above already does.
 *
 * @param {number} limit number of commits to walk
 * @returns {number} exit code
 */
function corpusAudit(limit) {
  const count = Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_AUDIT_WINDOW;
  let relevant;
  try {
    relevant = failOpenCommits(readCommitWindow(count));
  } catch (error) {
    console.error(`meta-gate: ${String(error.message).slice(0, 300)}`);
    return 1;
  }

  const unverified = relevant.filter((c) => !addsCorpusFixture(c.files));

  for (const c of unverified) {
    console.log(`NO FIXTURE  ${c.sha}  ${c.subject}`);
  }
  console.log('');
  console.log(`${relevant.length - unverified.length}/${relevant.length} fail-open fix(es) in the last ${count} commit(s) added a corpus fixture.`);
  if (unverified.length > 0) {
    console.log('');
    console.log('Every fail-open fix is supposed to plant its defect as a fixture in the same commit');
    console.log('(#897). Without one, the meta-gate only proves the defects ALREADY known are still');
    console.log('caught -- the next class is still found by being bitten.');
    console.log('Either add tests/meta-gate/corpus/<name>/ in this commit, or say in the commit body');
    console.log('why the defect has no reproducible shape.');
  }
  return unverified.length > 0 ? 1 : 0;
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

/**
 * Print a human report from a verdict file produced by `--json`.
 *
 * CI needs both shapes from ONE execution: the artifact for the history and the
 * log line for the person reading it. Re-running the corpus to get the second one
 * costs a full pass and, worse, can disagree with the first.
 *
 * @returns {number} exit code, matching the verdict's own MISS count
 */
function reportMode() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8'));
  } catch (error) {
    console.error(`meta-gate: --report needs a --json verdict on stdin: ${String(error.message).slice(0, 200)}`);
    return 2;
  }
  const cases = Array.isArray(payload?.cases) ? payload.cases : [];
  if (cases.length === 0) {
    console.error(`meta-gate: the verdict holds no fixtures${payload?.error ? `: ${payload.error}` : ''}`);
    return 2;
  }
  printReport(cases);
  return cases.filter((c) => !c.caught).length > 0 ? 1 : 0;
}

function main() {
  const { json, only, selfTest: wantSelfTest, audit, report, verifyFixtures: wantVerify } = parseArgs(process.argv.slice(2));
  if (wantVerify) return verifyFixtures({ root: REPO_ROOT });
  if (wantSelfTest) return selfTest();
  if (audit !== null) return corpusAudit(audit);
  if (report) return reportMode();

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
