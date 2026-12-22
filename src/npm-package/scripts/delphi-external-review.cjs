#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

// ── Node.js version check ──────────────────────────────────────────────
function checkNodeVersion() {
  const major = parseInt(process.versions.node.split('.')[0]);
  if (major < MIN_NODE_MAJOR) {
    console.error(`[delphi-review] ERROR: Node.js >= 18 required (current: ${process.versions.node})`);
    process.exit(1);
  }
  return true;
}

// ── Argument parsing ───────────────────────────────────────────────────
const VALID_EXPERTS = ['architecture', 'technical', 'feasibility'];
const VALID_MODES = ['design', 'code-walkthrough', 'requirements'];
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_NODE_MAJOR = 18; const REVIEW_TEMPERATURE = 0.3;
const HTTP_UNAUTHORIZED = 401; const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429; const HTTP_SERVER_ERROR = 500;
// Shared by CLI --timeout-ms and provider timeout_ms validation.
// Flag -> args key. `null` marks flags that take no value. Keeping this as data
// means a new flag is one table row instead of one more switch arm (the switch
// had grown to ten arms plus a special case for --timeout-ms).
const VALUE_FLAGS = {
  '--expert': 'expert',
  '--input': 'input',
  '--input-file': 'inputFile',
  '--round': 'round',
  '--config': 'config',
  '--mode': 'mode',
  '--profile': 'profile',
  '--other-experts-file': 'otherExpertsFile',
};
const BOOLEAN_FLAGS = { '--fallback-local': 'fallbackLocal' };
/**
 * Integer flags, each rejecting a value that is not an integer.
 *
 * `parseInt('abc')` is NaN, and NaN is falsy -- so the "was it supplied?" checks saw a
 * missing flag and reported THAT, hiding the real problem (the value is not a number)
 * behind the wrong diagnosis (review FC-04).
 */
const INTEGER_FLAGS = {
  '--round': (v) => {
    const parsed = Number(v);
    if (!Number.isInteger(parsed)) {
      console.error(`[delphi-review] ERROR: --round needs an integer, got ${JSON.stringify(v)}`);
      process.exit(2);
    }
    return parsed;
  },
};

/** Assign a value flag's parsed value into `args`, returning the next index. */
function applyValueFlag(argv, i, args, flag, key) {
  const value = requireFlagValue(argv, i, flag);
  args[key] = INTEGER_FLAGS[flag] ? INTEGER_FLAGS[flag](value) : value;
  return i + 1;
}

/**
 * Record one flag's value, advancing past it when it consumes the next token.
 *
 * Three shapes, in the order they are tried: `--timeout-ms` is held aside for its own
 * validation, a BOOLEAN flag takes no value, and a VALUE flag takes the next token --
 * converted when an integer parser is registered for it.
 *
 * @returns the index of the last token consumed
 */
function applyRawFlag(argv, i, args, state) {
  const flag = argv[i];
  if (flag === '--timeout-ms') {
    state.timeoutMsRaw = requireFlagValue(argv, i, flag);
    return i + 1;
  }
  if (BOOLEAN_FLAGS[flag]) {
    args[BOOLEAN_FLAGS[flag]] = true;
    return i;
  }
  const key = VALUE_FLAGS[flag];
  if (!key) {
    // UNKNOWN flag: fail rather than ignore. Silently skipping it means a typo like
    // `--expert` -> `--experts` falls back to the default behaviour instead of the
    // caller's intent, which is the fail-open this gate exists to prevent (review FC-01).
    if (flag.startsWith('-')) {
      console.error(`[delphi-review] ERROR: unknown option ${flag}`);
      process.exit(2);
    }
    return i;
  }
  return applyValueFlag(argv, i, args, flag, key);
}

/**
 * The value that follows a flag, or a message naming the flag.
 *
 * Reading `argv[i + 1]` unchecked put `undefined` into the arguments, and the run then
 * failed LATER with a message about something else -- a missing API key, in the case
 * measured -- so the operator fixed the wrong thing (all three seats, same finding).
 */
function requireFlagValue(argv, i, flag) {
  const value = argv[i + 1];
  // ABSENT only. A leading `--` is NOT treated as "missing": `-1` and a path like
  // `--my-config.json` are legal values, and rejecting them broke working call sites
  // (review CI-01 / FC-03, two seats). A flag whose value was forgotten still fails --
  // at the point where the value is USED, with a message about that value.
  if (value === undefined) {
    console.error(`[delphi-review] ERROR: ${flag} needs a value`);
    process.exit(2);
  }
  return value;
}

function collectRawArgs(argv) {
  const args = {};
  const state = { timeoutMsRaw: undefined };
  for (let i = 0; i < argv.length; i++) {
    i = applyRawFlag(argv, i, args, state);
  }
  return { args, timeoutMsRaw: state.timeoutMsRaw };
}

function fail(message) {
  console.error(`[delphi-review] ERROR: ${message}`);
  process.exit(1);
}

// Every rejection path used to inline its own console.error + exit. Collected
// here so the rules read as rules and each message stays verbatim.
/**
 * The arguments a review cannot start without, and how each is satisfied.
 *
 * A table so a new required argument is a row. `--input` has TWO acceptable spellings,
 * which is why the requirement is a predicate rather than a key name: reporting
 * "missing --input" when the caller passed `--input-file` would send them to fix the
 * wrong thing.
 */
