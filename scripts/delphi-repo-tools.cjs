'use strict';
/**
 * Read-only repository access for the Delphi reviewers.
 *
 * The review sends a SLICE of the repository, and a slice cannot answer the question the
 * Feasibility seat kept asking: "where did the deleted function go?". Measured over 29
 * batches of a 246-file refactor, that seat approved 0; nearly every rejection was a claim
 * that code had DISAPPEARED, when it had merely moved to a file the batch did not include.
 *
 * Moved out of `delphi-external-review.cjs` both for the 1050-line ceiling and because it
 * is a separate concern: what the model may LOOK AT, as opposed to how a review is framed.
 * Every path is resolved inside the repository root and refused otherwise -- the model's
 * arguments are not trusted input.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Maximum number of files a list_files tool result returns. */
const MAX_LISTED_FILES = 500;
/** Sampling temperature for the reviewers' tool-using rounds. */
const DEFAULT_TEMPERATURE = 0.3;

// ── Repo access tools ─────────────────────────────────────────────────
//
// The review sends a SLICE of the repository, and a slice cannot answer the question the
// Feasibility seat kept asking: "where did the deleted function go?". Measured over 29
// batches, that seat approved 0 of them, and nearly every rejection was a claim that code
// had DISAPPEARED -- the code was there, in a file the batch did not include.
//
// These tools let the expert look instead of assuming. Every call is confined to the
// repository root and refuses paths outside it, because the model's arguments are not
// trusted input.
const REPO_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the repository, optionally a line range. Use this when the diff references code you cannot see.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative path' },
          start_line: { type: 'integer', description: 'First line (1-based). Omit for the whole file.' },
          end_line: { type: 'integer', description: 'Last line, inclusive.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search the repository for a regular expression, returning matching lines with file and line number.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          glob: { type: 'string', description: 'Optional file glob, e.g. "*.cjs"' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List repository files under a directory, or matching a glob.',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Repository-relative directory' },
          glob: { type: 'string', description: 'Optional glob filter, e.g. "delphi-*.cjs"' },
        },
        required: ['dir'],
      },
    },
  },
];

/** Resolve a model-supplied path inside `root`, or null when it escapes. */
function resolveInRepo(root, relPath) {
  if (typeof relPath !== 'string' || relPath === '') return null;
  const abs = path.resolve(root, relPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/** One tool call's result, always a string (the API requires text). */
function runRepoTool(call, root) {
  let args = {};
  try {
    args = JSON.parse(call.function?.arguments || '{}');
  } catch {
    return `error: could not parse the arguments as JSON: ${call.function?.arguments ?? '(none)'}`;
  }
  switch (call.function?.name) {
    case 'read_file': return toolReadFile(args, root);
    case 'grep': return toolGrep(args, root);
    case 'list_files': return toolListFiles(args, root);
    default: return `error: unknown tool ${call.function?.name}`;
  }
}

/** Resolve optional start_line/end_line into a bounded range. */
function lineRange(args, lineCount) {
  const start = Number.isInteger(args.start_line) ? Math.max(1, args.start_line) : 1;
  const end = Number.isInteger(args.end_line) ? Math.min(lineCount, args.end_line) : lineCount;
  return { start, end };
}

function toolReadFile(args, root) {
  const abs = resolveInRepo(root, args.path);
  if (!abs) return `error: ${args.path} is outside the repository`;
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return `error: cannot read ${args.path}: ${err.message}`;
  }
  const lines = text.split('\n');
  const { start, end } = lineRange(args, lines.length);
  if (end < start) return `error: end_line ${end} is before start_line ${start}`;
  return lines.slice(start - 1, end).join('\n');
}

/** Compile the grep pattern, or return an error message. */
function grepPattern(pattern) {
  if (typeof pattern !== 'string' || pattern === '') return { error: 'error: pattern is required' };
  try {
    return { re: new RegExp(pattern) };
  } catch (err) {
    return { error: `error: invalid regular expression: ${err.message}` };
  }
}

/** Whether a path passes the optional glob filter. */
function matchesGlob(name, glob) {
  return !glob || minimatchLike(name, glob);
}

/** Format a non-empty result list, or the empty-case message. */
function formatToolOutput(out, empty) {
  return out.length > 0 ? out.join('\n') : empty;
}

function toolGrep(args, root) {
  const { re, error } = grepPattern(args.pattern);
  if (error) return error;
  const out = [];
  for (const rel of walkRepoFiles(root)) {
    if (!matchesGlob(rel, args.glob)) continue;
    if (out.length >= GREP_MAX_HITS) break;
    grepOneFile(root, rel, re, out);
  }
  return formatToolOutput(out, 'no matches');
}

/** Append this file's matches to `out`, up to the global cap. */
function grepOneFile(root, rel, re, out) {
  let text;
  try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return; }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < GREP_MAX_HITS; i += 1) {
    if (re.test(lines[i])) out.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
  }
}

