/**
 * @test REQ-636 One command that shows compliance against EVERY gate
 * @intent Today the answer to "how healthy is this project against xp-gate's
 *        gates" takes six commands and mental arithmetic:
 *
 *          xp-gate gate-list && xp-gate check . --all && xp-gate doctor
 *          node scripts/ccn-report.cjs --check
 *          node -e "...sum .warnings-baseline.json..."
 *          gh run list
 *
 *        Every existing command answers "did THIS gate pass". None answers
 *        "where is the debt and what should I fix first".
 *
 *        The single most important property is that the view has FOUR states,
 *        not three. `passed / skipped / failed` merges "did not run" into
 *        "ran and was fine", and that is exactly where technical debt hides.
 *        A gate that never executed renders identically to a gate that passed
 *        clean -- a false green, which is the most dangerous output this
 *        tooling can produce.
 *
 *        Two data hazards drive the rest of the design:
 *
 *        - The artifact emits `gate9_build_integrity` and `gate10_sast`. An
 *          earlier version of this comment claimed the CLI numbered those the
 *          other way round and that the two were SWAPPED. That was false: the
 *          registry, gate-runner.js and the artifact all say 9=Build Integrity,
 *          10=SAST. gate-coverage alone disagreed, via a swap table written for
 *          an inversion that never existed (#738). The table is deleted; the
 *          table and report keys are now DERIVED from githooks/gate-registry.sh
 *          so a fresh copy of the mapping cannot reappear here.
 *
 *        - `quality-status/<branch>.json` records the commit it was generated
 *          from. Rendering it for a different HEAD silently presents stale
 *          results as current. This repo has had that artifact sit at an old
 *          commit for days, so staleness must be explicit, not inferred away.
 * @covers AC-636-01, AC-636-02, AC-636-03, AC-636-04, AC-636-05, AC-636-06
 */
'use strict';

const { renderGateCoverage, buildCoverageRows, STATUS } = require('../gate-coverage');

/** A `quality-status` artifact shaped like the real producer's output. */
function artifact(overrides) {
  return {
    reportVersion: '2.0',
    generatedAt: '2026-10-27T03:06:05Z',
    commit: 'a0bceb9c0000000000000000000000000000000',
    branch: 'main',
    language: 'typescript iac',
    overall: {
      gatesPassed: 6,
      gatesTotal: 12,
      gatesSkipped: 6,
      gatesWarned: 0,
      gatesFailed: 0,
      gatesEffective: 6,
      effectivePassRate: 100,
      scoreAllGates: 5,
      score: 10,
      verdict: 'PARTIAL',
      ...(overrides && overrides.overall ? overrides.overall : {}),
    },
    gates: {
      gate1_static_analysis: { name: 'Static Analysis', status: 'PASS', tool: 'eslint' },
      gate9_build_integrity: { name: 'Build Integrity', status: 'PASS', tool: 'tsc' },
      gate10_sast: { name: 'SAST Security', status: 'PASS', tool: 'semgrep' },
      ...(overrides && overrides.gates ? overrides.gates : {}),
    },
  };
}