const REQUIRED_ARGS = [
  { satisfied: (a) => Boolean(a.expert), label: '--expert' },
  { satisfied: (a) => Boolean(a.input || a.inputFile), label: '--input or --input-file' },
  // NOT `Boolean(a.round)`: round 0 is a legal value and Boolean(0) is false, so the
  // check reported "--round is missing" for a value that was supplied (review CI-01).
  // Numbers are tested for presence, strings for emptiness.
  { satisfied: (a) => a.round !== undefined && a.round !== null, label: '--round' },
  { satisfied: (a) => Boolean(a.config), label: '--config' },
];

/** The arguments that are absent, by the label to show the user. */
function missingArgumentList(args) {
  return REQUIRED_ARGS.filter((req) => !req.satisfied(args)).map((req) => req.label);
}

function applyTimeoutFlag(args, timeoutMsRaw) {
  if (timeoutMsRaw === undefined) return;
  const parsed = /^\d+$/.test(timeoutMsRaw) ? Number(timeoutMsRaw) : NaN;
  if (!isValidTimeoutMs(parsed)) {
    fail('--timeout-ms must be an integer between 1000 and 600000.');
  }
  args.timeoutMs = parsed;
}

function resolveMode(args) {
  if (!args.mode) args.mode = 'design';
  if (!VALID_MODES.includes(args.mode)) {
    fail(`Invalid mode "${args.mode}". Must be one of: ${VALID_MODES.join(', ')}`);
  }
}

function requireArgs(args, timeoutMsRaw) {
  const missing = missingArgumentList(args);
  if (missing.length > 0) {
    fail(`Missing required arguments: ${missing.join(', ')}`);
  }
  if (!VALID_EXPERTS.includes(args.expert)) {
    fail(`Invalid expert role "${args.expert}". Must be one of: ${VALID_EXPERTS.join(', ')}`);
  }
  if (args.input && args.inputFile) {
    fail('--input and --input-file are mutually exclusive. Use only one.');
  }
  applyTimeoutFlag(args, timeoutMsRaw);
  resolveMode(args);
}

function parseArgs(argv) {
  const { args, timeoutMsRaw } = collectRawArgs(argv);
  requireArgs(args, timeoutMsRaw);
  return args;
}

// ── Config reading ─────────────────────────────────────────────────────
// Provider fields used to be checked only inside the per-expert loop, so a
// malformed provider nobody currently points an expert at survived silently and
// only surfaced at runtime (a bad timeout_ms fell back to the default). The
// whole profile is checked here instead, at the system boundary, naming the
// provider so the fix is obvious (#429).


/**
 * Resolve and parse the config file.
 *
 * Split out of `readConfig`, which had grown past the 50-line bound by holding
 * two jobs: decide WHICH file, then decide what it means. The first job carries
 * a real hazard worth testing on its own -- a relative `--config` that this cwd
 * lacks resolves to the machine-wide config, but only when the project file is
 * genuinely ABSENT. Any other stat error aborts rather than silently routing the
 * run to another config, which once routed calls to expensive models.
 *
 * @param {string} configPath
 * @returns {object} the parsed config
 */

const {
  isNonEmptyString,
  collectModelAssignments,
  findDuplicateModel,
  providerConfigError,
  validateDistinctModels,
  isValidTimeoutMs,
  parseExpertVerdict,
  clampConsensusSetting,
  expandEnvPlaceholder,
} = require('./delphi-model-validation.cjs');
const { readConfig, globalConfigPath } = require('./delphi-config-read.cjs');
const { converseWithTools } = require('./delphi-repo-tools.cjs');

// ── JSON extraction (4-layer fallback) ─────────────────────────────────
const { extractJsonFromResponse } = require('./delphi-json-extract.cjs');

// ── System prompt templates ────────────────────────────────────────────
const { SYSTEM_PROMPTS, MODE_FOCUS_PROMPTS, toolGuidance } = require('./delphi-prompts.cjs');

function buildSystemPrompt(role, mode = 'design') {
  const rolePrompt = SYSTEM_PROMPTS[role] || SYSTEM_PROMPTS.architecture;
  return `${rolePrompt}${MODE_FOCUS_PROMPTS[mode] || ''}${toolGuidance(mode)}`;
}

// ── User prompt construction ───────────────────────────────────────────
function buildUserPrompt(reviewContent, otherExpertsJson, round) {
  let prompt = `请评审以下内容（Round ${round}）：\n\n---\n${reviewContent}\n---`;

  if (otherExpertsJson && round > 1) {
    prompt += `\n\n以下是其他专家在 Round ${round - 1} 中的意见，请在考虑这些意见后重新评审：\n\n${otherExpertsJson}`;
  }

  return prompt;
}

