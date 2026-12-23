'use strict';
/**
 * @test REQ-796
 * @intent #796 AC-1/2/3/5: the three-seat orchestrator must aggregate verdicts
 *         against the consensus threshold, treat error votes as blocking,
 *         fail integrity on duplicate resolved_model, and write both artifacts.
 * @covers AC-796-01 AC-796-02 AC-796-03 AC-796-05 AC-DSH-016-07 AC-904-05
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  aggregateVerdicts,
  buildReviewReport,
  runDelphiReview,
} = require('../delphi-review-cli.cjs');

const seat = (role, verdict, model) => ({ expert_role: role, verdict, resolved_model: model, summary: `${role} summary` });

describe('aggregateVerdicts (pure)', () => {
  it('reaches consensus when all seats approve', () => {
    const a = aggregateVerdicts([seat('architecture', 'APPROVED', 'm1'), seat('technical', 'APPROVED', 'm2'), seat('security', 'APPROVED', 'm3')], 90);
    expect(a.consensus).toBe(true);
    expect(a.percent).toBe(100);
  });

  it('does not reach consensus when one seat requests changes', () => {
    const a = aggregateVerdicts([seat('architecture', 'APPROVED', 'm1'), seat('technical', 'REQUEST_CHANGES', 'm2'), seat('security', 'APPROVED', 'm3')], 90);
    expect(a.consensus).toBe(false);
    expect(a.percent).toBeCloseTo(66.67, 1);
  });

  it('error votes block consensus (AC-796-02)', () => {
    const a = aggregateVerdicts([seat('architecture', 'APPROVED', 'm1'), { expert_role: 'technical', error: true, verdict: null }, seat('security', 'APPROVED', 'm3')], 90);
    expect(a.consensus).toBe(false);
    expect(a.errors).toBe(1);
  });

  it('design: major-only REQUEST_CHANGES counts as approval; critical still blocks', () => {
    const major = (role) => ({
      expert_role: role,
      verdict: 'REQUEST_CHANGES',
      critical_issues: [],
      major_concerns: ['major improvement'],
      minor_concerns: [],
      resolved_model: `${role}-m`,
      summary: 'improve',
    });
    const critical = (role) => ({
      expert_role: role,
      verdict: 'REQUEST_CHANGES',
      critical_issues: ['critical defect'],
      major_concerns: [],
      minor_concerns: [],
      resolved_model: `${role}-m`,
      summary: 'blocked',
    });
    const approved = aggregateVerdicts([major('architecture'), major('technical'), major('security')], 90, 'design');
    expect(approved.consensus).toBe(true);
    expect(approved.approved).toBe(3);
    const blocked = aggregateVerdicts([critical('architecture'), major('technical'), major('security')], 90, 'design');
    expect(blocked.consensus).toBe(false);
    expect(blocked.approved).toBe(2);
  });

  it('code-walkthrough: major blocks consensus, minor does not', () => {
    const row = (role, severity) => ({
      expert_role: role,
      verdict: 'REQUEST_CHANGES',
      critical_issues: [],
      major_concerns: severity === 'major' ? ['major defect'] : [],
      minor_concerns: severity === 'minor' ? ['minor note'] : [],
      resolved_model: `${role}-m`,
      summary: 'review',
    });
    const majorBlocked = aggregateVerdicts(
      [row('architecture', 'major'), row('technical', 'minor'), row('security', 'minor')],
      90,
      'code-walkthrough',
    );
    expect(majorBlocked.consensus).toBe(false);
    expect(majorBlocked.approved).toBe(2);
    const minorOnly = aggregateVerdicts(
      [row('architecture', 'minor'), row('technical', 'minor'), row('security', 'minor')],
      90,
      'code-walkthrough',
    );
    expect(minorOnly.consensus).toBe(true);
    expect(minorOnly.approved).toBe(3);
  });
});

describe('buildReviewReport (pure)', () => {
  it('includes subject, consensus status and seat rows', () => {
    const a = aggregateVerdicts([seat('architecture', 'APPROVED', 'm1')], 90);
    const report = buildReviewReport('REQ-796', a, [seat('architecture', 'APPROVED', 'm1')]);
    expect(report).toMatch(/Subject: REQ-796/);
    expect(report).toMatch(/Consensus: REACHED/);
    expect(report).toMatch(/architecture/);
  });
});

describe('runDelphiReview orchestration', () => {
  const config = { consensus: { threshold_percent: 90 } };

  it('runs 3 seats for 1 round and writes both artifacts (AC-796-01)', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlp-review-'));
    const r = runDelphiReview(['--subject', 'REQ-796', '--rounds', '1'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: (role) => seat(role, 'APPROVED', `${role}-model`),
      outDir,
    });
    expect(r.exitCode).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'delphi-reviewed.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'report.md'))).toBe(true);
  });

  it('returns exit 2 when consensus is not reached (AC-796-01)', () => {
    const r = runDelphiReview(['--subject', 'REQ-796'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: (role) => seat(role, role === 'technical' ? 'REQUEST_CHANGES' : 'APPROVED', `${role}-model`),
      noWrite: true,
    });
    expect(r.exitCode).toBe(2);
  });

  it('fails integrity on duplicate resolved_model and writes no evidence (AC-796-05)', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlp-review-'));
    const r = runDelphiReview(['--subject', 'REQ-796'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: () => seat('architecture', 'APPROVED', 'SAME-MODEL'),
      outDir,
    });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/duplicate resolved_model/);
    expect(fs.existsSync(path.join(outDir, 'delphi-reviewed.json'))).toBe(false);
  });

  it('error vote (watchdog) blocks and returns exit 2 (AC-796-02)', () => {
    const r = runDelphiReview(['--subject', 'REQ-796'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: (role) => role === 'technical'
        ? { expert_role: role, error: true, verdict: null, message: 'watchdog timeout' }
        : seat(role, 'APPROVED', `${role}-model`),
      noWrite: true,
    });
    expect(r.exitCode).toBe(2);
    expect(r.aggregate.errors).toBe(1);
  });
});

describe('FC fixes', () => {
  const config = { consensus: { threshold_percent: 90 } };

  it('FC-02: multi-round review with same models each round completes (distinctness per round)', () => {
    const r = runDelphiReview(['--subject', 'REQ-796', '--rounds', '2'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: (role) => seat(role, 'APPROVED', `${role}-model`),
      noWrite: true,
    });
    expect(r.exitCode).toBe(0);
    expect(r.aggregate.total).toBe(6);
  });

  it('FC-03: duplicate within a single round still fails integrity', () => {
    const r = runDelphiReview(['--subject', 'REQ-796'], {
      readConfig: () => config,
      fileExists: () => true,
      runSeat: () => seat('architecture', 'APPROVED', 'SAME'),
      noWrite: true,
    });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/duplicate resolved_model/);
  });
});

it('FC-03: nonzero seat exit with valid JSON stdout is an error vote (not APPROVED)', () => {
  const { defaultRunSeat } = require('../delphi-review-cli.cjs');
  const fakeSpawn = () => ({ status: 1, error: null, stdout: JSON.stringify({ verdict: 'APPROVED', expert_role: 'architecture' }) });
  const r = defaultRunSeat('architecture', 1, { subject: 'x', mode: 'design' }, 1000, fakeSpawn);
  expect(r.error).toBe(true);
  expect(r.verdict).toBe(null);
  expect(r.message).toMatch(/seat exited 1/);
});

describe('AC-796-03: --gate-mw + design mode', () => {
  const config = { consensus: { threshold_percent: 90 } };
  const seatFn = (role) => seat(role, 'APPROVED', `${role}-model`);

  it('does NOT write .code-walkthrough-result.json', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlp-gatemw-'));
    runDelphiReview(['--subject', 'REQ-796', '--mode', 'design', '--gate-mw'], {
      readConfig: () => config, runSeat: seatFn, outDir,
    });
    expect(fs.existsSync(path.join(outDir, '.code-walkthrough-result.json'))).toBe(false);
  });

  it('exit code matches a normal review of the same verdicts', () => {
    const opts = { readConfig: () => config, runSeat: seatFn, noWrite: true };
    const normal = runDelphiReview(['--subject', 'REQ-796', '--mode', 'design'], opts);
    const gateMw = runDelphiReview(['--subject', 'REQ-796', '--mode', 'design', '--gate-mw'], opts);
    expect(gateMw.exitCode).toBe(normal.exitCode);
  });
});

describe('subject file handling', () => {
  it('defaultRunSeat passes --input-file (not --input) so the runner reads file content', () => {
    const { defaultRunSeat } = require('../delphi-review-cli.cjs');
    let capturedFlags;
    const fakeSpawn = (_bin, flags) => { capturedFlags = flags; return { status: 0, error: null, stdout: JSON.stringify({ verdict: 'APPROVED' }) }; };
    const fsMod = require('fs');
    const dir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dlp-subj-'));
    const subjectFile = path.join(dir, 'subject.txt');
    fsMod.writeFileSync(subjectFile, 'review this content');
    defaultRunSeat('architecture', 1, { subject: subjectFile, mode: 'design' }, 1000, fakeSpawn);
    const idx = capturedFlags.indexOf('--input-file');
    expect(idx).toBeGreaterThan(-1);
    expect(capturedFlags[idx + 1]).toBe(subjectFile);
    expect(capturedFlags).not.toContain('--input');
  });
});

describe('multi-round prior-verdict propagation', () => {
  it('defaultRunSeat passes --other-experts-file for round > 1', () => {
    const { defaultRunSeat } = require('../delphi-review-cli.cjs');
    let capturedFlags;
    const fakeSpawn = (_bin, flags) => { capturedFlags = flags; return { status: 0, error: null, stdout: JSON.stringify({ verdict: 'APPROVED' }) }; };
    const fsMod = require('fs');
    const dir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dlp-other-'));
    const prevFile = path.join(dir, 'prev.json');
    fsMod.writeFileSync(prevFile, '[{"verdict":"REQUEST_CHANGES"}]');
    defaultRunSeat('architecture', 2, { subject: 'x', mode: 'design', otherExpertsFile: prevFile }, 1000, fakeSpawn);
    const idx = capturedFlags.indexOf('--other-experts-file');
    expect(idx).toBeGreaterThan(-1);
    expect(capturedFlags[idx + 1]).toBe(prevFile);
  });

  it('runDelphiReview writes prior-round verdicts and threads them into round 2 seats', () => {
    const { runDelphiReview } = require('../delphi-review-cli.cjs');
    const config = { consensus: { threshold_percent: 90 } };
    const seen = [];
    const runSeat = (role, round, args) => {
      seen.push({ role, round, otherExpertsFile: args.otherExpertsFile });
      return seat(role, 'APPROVED', `${role}-model`);
    };
    runDelphiReview(['--subject', 'REQ-796', '--rounds', '2'], { readConfig: () => config, runSeat, noWrite: true });
    // round 1 seats must have no prior file; round 2 seats must have one
    expect(seen.filter(s => s.round === 1).every(s => !s.otherExpertsFile)).toBe(true);
    expect(seen.filter(s => s.round === 2).every(s => Boolean(s.otherExpertsFile))).toBe(true);
  });
});

describe('FC-02: private temp dir + cleanup', () => {
  const { createPriorDir, writePriorRound, cleanupPriorDir, runDelphiReview } = require('../delphi-review-cli.cjs');

  it('prior dir is private (0700) and round files are 0600', () => {
    const dir = createPriorDir();
    try {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      const f = writePriorRound(dir, [{ verdict: 'APPROVED' }], 1);
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    } finally { cleanupPriorDir(dir); }
  });

  it('cleanupPriorDir removes the directory (called on success and failure)', () => {
    const dir = createPriorDir();
    writePriorRound(dir, [{ verdict: 'APPROVED' }], 1);
    expect(fs.existsSync(dir)).toBe(true);
    cleanupPriorDir(dir);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('subject file fail-fast', () => {
  it('nonexistent subject file fails at startup (exit 1) without spawning seats', () => {
    const { runDelphiReview } = require('../delphi-review-cli.cjs');
    let spawned = 0;
    const r = runDelphiReview(['--subject', '/tmp/no-such-subject-xyz.txt'], {
      readConfig: () => ({ consensus: { threshold_percent: 90 } }),
      runSeat: () => { spawned += 1; return seat('architecture', 'APPROVED', 'm'); },
      noWrite: true,
    });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/subject.*not found|no such file|Cannot read/i);
    expect(spawned).toBe(0);
  });
});

describe('default config threading', () => {
  it('defaultRunSeat always passes --config (runner requires it), resolving global path when unset', () => {
    const { defaultRunSeat } = require('../delphi-review-cli.cjs');
    let capturedFlags;
    const fakeSpawn = (_bin, flags) => { capturedFlags = flags; return { status: 0, error: null, stdout: JSON.stringify({ verdict: 'APPROVED' }) }; };
    defaultRunSeat('architecture', 1, { subject: 'x', mode: 'design' }, 1000, fakeSpawn);
    const idx = capturedFlags.indexOf('--config');
    expect(idx).toBeGreaterThan(-1);
    expect(capturedFlags[idx + 1]).toBeTruthy();
  });
});

describe('AC-796-04: no silent clamp of invalid threshold', () => {
  const { runDelphiReview } = require('../delphi-review-cli.cjs');
  it('fails at startup when readConfig reports the threshold was clamped', () => {
    const r = runDelphiReview(['--subject', 'REQ-796'], {
      readConfig: () => ({ consensus: { threshold_percent: 90 }, warnings: ['threshold_percent_clamped'] }),
      fileExists: () => true,
      runSeat: () => seat('architecture', 'APPROVED', 'm'),
      noWrite: true,
    });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/threshold_percent/);
  });
});

describe('delphi-review-cli extracted vote helpers (CCN paydown)', () => {
  it('classifies approved/error votes and seat failures exactly', () => {
    const { isApprovedVote, isErrorVote, seatFailure } = require('../delphi-review-cli.cjs');
    expect(isApprovedVote({ verdict: 'APPROVED' })).toBe(true);
    expect(isApprovedVote({ verdict: 'APPROVED', error: true })).toBe(false);
    expect(isApprovedVote(null)).toBe(false);
    expect(isErrorVote(null)).toBe(true);
    expect(isErrorVote({ verdict: 'APPROVED' })).toBe(false);
    expect(isErrorVote({ error: true })).toBe(true);
    expect(seatFailure({ error: new Error('launch failed') })).toEqual({ message: 'launch failed' });
    expect(seatFailure({ error: new Error('') })).toEqual({ message: '' });
    expect(seatFailure({ error: {} })).toEqual({ message: undefined });
    expect(seatFailure({ status: null })).toEqual({ message: 'watchdog timeout' });
    expect(seatFailure({ status: 3 })).toEqual({ message: 'seat exited 3' });
    expect(seatFailure({ status: 0 })).toBeNull();
  });
});
