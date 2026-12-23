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
const MIN_THRESHOLD_PERCENT = 90;
const MAX_THRESHOLD_PERCENT = 100;
const DEFAULT_THRESHOLD = MIN_THRESHOLD_PERCENT;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 5;

function requireFlagValue(argv, i, flag) {
  const value = argv[i + 1];
  return value && !value.startsWith('--') ? value : null;
}

function handleSubject(argv, i, args) {
  const value = requireFlagValue(argv, i, '--subject');
  return value ? { ok: true, value, consumed: 1 } : failArg('subject', '--subject needs a file path');
}

function handleRounds(argv, i, args) {
  const value = requireFlagValue(argv, i, '--rounds');
  if (!value || !/^\d+$/.test(value)) return failArg('rounds', `--rounds needs an integer ${MIN_ROUNDS}-${MAX_ROUNDS}, got ${JSON.stringify(value)}`);
  const n = Number(value);
  if (n < MIN_ROUNDS || n > MAX_ROUNDS) return failArg('rounds', `--rounds must be between ${MIN_ROUNDS} and ${MAX_ROUNDS}, got ${n}`);
  args.rounds = n;
  return { ok: true, consumed: 1 };
}

function handleMode(argv, i, args) {
  const value = requireFlagValue(argv, i, '--mode');
  if (!VALID_MODES.includes(value)) return failArg('mode', `--mode must be one of ${VALID_MODES.join(', ')}, got ${JSON.stringify(value)}`);
  args.mode = value;
  return { ok: true, consumed: 1 };
}

function handleConfig(argv, i, args) {
  const value = requireFlagValue(argv, i, '--config');
  if (!value) return failArg('config', '--config needs a path');
  args.config = value;
  return { ok: true, consumed: 1 };
}

function handleProfile(argv, i, args) {
  const value = requireFlagValue(argv, i, '--profile');
  if (!value) return failArg('profile', '--profile needs a name');
  args.profile = value;
  return { ok: true, consumed: 1 };
}

const REVIEW_FLAG_HANDLERS = new Map([
  ['--subject', handleSubject],
  ['--rounds', handleRounds],
  ['--mode', handleMode],
  ['--config', handleConfig],
  ['--profile', handleProfile],
  ['--gate-mw', (argv, i, args) => { args.gateMw = true; return { ok: true, consumed: 0 }; }],
]);

function applyReviewFlag(argv, i, args, flag) {
  const handler = REVIEW_FLAG_HANDLERS.get(flag);
  return handler ? handler(argv, i, args) : failArg('flag', `unknown argument: ${flag}`);
}

function failArg(field, error) {
  return { ok: false, field, error };
}

function applyFlags(list, out) {
  for (let i = 0; i < list.length; i += 1) {
    const result = applyReviewFlag(list, i, out, list[i]);
    if (!result.ok) return result;
    if (result.value) out.subject = result.value;
    i += result.consumed;
  }
  return null;
}

function parseReviewArgs(argv) {
  const out = { subject: null, rounds: 1, mode: 'design', gateMw: false, config: undefined, profile: undefined };
  const list = Array.isArray(argv) ? argv : [];
  const failure = applyFlags(list, out);
  if (failure) return failure;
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
function consensusThresholdRaw(consensus) {
  return consensus && Object.prototype.hasOwnProperty.call(consensus, 'threshold_percent')
    ? consensus.threshold_percent
    : undefined;
}

function invalidThresholdError(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return `consensus.threshold_percent must be a number in [${MIN_THRESHOLD_PERCENT}, ${MAX_THRESHOLD_PERCENT}]`;
  if (raw < MIN_THRESHOLD_PERCENT || raw > MAX_THRESHOLD_PERCENT) return `consensus.threshold_percent must be in [${MIN_THRESHOLD_PERCENT}, ${MAX_THRESHOLD_PERCENT}], got ${raw}`;
  return null;
}

function validateConsensusStrict(consensus) {
  const raw = consensusThresholdRaw(consensus);
  if (raw === undefined) return { ok: true, value: DEFAULT_THRESHOLD };
  const error = invalidThresholdError(raw);
  if (error) return { ok: false, field: 'consensus.threshold_percent', error };
  return { ok: true, value: raw };
}

/**
 * Check runtime resolved_model values for duplicates (#796 AC-5).
 * Case-insensitive: providers may report the same model with different casing.
 *
 * @param {Array<{expert_role:string, resolved_model:string}>} results
 * @returns {{ok:true}|{ok:false, error:string, models:string[]}}
 */
function isValidModelEntry(r) {
  return Boolean(r && typeof r.resolved_model === 'string' && r.resolved_model.length > 0);
}

function checkDistinctResolvedModels(results) {
  const byLower = new Map();
  const list = Array.isArray(results) ? results : [];
  for (const r of list) {
    if (!isValidModelEntry(r)) continue;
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
  consensusThresholdRaw,
  invalidThresholdError,
  isValidModelEntry,
  parseReviewArgs,
  validateConsensusStrict,
  checkDistinctResolvedModels,
  assertStrictConsensusEnv,
};