// ── Input content resolution ───────────────────────────────────────────
function resolveInputContent(args) {
  if (args.inputFile) {
    // One read, not exists-then-read: the check-then-use pair has a window in
    // which the file can vanish, and the ENOENT that follows would surface as an
    // unhandled throw instead of the message below.
    try {
      return fs.readFileSync(args.inputFile, 'utf8');
    } catch (err) {
      console.error(`[delphi-review] ERROR: Cannot read input file ${args.inputFile}: ${err.message}`);
      // `process.exit` does not return. No statement follows it: a `throw` here is
      // unreachable in production AND a live exception under a test that mocks
      // `process.exit`, which is worse than dead code (review CI-02, twice).
      process.exit(1);
    }
  }
  return args.input || '';
}

// ── Timeout resolution ─────────────────────────────────────────────────
// CLI --timeout-ms > provider timeout_ms > default (30000, unchanged behavior).
function resolveTimeoutMs(args, providerConfig) {
  if (args && isValidTimeoutMs(args.timeoutMs)) return args.timeoutMs;
  if (providerConfig && isValidTimeoutMs(providerConfig.timeout_ms)) return providerConfig.timeout_ms;
  return DEFAULT_TIMEOUT_MS;
}

// ── Prompt budget ──────────────────────────────────────────────────────
// Measured on the whalecloud gateway during the #457 walkthrough: a 40 KB prompt
// answered normally, a 50 KB one killed the seat with no usable error, and a
// dead expert seat blocks the whole review. The ceiling is therefore checked
// before the request is made, where the message can say what to narrow.

// A seat-level override (`max_prompt_bytes` on the expert entry) exists because
// the ceiling is a property of the model behind the seat, not of the runner.
// Values that cannot be honoured fall back to the default rather than disabling
// the guard -- `max_prompt_bytes: 0` reads as "no limit" and is not.
/** Whether a configured prompt budget can be honoured. */
function isUsableBudget(configured) {
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0;
}

function resolvePromptBudgetBytes(expertConfig) {
  const configured = expertConfig && expertConfig.max_prompt_bytes;
  if (isUsableBudget(configured)) return Math.trunc(configured);
  if (configured !== undefined) {
    // Silently falling back is how a raised ceiling looks like a still-broken
    // guard: the operator edits the config, the run still refuses, and nothing
    // says the value never took effect.
    console.error(
      `[delphi-review] WARNING: max_prompt_bytes=${JSON.stringify(configured)} cannot be honoured ` +
      `(needs a finite number > 0); using the ${DEFAULT_PROMPT_BUDGET_BYTES} byte default instead.`
    );
  }
  return DEFAULT_PROMPT_BUDGET_BYTES;
}

// Bytes, never `String.length`: review content is Chinese prose, and a code-unit
// count understates what the gateway actually receives by up to 3x.
function checkPromptBudget({ systemPrompt, userPrompt, maxBytes }) {
  const bytes = Buffer.byteLength(String(systemPrompt ?? ''), 'utf8')
    + Buffer.byteLength(String(userPrompt ?? ''), 'utf8');
  return { ok: bytes <= maxBytes, bytes, maxBytes };
}

/**
 * The structured over-budget note an orchestrator reads (#901).
 *
 * A function of its own so `preparePrompt` keeps the CCN it was recorded with:
 * lizard scores `&&` as a branch, and both callers of this helper sit at their
 * ceilings. Spread an empty object for the in-budget case rather than returning
 * undefined, so the caller can always spread it.
 *
 * @param {{ok: boolean, bytes: number, maxBytes: number}} budget
 * @returns {object} `{ budget_warning }`, or `{}` when within budget
 */
function budgetNoteFor(budget) {
  return { ...(!budget.ok && { budget_warning: { over: true, bytes: budget.bytes, max_bytes: budget.maxBytes } }) };
}

/**
 * The advisory shown when a review exceeds its seat's prompt budget (#901).
 *
 * ADVISORY, NOT A REFUSAL. Two facts made the old hard stop wrong:
 *
 *   1. Its premise was disproven. The text used to say the gateway "drops
 *      oversized requests without a diagnosable error"; measured 2026-12-03 with
 *      real source text, 3 MB returned 200 and latency was flat from 40 KB to
 *      640 KB. The ceiling it defended no longer exists.
 *   2. The seats can go and look. Each one carries read_file / grep / list_files
 *      confined to the repo root, so what is not in the prompt is no longer
 *      invisible to it -- a large diff is a cost, not a correctness boundary.
 *
 * What must NOT be dropped is the SIGNAL: the warning names the measured size,
 * the configured ceiling, and both remedies. A silent over-budget run would be
 * the fail-open this repository keeps closing.
 *
 * @param {{bytes: number, maxBytes: number, expert: string}} p
 * @returns {string}
 */
function describePromptBudgetFailure({ bytes, maxBytes, expert }) {
  return (
    `Prompt for expert "${expert}" is ${bytes} bytes, over the ${maxBytes} byte budget. `
    + 'The review will continue — the seats can read the repository themselves, so a larger '
    + 'prompt costs time, not correctness. '
    + 'To quiet this warning, either narrow the review range (fewer commits or files, or exclude '
    + 'vendored/lockfile content) or raise the seat\'s `max_prompt_bytes` in .delphi-config.json.'
  );
}

// ── Seat prompt calibration (#481) ─────────────────────────────────────
const {
  isPlainObject,
  DEFAULT_PROMPT_BUDGET_BYTES,
  isPositiveFinite,
  calibrationProblem,
  resolveSeatCalibration,
  calibratedCeiling,
  isPreResponseDrop,
  sizeExceededResult,
  uncalibratedBudgetHint,
  classifySeatFailure,
} = require('./delphi-seat-calibration.cjs');