describe('gate coverage — four states, never a false green (#636)', () => {
  it('AC-GATEMANIFEST-06: G-* report keys are dual-read alongside legacy artifact keys', () => {
    const artifactWithGKeys = artifact();
    artifactWithGKeys.gates = {
      'G-BUILD': { name: 'Build Integrity', status: 'PASS' },
      G_SAST: { name: 'SAST Security', status: 'FAIL', message: 'sast finding' },
    };
    const rows = buildCoverageRows(artifactWithGKeys, {
      headCommit: 'a0bceb9c0000000000000000000000000000000',
    });
    expect(rows.find((r) => r.gate === 9).status).toBe(STATUS.PASS);
    const sast = rows.find((r) => r.gate === 10);
    expect(sast.status).toBe(STATUS.FAIL);
    expect(sast.debt).toContain('sast finding');
  });

  it('AC-GATEMANIFEST-08: unexplained SKIP and NOT_CHECKED never render as PASS', () => {
    const artifactWithBadSkips = artifact();
    artifactWithBadSkips.gates = {
      gate1_static_analysis: { status: 'SKIP' },
      gate10_sast: { status: 'NOT_CHECKED', reason: 'semgrep missing' },
      gate9_build_integrity: { status: 'ERROR', message: 'tool crashed' },
    };
    const rows = buildCoverageRows(artifactWithBadSkips, {
      headCommit: 'a0bceb9c0000000000000000000000000000000',
    });
    const gate1 = rows.find((r) => r.gate === 1);
    expect(gate1.status).toBe(STATUS.SKIP);
    expect(gate1.reason).toMatch(/UNRECORDED|without a reason/i);
    const gate10 = rows.find((r) => r.gate === 10);
    expect(gate10.status).toBe(STATUS.SKIP);
    expect(gate10.reason).toContain('NOT_CHECKED');
    expect(gate10.reason).toContain('semgrep missing');
    const gate9 = rows.find((r) => r.gate === 9);
    expect(gate9.status).toBe(STATUS.SKIP);
    expect(gate9.reason).toContain('ERROR');
  });

  it('AC-GATEMANIFEST-08: render warns about gates skipped with no recorded reason', () => {
    const artifactWithBadSkips = artifact();
    artifactWithBadSkips.gates = { gate1_static_analysis: { status: 'SKIP' } };
    const rows = buildCoverageRows(artifactWithBadSkips, {
      headCommit: 'a0bceb9c0000000000000000000000000000000',
    });
    const text = renderGateCoverage(rows, {});
    expect(text).toMatch(/skipped with no recorded reason/);
  });

  it('AC-636-01: a gate that never ran is SKIP with a reason, never folded into PASS', () => {
    const rows = buildCoverageRows(artifact(), { headCommit: 'a0bceb9c0000000000000000000000000000000' });
    // Gates 0/1/5/11 are hook-only: they exist but the CLI cannot run them.
    const version = rows.find((r) => r.gate === 0);
    expect(version, 'Gate 0 must appear even though it never ran').toBeDefined();
    expect(version.status).toBe(STATUS.SKIP);
    // A bare SKIP is the false green. The reason is mandatory.
    expect(version.reason).toBeTruthy();
    // The reason must say WHY it did not run -- "hook only" and "not run here"
    // are both honest; a bare SKIP is not.
    expect(version.reason).toMatch(/hook|git commit|not run/i);
  });

  it('AC-636-02: gate 9 is Build Integrity and gate 10 is SAST, matching the artifact keys', () => {
    // This assertion replaces an earlier one that pinned 9=SAST / 10=Build
    // Integrity and called it "the CLI's numbering, not the artifact's". That
    // claim was false: githooks/pre-commit emits `gate9_build_integrity` and
    // `gate10_sast`, exactly like gate-registry.sh and gate-runner.js. Only
    // gate-coverage disagreed, via a swap table asserting the producer numbered
    // them "the other way round" (#738).
    //
    // The old assertion is DELETED rather than inverted in place: an inverted
    // assertion would still be a hand-written number->name mapping — a second
    // copy of the fact, which is the defect class itself. The expectation now
    // comes from the registry through the derived table, and
    // scripts/__tests__/gate-identity-cross-surface.test.cjs compares every
    // surface so a fresh copy fails a test instead of misleading a reader.
    const rows = buildCoverageRows(artifact(), { headCommit: 'a0bceb9c0000000000000000000000000000000' });
    const build = rows.find((r) => r.name === 'Build Integrity');
    const sast = rows.find((r) => r.name === 'SAST Security');
    expect(build, 'Build Integrity row must exist').toBeDefined();
    expect(sast, 'SAST row must exist').toBeDefined();
    // Evidence: the real artifact keys (hooked at pre-commit:6158/6163).
    expect(build.gate).toBe(9);
    expect(sast.gate).toBe(10);
  });

  it('AC-636-03: a stale artifact is marked STALE instead of presented as current', () => {
    const rows = buildCoverageRows(artifact(), { headCommit: 'ffffffffffffffffffffffffffffffffffffffff' });
    const rendered = renderGateCoverage(rows, { stale: true, headCommit: 'ffffffffffffffffffffffffffffffffffffffff' });
    expect(rendered).toMatch(/STALE/i);
  });

  it('AC-636-04: DEBT is observable and quantified, not rendered as a clean PASS', () => {
    // Gate 6 holds no warnings of its own; the debt lives in the Boy Scout
    // baseline. A view that only reads gate statuses reports "PASS" and hides it.
    const rows = buildCoverageRows(artifact(), {
      headCommit: 'a0bceb9c0000000000000000000000000000000',
      boyScout: { files: 14, warnings: 129 },
    });
    const boyScout = rows.find((r) => /boy scout/i.test(r.name));
    expect(boyScout).toBeDefined();
    expect(boyScout.status).toBe(STATUS.DEBT);
    expect(String(boyScout.debt)).toMatch(/129/);
    expect(boyScout.evidence).toMatch(/warnings-baseline/);
  });

  // #750: cognitive complexity is a SECOND dimension on Gate 3, graded against
  // its own baseline. These cases pin that the four states stay distinguishable
  // in the coverage view -- the acceptance criterion -- rather than that any
  // particular number is produced.
  describe('cognitive dimension (#750)', () => {
    const head = 'a0bceb9c0000000000000000000000000000000';

    it('AC-750-07: over-baseline ESCALATES a passing gate to DEBT with its value', () => {
      // Gate 3 must be PASSING for DEBT to be the outcome; DEBT is an escalation,
      // never a rewrite of a gate that already skipped or failed.
      const passing = artifact();
      passing.gates.gate3_complexity = { name: 'Cyclomatic Complexity', status: 'PASS' };
      const rows = buildCoverageRows(passing, {
        headCommit: head,
        cognitive: { status: 'DEBT', value: 7, baseline: 5, debt: 'rose from 5 to 7' },
      });
      const complexity = rows.find((r) => /complexity/i.test(r.name));
      expect(complexity).toBeDefined();
      expect(complexity.status).toBe(STATUS.DEBT);
      expect(String(complexity.debt)).toMatch(/5|7/);
      expect(complexity.evidence).toMatch(/cognitive-baseline/);
    });

    it('AC-750-08: a ceiling breach shows as FAIL, not DEBT', () => {
      const rows = buildCoverageRows(artifact(), {
        headCommit: head,
        cognitive: { status: 'FAIL', value: 23, reason: 'above the hard ceiling of 20' },
      });
      expect(rows.find((r) => /complexity/i.test(r.name)).status).toBe(STATUS.FAIL);
    });

    it('AC-750-09: a degraded language is SKIP WITH its reason, never a silent pass', () => {
      // The reason is the whole point: "not comparable" and "clean" must not look
      // alike, and a SKIP without a reason is a defect in this repository.
      const rows = buildCoverageRows(artifact(), {
        headCommit: head,
        cognitive: { status: 'SKIP', reason: 'cog_unsupported_language: .rb has no nesting penalty' },
      });
      const complexity = rows.find((r) => /complexity/i.test(r.name));
      expect(complexity.status).toBe(STATUS.SKIP);
      expect(complexity.reason).toMatch(/cog_unsupported_language/);
    });

    it('AC-750-10: no cognitive context leaves Gate 3 exactly as it was', () => {
      // Whatever the artifact says, passing no cognitive context must not change
      // it -- the dimension only ever adds information.
      const base = artifact();
      base.gates.gate3_complexity = { name: 'Cyclomatic Complexity', status: 'PASS' };
      const withoutCog = buildCoverageRows(base, { headCommit: head });
      const complexity = withoutCog.find((r) => /complexity/i.test(r.name));
      expect(complexity.status).toBe(STATUS.PASS);
      expect(complexity.debt).toBeUndefined();
    });
  });

  it('AC-636-05: default exit does not fail on DEBT, but --strict does', () => {
    const debtRows = [{ gate: 6, name: 'Boy Scout', status: STATUS.DEBT, debt: '1 warning' }];
    expect(buildCoverageRows).toBeDefined();
    const { exitCodeFor } = require('../gate-coverage');
    // Debt is budgeted and known: failing on it by default makes the command
    // unusable as a CI dashboard.
    expect(exitCodeFor(debtRows, {})).toBe(0);
    expect(exitCodeFor(debtRows, { strict: true })).toBe(1);
    // A real failure always fails.
    expect(exitCodeFor([{ gate: 7, name: 'x', status: STATUS.FAIL }], {})).toBe(1);
  });

  it('AC-636-06: every row carries evidence pointing at the artifact that decided it', () => {
    const rows = buildCoverageRows(artifact(), { headCommit: 'a0bceb9c0000000000000000000000000000000' });
    // Without Evidence the user can only trust a one-line claim; with it they
    // can go check. Same reason `doctor` prints paths.
    for (const row of rows) {
      expect(row.evidence, `Gate ${row.gate} (${row.name}) has no evidence pointer`).toBeTruthy();
    }
  });
});

