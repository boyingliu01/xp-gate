import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { TASKS } from './tasks.mjs';

let lizardVersion = 'unknown';
try {
  lizardVersion = execFileSync('lizard', ['--version'], { encoding: 'utf8' }).trim().split('\n').pop();
} catch {
  // lizard absent: grading will fail loudly, manifest records unknown
}

const ROOT = process.env.AB_ROOT || '/tmp/ab-large';
const CONFIG_PATH = process.env.DELPHI_CONFIG;
if (!CONFIG_PATH) throw new Error('DELPHI_CONFIG is required');
if ((fs.statSync(CONFIG_PATH).mode & 0o077) !== 0) {
  throw new Error('DELPHI_CONFIG must be chmod 600 (not group/world accessible)');
}
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const profile = config.profiles[config.active_profile];
const provider = profile.providers.tokensaver;
const model = profile.experts.architecture.model;
const apiKey = provider.api_key;
const baseUrl = provider.base_url.replace(/\/$/, '');
const card = fs.readFileSync(path.join(ROOT, 'card.txt'), 'utf8');
const SYSTEM = [
  'You are a senior TypeScript engineer.',
  'When asked to implement a module, create the requested file and return every file you create in this exact format and nothing else:',
  '<<<FILE: relative/path.ts>>>',
  '<file contents>',
  '<<<END>>>',
].join('\n');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const only = arg('--only', null);
const force = process.argv.includes('--force');
const concurrency = Number(arg('--concurrency', '5'));
const MAX_TOKENS = Number(arg('--max-tokens', '30000'));

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function userPrompt(task, arm) {
  return arm === 'treatment'
    ? `# Project gate rules (xp-gate gate-rules --card)\n\n${card}\n\n${task.prompt}`
    : task.prompt;
}

function hasValidCachedResponse(file, task, arm) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const user = userPrompt(task, arm);
    return record.finishReason === 'stop'
      && typeof record.content === 'string'
      && record.content.includes('<<<FILE:')
      && record.model === model
      && record.cardSha256 === sha(card)
      && record.systemPromptSha256 === sha(SYSTEM)
      && record.promptSha256 === sha(user);
  } catch {
    return false;
  }
}
const jobs = [];
for (const id of (only ? [only] : TASKS.map((t) => t.id))) {
  const task = TASKS.find((t) => t.id === id);
  if (!task) throw new Error(`unknown task ${id}`);
  for (const arm of ['control', 'treatment']) {
    jobs.push({ task, arm });
  }
}
// Interleave arms in a deterministic pseudo-random order so slow calls cannot
// cluster one arm at the end of the schedule.
jobs.sort((a, b) => sha(`${a.task.id}:${a.arm}`).localeCompare(sha(`${b.task.id}:${b.arm}`)));

async function postChat(body) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} (response body redacted)`);
  return JSON.parse(text);
}

async function callModel(task, arm) {
  const user = userPrompt(task, arm);
  const started = Date.now();
  const body = {
    model,
    temperature: 0,
    max_tokens: MAX_TOKENS,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: user },
    ],
  };
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const json = await postChat(body);
      const content = json.choices?.[0]?.message?.content ?? '';
      const outDir = path.join(ROOT, 'out', arm, task.id);
      fs.mkdirSync(outDir, { recursive: true });
      const record = {
        task: task.id,
        arm,
        model,
        cardSha256: sha(card),
        systemPromptSha256: sha(SYSTEM),
        promptSha256: sha(user),
        startedAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        attempts: attempt,
        maxTokens: MAX_TOKENS,
        usage: json.usage ?? null,
        finishReason: json.choices?.[0]?.finish_reason ?? null,
        content,
      };
      fs.writeFileSync(path.join(outDir, 'response.json'), JSON.stringify(record, null, 2) + '\n');
      return record;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw new Error(`${task.id}/${arm} failed: ${lastError?.message}`);
}

let next = 0;
const results = [];
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next];
    next += 1;
    const outPath = path.join(ROOT, 'out', job.arm, job.task.id, 'response.json');
    if (!force && hasValidCachedResponse(outPath, job.task, job.arm)) {
      results.push({ task: job.task.id, arm: job.arm, cached: true });
      continue;
    }
    const record = await callModel(job.task, job.arm);
    results.push({
      task: job.task.id,
      arm: job.arm,
      cached: false,
      durationMs: record.durationMs,
      usage: record.usage,
    });
    console.error(`done ${job.arm}/${job.task.id} ${record.durationMs}ms ${JSON.stringify(record.usage)}`);
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));
const finalResponses = [];
for (const task of TASKS) {
  for (const arm of ['control', 'treatment']) {
    const outPath = path.join(ROOT, 'out', arm, task.id, 'response.json');
    if (!fs.existsSync(outPath)) continue;
    const record = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    const cachedUser = userPrompt(task, arm);
    if (
      record.model !== model
      || record.cardSha256 !== sha(card)
      || record.systemPromptSha256 !== sha(SYSTEM)
      || record.promptSha256 !== sha(cachedUser)
    ) {
      throw new Error(`response metadata mismatch for ${arm}/${task.id}`);
    }
    if (record.finishReason !== 'stop' || !String(record.content ?? '').includes('<<<FILE:')) {
      throw new Error(`incomplete response for ${arm}/${task.id}`);
    }
    const maxTokens = record.maxTokens ?? 12000;
    finalResponses.push({
      task: task.id,
      arm,
      maxTokens,
      finishReason: record.finishReason,
      durationMs: record.durationMs,
      usage: record.usage ?? null,
      contentSha256: sha(record.content ?? ''),
    });
  }
}
if (finalResponses.length !== TASKS.length * 2) {
  throw new Error(`expected ${TASKS.length * 2} final responses, got ${finalResponses.length}`);
}
const archiveLines = [];
for (const task of TASKS) {
  for (const arm of ['control', 'treatment']) {
    const outPath = path.join(ROOT, 'out', arm, task.id, 'response.json');
    if (!fs.existsSync(outPath)) continue;
    const record = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    archiveLines.push(JSON.stringify({ arm, task: task.id, ...record }));
  }
}
fs.writeFileSync(path.join(ROOT, 'responses.jsonl'), archiveLines.join('\n') + '\n');
const maxTokensValues = Array.from(new Set(finalResponses.map((r) => r.maxTokens))).sort((a, b) => a - b);
const manifest = {
  createdBy: 'gate-rules-card large A/B',
  model,
  cardSha256: sha(card),
  cardBytes: Buffer.byteLength(card, 'utf8'),
  temperature: 0,
  lizardVersion,
  maxTokensValues,
  maxTokensNote: 'maxTokens is the recorded final-call cap per response.json; values differ when the protocol is rerun with a different --max-tokens.',
  systemPrompt: SYSTEM,
  taskPrompts: Object.fromEntries(TASKS.map((t) => [t.id, t.prompt])),
  schedule: jobs.map((j) => `${j.arm}/${j.task.id}`),
  completedAt: new Date().toISOString(),
  finalResponseCount: finalResponses.length,
  finalResponses,
};
fs.writeFileSync(path.join(ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`completed ${results.length} jobs`);