/** Resolve the directory argument, defaulting to the repo root. */
function resolveListDir(args, root) {
  return resolveInRepo(root, args.dir ?? '.');
}

/** Whether a repo-relative path falls inside the listed directory and glob. */
function isInListScope(rel, root, abs, args) {
  const relToDir = path.relative(root, path.join(root, rel));
  if (!relToDir.startsWith(path.relative(root, abs))) return false;
  return matchesGlob(path.basename(rel), args.glob);
}

function toolListFiles(args, root) {
  const abs = resolveListDir(args, root);
  if (!abs) return `error: ${args.dir} is outside the repository`;
  const out = [];
  for (const rel of walkRepoFiles(root)) {
    if (!isInListScope(rel, root, abs, args)) continue;
    out.push(rel);
    if (out.length >= MAX_LISTED_FILES) break;
  }
  return formatToolOutput(out, 'no files');
}

/** Visit one directory entry: recurse into dirs, record files (skip excluded). */
function walkEntry(root, dir, e, acc) {
  if (SKIP_DIRS.has(e.name)) return;
  const full = path.join(dir, e.name);
  if (e.isDirectory()) walkRepoFiles(root, full, acc);
  else if (e.isFile()) acc.push(path.relative(root, full).split(path.sep).join('/'));
}

/** Repo files the tools may touch, skipping vendored and generated trees. */
function walkRepoFiles(root, dir = root, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) walkEntry(root, dir, e, acc);
  return acc;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist', '.stryker-tmp', '.xp-gate', '.worktrees']);

/** `*.cjs` / `delphi-*` style matching, without pulling in a glob dependency. */
function minimatchLike(name, glob) {
  const re = new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  return re.test(name);
}

/** Tell the model no more tools are available and demand the final JSON verdict. */
function restateVerdictRequirement(messages) {
  // Tools are withdrawn AND the requirement is restated in the user turn. Without the
  // restatement the model answered in prose after its reading, which the verdict parser
  // rejects -- a tool-using review that cannot produce a verdict is worse than none.
  messages.push({
    role: 'user',
    content: 'No further tool calls are available. Answer NOW with ONLY the JSON verdict object, '
      + 'using exactly the schema from the system prompt. No prose, no code fences.',
  });
}

/** Build the chat body, omitting the tool schema on the final forced-answer round. */
function buildToolBody(model, messages, lastRound) {
  return {
    model,
    messages,
    temperature: DEFAULT_TEMPERATURE,
    ...(lastRound ? {} : { tools: REPO_TOOLS, tool_choice: 'auto' }),
  };
}

/** The tool calls in a message, defaulting to none. */
function toolCallsOf(message) {
  return message.tool_calls ?? [];
}

/** Append each tool call's result to the conversation. */
function appendToolResults(messages, calls, repoRoot) {
  for (const call of calls) {
    messages.push({ role: 'tool', tool_call_id: call.id, content: runRepoTool(call, repoRoot) });
  }
}

/**
 * Run the conversation, executing tool calls until the model answers.
 *
 * Bounded on purpose: a model that keeps reading files must not stall the review. Each
 * round's assistant/tool messages are appended so the model keeps its own context.
 */
async function converseWithTools(providerConfig, model, systemPrompt, userPrompt, opts) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  let last = null;
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const lastRound = round === MAX_TOOL_ROUNDS;
    if (lastRound) restateVerdictRequirement(messages);
    const body = buildToolBody(model, messages, lastRound);
    // NOTE: no eslint-disable here. `no-await-in-loop` is not enabled in this
    // project's config, so the directive was reported as unused -- and a directive
    // that silences nothing is worse than none: it reads as a deliberate exception
    // while the rule is not even active.
    last = await postChat(providerConfig, body, opts);
    if (!last.ok) return last;
    const message = last.message;
    const calls = toolCallsOf(message);
    if (calls.length === 0) return last;
    messages.push(message);
    appendToolResults(messages, calls, opts.repoRoot);
  }
  return last;
}