// ── Schema retry (#414 REQ-5) ──────────────────────────────────────────
// g-qwen3.8-flash occasionally answers in prose or malformed JSON (measured
// during the 2026-09-17 Qoder walkthrough). One retry whose system prompt
// restates the JSON schema explicitly recovers those; a same-prompt retry
// does not. Exactly one: a model that cannot echo the schema after being
// shown it will not improve on a third attempt.
const SCHEMA_RESTATEMENT = '\n\n【输出格式强制重申 — 上一次回复无法解析为合法评审 JSON】\n'
  + '你的回复必须且只能是一个 JSON 对象，不得包含任何解释、markdown 代码块或前后缀文字。字段与类型：\n'
  + '{\n'
  + '  "verdict": "APPROVED" | "REQUEST_CHANGES" | "REJECTED",\n'
  + '  "confidence": <1-10 的整数>,\n'
  + '  "critical_issues": ["字符串", ...],\n'
  + '  "major_concerns": ["字符串", ...],\n'
  + '  "minor_concerns": ["字符串", ...],\n'
  + '  "summary": "字符串"\n'
  + '}\n'
  + '三个 concern 数组的每一项都必须是字符串（可含 "CI-01: " 等前缀），绝不能是对象。';
function retryModelOf(r, base) {
  return typeof r.resolved_model === 'string' ? r.resolved_model : base.resolved_model;
}
async function callExpertWithSchemaRetry({ provider, model, systemPrompt, userPrompt, timeoutMs, maxRetries = 2, callFn = callWithRetry } = {}) {
  const call = callFn;
  const result = await call(provider, model, systemPrompt, userPrompt, maxRetries, timeoutMs);
  // An API failure keeps its own retry loop (callWithRetry); the schema path
  // must not turn an exhausted transport into an extra model round.
  if (result.error) return result;
  const parsed = parseExpertVerdict(extractJsonFromResponse(result.content));
  if (parsed.valid) return { ...result, verdict: parsed.verdict };
  const retryResult = await call(
    // maxRetries=0 means the transport loop runs exactly one attempt
    // (callWithRetry iterates `attempt <= maxRetries`) — the schema path adds
    // one model round, never an extra transport-retry chain. The 7th argument
    // is a tag consumed by injectable callFn stubs in tests.
    provider, model, systemPrompt + SCHEMA_RESTATEMENT, userPrompt, 0, timeoutMs, 'schema-retry:1',
  );
  if (retryResult.error) return { ...retryResult, retry: 1 };
  const retryParsed = parseExpertVerdict(extractJsonFromResponse(retryResult.content));
  if (retryParsed.valid) return { ...retryResult, verdict: retryParsed.verdict, retry: 1 };
  return {
    error: true,
    message: `Expert response could not be parsed as a valid verdict after one schema retry: ${parsed.message}`,
    retry: 1,
    resolved_model: retryModelOf(retryResult, result),
  };
}

// ── API call ───────────────────────────────────────────────────────────
/** The budget-exceeded detail from a 429 body, or '' for a generic rate limit. */
function quotaTypeOf(body) {
  if (!body || !body.error || body.error.type !== 'budget_exceeded') return '';
  return body.error.param === 'cost_quota' ? 'daily budget exhausted' : 'quota not configured';
}

/**
 * Map a 429 to a verdict. Not every 429 is a transient rate limit — WhaleCloud
 * returns `type: "budget_exceeded"` in two distinct non-retryable cases, and a
 * blind retry cannot clear either and would burn two round-trips before failing:
 *   - `error.param === "category_quota"`: the account has no ECONOMY/STANDARD
 *     quota configured for the model ("需要专项额度...尚未配置") — needs an admin.
 *   - `error.param === "cost_quota"`: the account's daily spending cap is
 *     exhausted ("今日额度已耗尽...限额: 100.00元") — resets the next day.
 * Surface which kind it is so the caller knows whether to wait or to ask for an
 * admin change, rather than treating both as a generic rate limit.
 *
 * Extracted from `callModelAPI` so the branch reads as one rule (#722 follow-up:
 * the enclosing function was CCN 33 against a block threshold of 10).
 */
async function classifyRateLimitResponse(response) {
  let quotaType = '';
  try {
    quotaType = quotaTypeOf(await response.json());
  } catch {
    // body is not JSON; fall through to the generic rate-limit handling
  }
  if (quotaType) {
    return { error: true, retryable: false, message: `WhaleCloud budget_exceeded: ${quotaType} for this model.` };
  }
  return { error: true, retryable: true, message: 'Rate limit exceeded (429).' };
}

