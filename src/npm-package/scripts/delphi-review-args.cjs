'use strict';
/**
 * Pure validation helpers for the Delphi review CLI (#796).
 *
 * AC-4/AC-5/AC-6 of #796 require that the three-seat orchestration's checks are
 * importable WITHOUT triggering `main()` — a CLI that can only be exercised by
 * spawning a process cannot be unit-tested for its argument/config decisions.
 * These functions are that seam: no I/O, no process.exit, no network. They
 * return result objects; the caller decides how to report/exit.
 *
 * Kept in its own module so importing it does not pull in `delphi-external-
 * review.cjs` (which runs `checkNodeVersion()` at require time in some paths)
 * or the config reader (which reads the filesystem).
 */

const REVIEW_ROLES = ['architecture', 'technical', 'feasibility'];
const VALID_MODES = ['design', 'code-walkthrough', 'requirements'];

/**
 * Parse and validate `xp-gate delphi review` arguments.
 *
 * @param {string[]} argv flags after `delphi review`
 * @returns {{ok:true, args:object}|{ok:false, error:string, field:string}}
 */
const DEFAULT_THRESHOLD = 90;

function requireFlagValue(argv, i, flag) {
  const value = argv[i + 1];
  return value && !value.startsWith('--') ? value : null;
}

function applyReviewFlag(argv, i, args, flag) {
  const out = args;
  switch (flag) {
    case '--subject': {
      const value = requireFlagValue(argv, i, flag);
      return value ? { ok: true, value, consumed: 1 } : failArg('subject', '--subject needs a file path');
    }
    case '--rounds': {
      const value = requireFlagValue(argv, i, flag);
      if (!value || !/^\d+$/.test(value)) return failArg('rounds', `--rounds needs an integer 1-5, got ${JSON.stringify(value)}`);
      const n = Number(value);
      if (n < 1 || n > 5) return failArg('rounds', `--rounds must be between 1 and 5, got ${n}`);
      out.rounds = n;
      return { ok: true, consumed: 1 };
    }
    case '--mode': {
      const value = requireFlagValue(argv, i, flag);
      if (!VALID_MODES.includes(value)) return failArg('mode', `--mode must be one of ${VALID_MODES.join(', ')}, got ${JSON.stringify(value)}`);
      out.mode = value;
      return { ok: true, consumed: 1 };
    }
    case '--config': {
      const value = requireFlagValue(argv, i, flag);
      if (!value) return failArg('config', '--config needs a path');
      out.config = value;
      return { ok: true, consumed: 1 };
    }
    case '--profile': {
      const value = requireFlagValue(argv, i, flag);
      if (!value) return failArg('profile', '--profile needs a name');
      out.profile = value;
      return { ok: true, consumed: 1 };
    }
    case '--gate-mw':
      out.gateMw = true;
      return { ok: true, consumed: 0 };
    default:
      return failArg('flag', `unknown argument: ${flag}`);
  }
}

function failArg(field, error) {
  return { ok: false, field, error };
}

function parseReviewArgs(argv) {
  const out = { subject: null, rounds: 1, mode: 'design', gateMw: false, config: undefined, profile: undefined };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const result = applyReviewFlag(list, i, out, list[i]);
    if (!result.ok) return result;
    if (result.value) out.subject = result.value;
    i += result.consumed;
  }
  if (!out.subject) return failArg('subject', '--subject is required');
  return { ok: true, args: out };
}

/**
 * Strictly validate consensus.threshold_percent (#796 AC-4).
 *
 * Unlike the runner's clamp (which silently floors at 90), a misconfigured
 * threshold is a config ERROR here: 0, negative, >100, or a non-number must
 * fail at startup and name the field and its legal range. Absent values use
 * the default 90 and are valid.
 *
 * @param {object} consensus
 * @returns {{ok:true, value:number}|{ok:false, error:string, field:string}}
 */
function validateConsensusStrict(consensus) {
  const raw = consensus && Object.prototype.hasOwnProperty.call(consensus, 'threshold_percent')
    ? consensus.threshold_percent
    : undefined;
  if (raw === undefined) return { ok: true, value: DEFAULT_THRESHOLD };
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, field: 'consensus.threshold_percent', error: 'consensus.threshold_percent must be a number in [90, 100]' };
  }
  if (raw < 90 || raw > 100) {
    return { ok: false, field: 'consensus.threshold_percent', error: `consensus.threshold_percent must be in [90, 100], got ${raw}` };
  }
  return { ok: true, value: raw };
}

/**
 * Check runtime resolved_model values for duplicates (#796 AC-5).
 * Case-insensitive: providers may report the same model with different casing.
 *
 * @param {Array<{expert_role:string, resolved_model:string}>} results
 * @returns {{ok:true}|{ok:false, error:string, models:string[]}}
 */
function checkDistinctResolvedModels(results) {
  const byLower = new Map();
  const list = Array.isArray(results) ? results : [];
  for (const r of list) {
    if (!r || typeof r.resolved_model !== 'string' || r.resolved_model.length === 0) continue;
    const key = r.resolved_model.toLowerCase();
    if (byLower.has(key)) {
      return { ok: false, error: `duplicate resolved_model: ${r.resolved_model}`, models: [byLower.get(key), r.resolved_model] };
    }
    byLower.set(key, r.resolved_model);
  }
  return { ok: true };
}


/** #796 AC-4: opt-in strict consensus (DELPHI_STRICT_CONSENSUS=1). Fails loudly. */
function assertStrictConsensusEnv(config) {
  if (process.env.DELPHI_STRICT_CONSENSUS !== '1') return;
  const strict = validateConsensusStrict((config && config.consensus) || {});
  if (!strict.ok) { console.error(`[delphi-review] ERROR: ${strict.error}`); process.exit(1); }
}

module.exports = {
  REVIEW_ROLES,
  VALID_MODES,
  parseReviewArgs,
  validateConsensusStrict,
  checkDistinctResolvedModels,
  assertStrictConsensusEnv,
};