/**
 * Classify a non-2xx response by borrowing `delphi-external-review`'s ladder.
 *
 * The function is not defined here and cannot simply be required here either:
 * `delphi-external-review.cjs` requires THIS module (line 222), so a top-level
 * `require` back is a cycle, and Node resolves a cycle by handing over a
 * PARTIALLY-BUILT exports object -- depending on load order the import would be
 * `undefined`, and the defect below would simply return in a new form (#905).
 *
 * Resolving INSIDE the call avoids that: by the time a response arrives, both
 * modules are fully loaded, so the cycle has long since settled.
 *
 * WHY THIS IS NOT A WORKAROUND FOR A MODULE LAYOUT PROBLEM. The ladder is ~190 lines
 * with its own helper closure (`providerErrorOf`, `readProviderError`,
 * `choiceMessage`, ...). Moving it into a leaf module is the tidier answer, but it
 * would relocate the error-classification rules that `delphi-external-review`
 * already applies, and a second copy of "how to read a provider error" is how the
 * two halves start disagreeing. One implementation, resolved without a cycle.
 *
 * Before this existed the call site named a function nobody had imported, so every
 * non-2xx answer became:
 *
 *     Tool round failed: ReferenceError: classifyHttpResponse is not defined
 *
 * Measured on 0.41.71/0.41.72. The 2xx path never touched it, which is why it read
 * as an intermittent gateway fault: the same config succeeded on most rounds.
 *
 * @param {Response} response a non-ok fetch response
 * @returns {Promise<{error: true, message: string}>}
 */
async function classifyHttpResponseLazy(response) {
  const review = require('./delphi-external-review.cjs');
  if (typeof review.classifyHttpResponse === 'function') {
    return review.classifyHttpResponse(response);
  }
  // Say what is known rather than returning a ReferenceError to the operator: the
  // status is the one fact that survives when the ladder is unreachable.
  return {
    error: true,
    message: `API request failed (${response.status} ${response.statusText || ''}). `.trim()
      + ' The HTTP status classifier was unavailable in this install.',
  };
}

const MAX_TOOL_ROUNDS = 8;
const GREP_MAX_HITS = 200;

/** The first assistant message from a chat response, or null if absent. */
function choiceMessage(data) {
  return data?.choices?.[0]?.message ?? null;
}

/** Classify a thrown error from the tool-chat request. */
function postChatFailure(err, timeoutMs) {
  if (err instanceof Error && err.name === 'AbortError') {
    return {
      error: true,
      retryable: true,
      message: `Request timed out (${timeoutMs}ms). Raise --timeout-ms or the provider's timeout_ms.`,
    };
  }
  return { ok: false, error: true, message: `Tool round failed: ${String(err)}` };
}

/** The resolved model id from a chat response, or empty when absent. */
function resolvedModelOf(data) {
  return typeof data.model === 'string' ? data.model.trim() : '';
}

/** Build the successful tool-chat result, carrying `content` for the verdict parser. */
function buildChatResult(message, data) {
  return { ok: true, message, content: message.content ?? '', resolved_model: resolvedModelOf(data) };
}

/**
 * One chat completion round, for the tool conversation.
 *
 * Returns `{ ok: true, message }` with the assistant message, or the error shape
 * `callModelAPI` already produces, so the caller's retry and classification keep working.
 */
async function postChat(providerConfig, body, opts) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(opts.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${providerConfig.api_key}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // The status ladder is reused; the BODY is read here, because a tool-calling reply has
    // an EMPTY content and `readSuccessfulResponse` treats that as "no message" -- it was
    // written for single-shot completions, where empty content really is a failure.
    if (!response.ok) return await classifyHttpResponseLazy(response);
    const data = await response.json();
    const message = choiceMessage(data);
    if (!message) return { error: true, message: 'No assistant message in the response.' };
    // `content` alongside `message`: the retry path and the verdict parser were written for
    // the single-shot shape and read `.content`, so a tool round that returned only
    // `message` surfaced as "could not be parsed" even when the JSON was right there.
    return buildChatResult(message, data);
  } catch (err) {
    return postChatFailure(err, timeoutMs);
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { REPO_TOOLS, converseWithTools, postChat, resolveInRepo, runRepoTool, MAX_TOOL_ROUNDS };