/**
 * Map a 5xx to a verdict, reading the provider's structured error body the same
 * way the 429 branch does instead of discarding it (#705).
 *
 * Measured on the whalecloud gateway: a prompt containing
 * `new ProcessBuilder(args).start()` makes the gateway fail in its
 * response-processing stage and return 500 with
 *   {"error":{"type":"response_processing_error",
 *             "param":"non_stream_chat_response","code":"500"}}
 * The old code threw that away and reported "Server error (500).", which reads
 * as a transient outage. `type`/`param` are what tell an operator apart gateway
 * flapping vs. upstream timeout vs. content-triggered processing failure —
 * three problems with three different responses.
 *
 * Retryability is the other half: a content-dependent failure cannot clear by
 * retrying (the content did not change), so marking it retryable burns the
 * orchestrator's retry budget on a guaranteed repeat. Only an explicitly
 * recognised response_processing_error is demoted; every other 5xx keeps the
 * previous retryable=true, and an unparseable body keeps the previous behaviour
 * entirely — reading the body must not change the verdict on its own.
 */
/** A provider's error detail, and whether it is a CONTENT-dependent failure. */
/** The gateway's `error` object, or null when the body has none. */
function providerErrorOf(body) {
  return body && body.error && typeof body.error === 'object' ? body.error : null;
}

/** A field the error object carries, or '' when it is absent or not a string. */
function stringField(holder, key) {
  return typeof holder[key] === 'string' ? holder[key] : '';
}

function readProviderError(body) {
  const error = providerErrorOf(body);
  if (!error) return { detail: '', processingError: false };

  const type = stringField(error, 'type');
  const parts = [type, stringField(error, 'param')].filter(Boolean);
  return {
    detail: parts.length > 0 ? ` Provider reported: ${parts.join('/')}.` : '',
    processingError: type === 'response_processing_error',
  };
}

async function classifyServerErrorResponse(response) {
  let provider = { detail: '', processingError: false };
  try {
    provider = readProviderError(await response.json());
  } catch {
    // Body is not JSON; the plain status message is all there is to report.
  }
  // A `response_processing_error` is CONTENT-dependent: the same prompt fails the same
  // way every time, so retrying it only burns three timeouts. That distinction is what
  // makes this retryable-false rather than a generic 5xx retry.
  if (provider.processingError) {
    return {
      error: true,
      retryable: false,
      message: `Server error (${response.status}).${provider.detail} This is a content-dependent upstream processing failure, so retrying the same prompt will fail the same way.`,
    };
  }
  return { error: true, retryable: true, message: `Server error (${response.status}).${provider.detail}` };
}

/**
 * Map a 2xx response body to a verdict.
 *
 * The gateway must echo which model actually served the request. Writing `null`
 * here used to be tolerated downstream, which let a run that never resolved a
 * model count as a successful expert call (#423). Fail at the source instead,
 * so the evidence never records an unverifiable expert.
 */
/**
 * The text of the first choice, or null when the shape is not what a chat completion
 * looks like.
 *
 * Read defensively at every level: this parses a GATEWAY's response, and a gateway
 * that returns a different shape must produce "invalid response" rather than a
 * TypeError deep in the caller.
 */
/** The `message` of a chat-completion choice, or null when it has none. */
function choiceMessage(choice) {
  return isPlainObject(choice) ? choice.message : null;
}

/** The non-empty text of a message, or null. */
function messageText(message) {
  const content = isPlainObject(message) ? message.content : null;
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  return trimmed === '' ? null : trimmed;
}

function firstChoiceContent(data) {
  if (!isPlainObject(data) || !Array.isArray(data.choices)) return null;
  return messageText(choiceMessage(data.choices[0]));
}

async function readSuccessfulResponse(response) {
  const data = await response.json();
  const content = firstChoiceContent(data);
  if (!content) return { error: true, message: 'Invalid response from model.' };

  // The gateway must echo which model actually served the request. Writing `null` here
  // used to be tolerated downstream, which let a run that never resolved a model count
  // as a successful expert call (#423). Fail at the source so the evidence never
  // records an unverifiable expert.
  const resolvedModel = typeof data.model === 'string' ? data.model.trim() : '';
  if (resolvedModel === '') {
    return {
      error: true,
      message: 'Gateway response did not include a resolved model id; cannot prove which model ran.',
    };
  }
  return { success: true, content, resolved_model: resolvedModel };
}

/**
 * Build the request body. `temperature: 0.3` is a Delphi-review choice: low
 * enough to keep verdicts reproducible, non-zero so three experts on the same
 * model are not literally identical runs.
 */
function buildChatBody(model, systemPrompt, userPrompt) {
  return {
    model: model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: REVIEW_TEMPERATURE,
    // The JSON shape is asked for in the SYSTEM PROMPT, not via response_format: a
    // response_format forces the model to answer immediately, which the tool rounds below
    // make impossible (a tool call is not a JSON object).
  };
}

/** Whether a response status is an authentication failure. */
function isAuthFailure(response) {
  return response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN;
}

/**
 * Turn an HTTP response into the runner's result shape.
 *
 * The status ladder lived inline in `callModelAPI` (58 lines, over the bound).
 * It is a policy about which failures are worth retrying and which need the
 * operator -- 401/403 is a key problem the code cannot fix, 429 and 5xx may pass
 * on their own, and anything else is reported without echoing the provider body.
 *
 * @param {Response} response
 * @returns {Promise<object>}
 */