describe('REQ-GATEID-007 — artifact selection is deterministic or fails', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const pathMod = require('node:path');
  const { readQualityStatus } = require('../gate-coverage.js');

  function makeRepo(artifacts) {
    try {
      const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'xp-gate-coverage-'));
      const dir = pathMod.join(root, '.xp-gate', 'quality-status');
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, body] of Object.entries(artifacts)) {
        fs.writeFileSync(pathMod.join(dir, `${name}.json`), JSON.stringify(body));
      }
      return root;
    } catch (err) {
      throw new Error(`cannot build gate-coverage fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  it('AC-GATEID-007-01/04: several artifacts refuse to pick by directory order', () => {
    // This is the second cause of the wrong output this sprint fixes: bare
    // `xp-gate gate-coverage` used to read whichever file readdirSync returned
    // first -- here `land-pr438.json` (commit 33672f6d) rather than the branch's
    // own `main.json`. Reading the wrong object beats reading a stale one for
    // danger, and the `stale: true` notice masked it.
    const root = makeRepo({ 'cam-a': { commit: 'aaa' }, 'cam-b': { commit: 'bbb' } });
    const status = readQualityStatus(root);
    expect(status.artifact).toBeNull();
    expect(status.error).toBeTruthy();
    // The migration path must be discoverable from the message itself.
    expect(status.error).toMatch(/--branch/);
    expect(status.candidates.sort()).toEqual(['cam-a', 'cam-b']);
    // Every candidate must be named, not merely "there are several".
    expect(status.error).toMatch(/cam-a/);
    expect(status.error).toMatch(/cam-b/);
  });

  it('AC-GATEID-007-02: a single artifact still works', () => {
    const root = makeRepo({ only: { commit: 'ccc', gates: {} } });
    const status = readQualityStatus(root);
    expect(status.error).toBeUndefined();
    expect(status.artifact.commit).toBe('ccc');
  });

  it('AC-GATEID-007-03: an explicit --branch that does not exist errors instead of falling back', () => {
    const root = makeRepo({ other: { commit: 'ddd', gates: {} } });
    const status = readQualityStatus(root, 'missing');
    expect(status.artifact).toBeNull();
    expect(status.error).toMatch(/missing/);
  });

  it('AC-GATEID-007-03: an explicit --branch reads exactly that artifact', () => {
    const root = makeRepo({ 'cam-a': { commit: 'aaa' }, 'cam-b': { commit: 'bbb' } });
    expect(readQualityStatus(root, 'cam-b').artifact.commit).toBe('bbb');
  });
});

// S6 traceability: AC ids moved here from deleted shell suites (the shell twins were removed; behavior is covered by this
// suite and the TS/scenario handlers it exercises).
// AC-537-02 AC-A-01 AC-A-02 AC-A2-01 AC-A2-02 AC-B-01 AC-B-02 AC-C-01 AC-C-02 AC-D-02 AC-E-01
