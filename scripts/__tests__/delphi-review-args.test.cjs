'use strict';
/**
 * @test REQ-796
 * @intent #796 AC-4/AC-5/AC-6: the review CLI's argument/config checks must be
 *         importable pure functions (no main(), no process.exit, no I/O), and
 *         must reject invalid thresholds / fractional rounds / duplicate
 *         resolved models.
 * @covers AC-796-04 AC-796-05 AC-796-06
 */
const {
  parseReviewArgs,
  validateConsensusStrict,
  checkDistinctResolvedModels,
} = require('../delphi-review-args.cjs');

describe('parseReviewArgs (AC-796-06)', () => {
  it('parses a valid full command', () => {
    const r = parseReviewArgs(['--subject', 'REQ-796', '--rounds', '3', '--mode', 'design', '--gate-mw']);
    expect(r.ok).toBe(true);
    expect(r.args.subject).toBe('REQ-796');
    expect(r.args.rounds).toBe(3);
    expect(r.args.mode).toBe('design');
    expect(r.args.gateMw).toBe(true);
  });

  it('defaults rounds=1 and mode=design', () => {
    const r = parseReviewArgs(['--subject', 'REQ-796']);
    expect(r.ok).toBe(true);
    expect(r.args.rounds).toBe(1);
    expect(r.args.mode).toBe('design');
  });

  it('rejects fractional --rounds 3.5 instead of truncating (AC-796-06)', () => {
    const r = parseReviewArgs(['--subject', 'REQ-796', '--rounds', '3.5']);
    expect(r.ok).toBe(false);
    expect(r.field).toBe('rounds');
  });

  it('rejects --rounds outside 1-5', () => {
    expect(parseReviewArgs(['--subject', 'x', '--rounds', '0']).ok).toBe(false);
    expect(parseReviewArgs(['--subject', 'x', '--rounds', '6']).ok).toBe(false);
  });

  it('requires --subject', () => {
    const r = parseReviewArgs([]);
    expect(r.ok).toBe(false);
    expect(r.field).toBe('subject');
  });

  it('rejects an unknown mode', () => {
    const r = parseReviewArgs(['--subject', 'x', '--mode', 'bogus']);
    expect(r.ok).toBe(false);
    expect(r.field).toBe('mode');
  });
});

describe('validateConsensusStrict (AC-796-04)', () => {
  it('accepts an absent threshold as the default 90', () => {
    expect(validateConsensusStrict({})).toEqual({ ok: true, value: 90 });
  });

  it('accepts a valid threshold in [90,100]', () => {
    expect(validateConsensusStrict({ threshold_percent: 95 })).toEqual({ ok: true, value: 95 });
  });

  it.each([0, -1, 101, 'high', '90', null, true, NaN])('rejects invalid threshold %j', (value) => {
    const r = validateConsensusStrict({ threshold_percent: value });
    expect(r.ok).toBe(false);
    expect(r.field).toBe('consensus.threshold_percent');
    expect(r.error).toMatch(/threshold_percent/);
  });
});

describe('checkDistinctResolvedModels (AC-796-05)', () => {
  it('accepts three distinct models', () => {
    const r = checkDistinctResolvedModels([
      { expert_role: 'architecture', resolved_model: 'gpt-6' },
      { expert_role: 'technical', resolved_model: 'deepseek-v4' },
      { expert_role: 'feasibility', resolved_model: 'qwen3' },
    ]);
    expect(r.ok).toBe(true);
  });

  it('rejects duplicate resolved models case-insensitively', () => {
    const r = checkDistinctResolvedModels([
      { expert_role: 'architecture', resolved_model: 'GPT-6' },
      { expert_role: 'technical', resolved_model: 'gpt-6' },
    ]);
    expect(r.ok).toBe(false);
    expect(r.models).toEqual(['GPT-6', 'gpt-6']);
  });

  it('ignores seats with no resolved_model (unverified, not a duplicate)', () => {
    const r = checkDistinctResolvedModels([
      { expert_role: 'architecture', resolved_model: '' },
      { expert_role: 'technical', resolved_model: 'gpt-6' },
    ]);
    expect(r.ok).toBe(true);
  });
});

describe('strict consensus wiring (AC-796-04)', () => {
  const { spawnSync } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const os = require('os');

  it('runner fails at startup on invalid threshold when DELPHI_STRICT_CONSENSUS=1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-strict-'));
    const cfg = {
      active_profile: 'default',
      consensus: { threshold_percent: 0 },
      profiles: {
        default: {
          channels: ['external'],
          experts: {
            architecture: { provider: 'p', model: 'm1' },
            technical: { provider: 'p', model: 'm2' },
            feasibility: { provider: 'p', model: 'm3' },
          },
          providers: { p: { base_url: 'https://api.example.com/v1', api_key: 'test-key' } },
        },
      },
    };
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const runner = path.join(__dirname, '..', 'delphi-external-review.cjs');
    const r = spawnSync(process.execPath, [runner, '--expert', 'architecture', '--round', '1', '--input', 'x', '--config', cfgPath], {
      encoding: 'utf8',
      env: { ...process.env, DELPHI_STRICT_CONSENSUS: '1' },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/threshold_percent/);
  });
});

describe('delphi-review-args extracted helpers (CCN paydown)', () => {
  it('preserves threshold and model validation exactly', () => {
    const { consensusThresholdRaw, invalidThresholdError, isValidModelEntry } = require('../delphi-review-args.cjs');
    expect(consensusThresholdRaw({ threshold_percent: 95 })).toBe(95);
    expect(consensusThresholdRaw({})).toBeUndefined();
    expect(consensusThresholdRaw(null)).toBeUndefined();
    expect(invalidThresholdError(90)).toBeNull();
    expect(invalidThresholdError(100)).toBeNull();
    expect(invalidThresholdError(95)).toBeNull();
    expect(invalidThresholdError(89)).toMatch(/in \[90, 100\]/);
    expect(invalidThresholdError('90')).toMatch(/must be a number/);
    expect(isValidModelEntry({ resolved_model: 'm' })).toBe(true);
    expect(isValidModelEntry({ resolved_model: '' })).toBe(false);
    expect(isValidModelEntry({ resolved_model: 42 })).toBe(false);
    expect(isValidModelEntry(null)).toBe(false);
  });
});