async function classifyHttpResponse(response) {
  if (isAuthFailure(response)) {
    return { error: true, message: `Authentication failed (${response.status}). Check API key in .delphi-config.json.` };
  }
  if (response.status === HTTP_TOO_MANY_REQUESTS) {
    return await classifyRateLimitResponse(response);
  }
  if (response.status >= HTTP_SERVER_ERROR) {
    return await classifyServerErrorResponse(response);
  }
  if (!response.ok) {
    return { error: true, message: `API request failed (${response.status}). Provider response was not included.` };
  }
  return await readSuccessfulResponse(response);
}





/** The tool conversation, given the same arguments as the single-shot call. */
function withRepoTools(providerConfig, model, systemPrompt, userPrompt, options) {
  const url = `${providerConfig.base_url.replace(/\/$/, '')}/chat/completions`;
  return converseWithTools(providerConfig, model, systemPrompt, userPrompt, {
    ...options, url, body: buildChatBody(model, systemPrompt, userPrompt),
  });
}

/** A string property of `err`, or '' when err is not an object with that field. */
function errorStringField(err, field) {
  return err && typeof err === 'object' && typeof err[field] === 'string' ? err[field] : '';
}

/**
 * Where a pre-response failure happened, as a fixed token (#844).
 *
 * The vocabulary is closed on purpose. This value reaches the evidence file, so it
 * must not be able to carry provider text, hostnames or tokens -- the same reason
 * the raw cause is not recorded at all. Only a classification survives.
 *
 * The distinction is the one an operator needs: a connection that never opened
 * points at the network, a TLS failure at certificates or an inspection proxy, and
 * a socket that closed mid-flight at the provider or a gateway timeout.
 *
 * @param {unknown} err whatever `fetch` threw
 * @returns {'connect_dns'|'tls'|'connection_reset'|'socket_hangup'|'unknown'}
 */
function classifyDropStage(err) {
  const code = errorStringField(err, 'code');
  const name = errorStringField(err, 'name');
  // A table, not a chain of ifs: the vocabulary is closed, so the mapping can be
  // one. Written as a chain of nine conditions this scored CCN 17 against a block
  // threshold of 10 -- the branch count was measuring the number of error codes,
  // which is data, not logic.
  const byName = {
    ENOTFOUND: 'connect_dns',
    EAI_AGAIN: 'connect_dns',
    EAI_NODATA: 'connect_dns',
    ECONNREFUSED: 'connect_dns',
    ECONNRESET: 'connection_reset',
    ECONNABORTED: 'socket_hangup',
    EPIPE: 'socket_hangup',
  };
  if (byName[code]) return byName[code];
  // TLS failures arrive as OpenSSL codes (CERT_HAS_EXPIRED,
  // DEPTH_ZERO_SELF_SIGNED_CERT, ...) whose variety is open-ended, so this one
  // stays a pattern rather than becoming a list.
  if (/CERT|TLS|SSL/i.test(code) || /CERT|TLS|SSL/i.test(name)) return 'tls';
  return 'unknown';
}

