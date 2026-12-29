import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TASKS } from './tasks.mjs';

const ROOT = process.env.AB_ROOT || '/tmp/ab-large';
const CONFIG_PATH = process.env.DELPHI_CONFIG || '/tmp/delphi-v1.json';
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

function hasValidCachedResponse(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record.finishReason === 'stop'
      && typeof record.content === 'string'
      && record.content.includes('<<<FILE:');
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

async function callModel(task, arm) {
  const user = arm === 'treatment'
    ? `# Project gate rules (xp-gate gate-rules --card)\n\n${card}\n\n${task.prompt}`
    : task.prompt;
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
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
      const json = JSON.parse(text);
      const content = json.choices?.[0]?.message?.content ?? '';
      const outDir = path.join(ROOT, 'out', arm, task.id);
      fs.mkdirSync(outDir, { recursive: true });
      const record = {
        task: task.id,
        arm,
        model,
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
    if (!force && hasValidCachedResponse(outPath)) {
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
const maxTokensValues = Array.from(new Set(finalResponses.map((r) => r.maxTokens))).sort((a, b) => a - b);
const manifest = {
  createdBy: 'gate-rules-card large A/B',
  model,
  config: CONFIG_PATH,
  cardSha256: sha(card),
  cardBytes: Buffer.byteLength(card, 'utf8'),
  temperature: 0,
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