/** The request init for one provider call. Extracted so callModelAPI stays readable. */
function buildRequestInit(providerConfig, body, signal) {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${providerConfig.api_key}`,
    },
    body: JSON.stringify(body),
    signal,
  };
}

/** Whether an error is an AbortController timeout. */
function isAbortError(err) {
  return err instanceof Error && err.name === 'AbortError';
}
async function callModelAPI(providerConfig, model, systemPrompt, userPrompt, options = {}) {
  const url = `${providerConfig.base_url.replace(/\/$/, '')}/chat/completions`;
  const body = buildChatBody(model, systemPrompt, userPrompt);

  // Same constant as the runner default: a second literal here silently
  // diverges whenever the default is retuned (#429).
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let responseReceived = false;

  try {
    const response = await fetch(url, buildRequestInit(providerConfig, body, controller.signal));
    responseReceived = true;

    return await classifyHttpResponse(response);
  } catch (err) {
    if (isAbortError(err)) {
      return { error: true, retryable: true, message: `Request timed out (${timeoutMs}ms). Raise --timeout-ms or the provider's timeout_ms.` };
    }
    if (responseReceived) {
      return { error: true, message: 'Invalid response from model.' };
    }
    // Deliberately do NOT surface the underlying cause here. Provider errors can
    // carry mutable metadata (tokens, keys, hostnames) that must not leak into the
    // evidence file; the test suite asserts this redaction. The structured
    // `error_kind` is what classifySeatFailure keys on — matching the human
    // message would make every future wording change silently disable the
    // size-ceiling classification (#414 R1 FC-01).
    //
    // #844: "Network error." is not actionable, and the report that prompted this
    // could not tell a gateway queue from a TLS failure from a provider dropping
    // the connection before any header. The cause itself still must not be
    // recorded, so what is added is a CLASSIFICATION of it -- derived here, from
    // the error, and reduced to a fixed vocabulary so no provider text can ride
    // along. `cause_stage` answers "where did it break"; nothing else is kept.

    return {
      error: true,
      error_kind: 'pre_response_drop',
      message: 'Network error.',
      cause_stage: classifyDropStage(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}


/** The verdicts an expert may return. */

function buildReviewOutput(verdict, args, provenance) {
  const parsed = parseExpertVerdict(verdict);
  // Spread an object the CALLER built. No conditional here: lizard scores `?:`
  // and `&&` as branches, and this function sits at its CCN ceiling.
  const budgetNote = { ...provenance.budgetNote };
  const output = {
    expert_id: { architecture: 'A', technical: 'B', feasibility: 'C' }[args.expert],
    expert_role: args.expert,
    model_used: `${provenance.provider}/${provenance.requested_model}`,
    requested_model: provenance.requested_model,
    resolved_model: provenance.resolved_model,
    // Provenance marker required by Gate MW (#423). This script talks to an
    // external gateway, so every record it emits is `external`. The field is
    // explicit rather than inferred: the validator rejects a missing value
    // instead of defaulting it, which is what makes forgery costly.
    channel: provenance.channel,
    round: args.round,
    mode: args.mode,
    ...provenance.budgetNote,
  };
  if (!parsed.valid) {
    return { ...output, result_type: 'delphi_expert_error', error: true, message: parsed.message };
  }
  return { ...parsed.verdict, ...output, result_type: 'delphi_expert_result' };
}

// ── Retry logic ────────────────────────────────────────────────────────
/** The first retry waits this long; each subsequent one doubles it. */
const RETRY_BASE_DELAY_MS = 1000;

/** Wait `ms` without blocking the event loop. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Announce and take the back-off before retry number `attempt`.
 *
 * Exponential from a named base: 1 s, 2 s, 4 s. The wait is ANNOUNCED first, because a
 * silent two-second pause reads as a hang, and the operator's next move (wait, or kill
 * it) depends on knowing a retry is in progress.
 *
 * @param {number} attempt zero-based retry index
 * @param {string} reason why the previous call is being retried
 */
async function backOffBeforeRetry(attempt, reason) {
  const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
  console.error(`[delphi-review] Retryable error: ${reason}. Retrying in ${delay}ms...`);
  await sleep(delay);
}

/**
 * Call the model, retrying only the failures worth retrying.
 *
 * `retryable` is the PROVIDER's answer, not ours: a configuration error retried three
 * times just wastes three timeouts, and the caller needs the first failure reported
 * rather than the last one's symptoms.
 */
async function callWithRetry(providerConfig, model, systemPrompt, userPrompt, maxRetries = 2, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let lastResult;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // The repository the reviewer may consult. Passed here rather than inside
    // `callModelAPI` so that function keeps one shape: the tool conversation is a sibling
    // entry point, and adding a branch to the single-shot path pushed its CCN over the
    // ceiling the ratchet records.
    const result = await withRepoTools(providerConfig, model, systemPrompt, userPrompt, {
      timeoutMs,
      repoRoot: process.cwd(),
    });

    if (result.success) return result;
    if (!result.retryable) return result;

    lastResult = result;
    if (attempt < maxRetries) await backOffBeforeRetry(attempt, result.message);
  }
  return lastResult;
}

/**
 * Read a file if it exists, else return null. Optional context, so a read failure
 * is not fatal -- but it must not throw either.
 *
 * @param {string|undefined} filePath
 * @returns {string|null}
 */
function readOptionalFile(filePath) {
  if (!filePath) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    // The caller asked for optional context; an unreadable file means there is
    // none, not that the review should abort.
    return null;
  }
}

/**
 * Validate the expert map, then hand back the requested seat and its provider.
 *
 * Extracted from `main` (123 lines). The validation runs BEFORE the lookup on
 * purpose: a duplicate-model config should be reported as that, not as "expert
 * not found" because the seat it names happens to be the one that was shadowed.
 *
 * @param {object} config
 * @param {string} expertName
 * @returns {{expertConfig: object, provider: object}}
 */
/**
 * Validate the config and report its warnings, exiting on an invalid one.
 *
 * Warnings are printed even when the config is valid: they record decisions the operator
 * should see (a raised ceiling that could not be honoured, a setting that was ignored),
 * and swallowing them would make those decisions invisible.
 */
function assertConfigValid(config) {
  require('./delphi-review-args.cjs').assertStrictConsensusEnv(config); // #796 AC-4
  const validation = validateDistinctModels(config.experts, config.providers, config.consensus);
  if (!validation.valid) {
    console.error(`[delphi-review] ERROR: ${validation.reason}`);
    process.exit(1);
  }
  if (validation.warning) console.error(`[delphi-review] WARNING: ${validation.warning}`);
  for (const warning of config.warnings) {
    console.error(`[delphi-review] WARNING: ${warning}`);
  }
}

function resolveSeat(config, expertName) {
  assertConfigValid(config);

  const expertConfig = config.experts[expertName];
  if (!expertConfig) {
    console.error(`[delphi-review] ERROR: Expert "${expertName}" not found in config.`);
    process.exit(1);
  }
  const provider = config.providers[expertConfig.provider];
  if (!provider) {
    console.error(`[delphi-review] ERROR: Provider "${expertConfig.provider}" not found in config.`);
    process.exit(1);
  }
  return { expertConfig, provider };
}

/**
 * Shape the JSON a failed seat reports.
 *
 * Pure: everything it needs is an argument. The `bytes` fields are attached only
 * when classification produced them, because a null byte count reads as a real
 * measurement of zero.
 *
 * @param {object} outcome
 * @param {string} expertName
 * @param {{bytes: number}} budget
 * @param {object} seatCalibration
 * @returns {object}
 */
function buildErrorOutput(outcome, expertName, budget, seatCalibration) {
  const classified = classifySeatFailure({
    result: outcome,
    promptBytes: budget.bytes,
    calibration: seatCalibration.calibration,
  });
  const errorOutput = {
    error: true,
    error_type: classified.error_type,
    expert_role: expertName,
    message: classified.message,
    retryable: classified.retryable || false,
  };
  if (classified.bytes !== undefined) {
    errorOutput.bytes = classified.bytes;
    errorOutput.calibrated_pass_bytes = classified.calibrated_pass_bytes;
  }
  return errorOutput;
}

/**
 * Build the prompts and refuse the call if they exceed the prompt budget.
 *
 * The refusal happens BEFORE the request, not after the gateway kills it, and it
 * writes the same JSON stdout contract as an API failure: an orchestrator reading
 * that stream has to be able to tell "we never asked" from "the model answered
 * wrongly". `resolveSeatCalibration` prints its own warning, so it is not echoed
 * here (#414 R1 MN-03).
 *
 * @param {object} args
 * @param {object} expertConfig
 * @returns {{systemPrompt: string, userPrompt: string, budget: object, seatCalibration: object}}
 */
function preparePrompt(args, expertConfig) {
  const reviewContent = resolveInputContent(args);
  const otherExpertsContent = readOptionalFile(args.otherExpertsFile);

  const systemPrompt = buildSystemPrompt(args.expert, args.mode);
  const userPrompt = buildUserPrompt(reviewContent, otherExpertsContent, args.round);

  const seatCalibration = resolveSeatCalibration(expertConfig);
  const budget = checkPromptBudget({
    systemPrompt,
    userPrompt,
    maxBytes: resolvePromptBudgetBytes(expertConfig),
  });
  if (!budget.ok) {
    // #901: WARN, do not refuse. The hard stop was defending a gateway ceiling
    // that no longer exists (3 MB measured OK, 2026-12-03) and a blindness the
    // read tools removed. Whether to pay for a large review is the operator's
    // call, and they have the context this code does not.
    //
    // The signal still goes to BOTH channels on purpose: stderr is what a human
    // reads, and the structured `budget_warning` field is what an orchestrator
    // can act on without parsing prose.
    const message = describePromptBudgetFailure({ ...budget, expert: args.expert });
    console.error(`[delphi-review] WARNING: ${message}`);
  }
  return { systemPrompt, userPrompt, budget, seatCalibration, budgetNote: budgetNoteFor(budget) };
}

// ── Main execution ─────────────────────────────────────────────────────
async function main() {
  checkNodeVersion();

  const args = parseArgs(process.argv.slice(2));
  const config = readConfig(args.config, args.profile);

  const { expertConfig, provider } = resolveSeat(config, args.expert);

  const { systemPrompt, userPrompt, budget, seatCalibration, budgetNote } = preparePrompt(args, expertConfig);

  // Call API with retry; one schema-restating retry recovers malformed JSON
  // without ever faking a verdict (#414 REQ-5).
  const timeoutMs = resolveTimeoutMs(args, provider);
  const outcome = await callExpertWithSchemaRetry({
    provider,
    model: expertConfig.model,
    systemPrompt,
    userPrompt,
    timeoutMs,
  });

  if (outcome.error) {
    console.log(JSON.stringify(buildErrorOutput(outcome, args.expert, budget, seatCalibration)));
    process.exit(1);
  }

  // Extract JSON from response (already parsed-and-validated, possibly after
  // one schema retry — the retry is surfaced so the evidence is never silent).
  if (outcome.retry === 1) {
    console.error('[delphi-review] WARNING: first response was not a valid verdict; accepted after one schema retry (retry:1).');
  }

  // Enrich output
  const output = buildReviewOutput(outcome.verdict, args, {
    provider: expertConfig.provider,
    requested_model: expertConfig.model,
    resolved_model: outcome.resolved_model,
    budgetNote,
    // This runner only ever reaches an external provider; local/offline
    // fallbacks are recorded by a different path (#423).
    channel: 'external',
  });

  console.log(JSON.stringify(output, null, 2));
  if (output.error) process.exit(1);
}

// ── Module exports (for testing) ───────────────────────────────────────
module.exports = {
  parseArgs,
  readConfig,
  expandEnvPlaceholder,
  clampConsensusSetting,
  globalConfigPath,
  validateDistinctModels,
  extractJsonFromResponse,
  classifyHttpResponse,
  buildSystemPrompt,
  buildUserPrompt,
  resolveInputContent,
  resolveTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  resolvePromptBudgetBytes,
  checkPromptBudget,
  budgetNoteFor,
  describePromptBudgetFailure,
  DEFAULT_PROMPT_BUDGET_BYTES,
  resolveSeatCalibration,
  classifySeatFailure,
  callExpertWithSchemaRetry,
  SCHEMA_RESTATEMENT,
  checkNodeVersion,
  callModelAPI,
  classifyDropStage,
  callWithRetry,
  parseExpertVerdict,
  buildReviewOutput,
};
if (require.main === module) {
  main().catch(err => {
    console.error(`[delphi-review] FATAL: ${err.message}`);
    process.exit(1);
  });
}
