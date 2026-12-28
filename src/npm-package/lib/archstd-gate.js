'use strict';
/**
 * archstd gate handler — runs the architecture-standard check on a
 * repository (or a configuration repo) and maps its exit code to a verdict.
 *
 *   archstd-check exit 0 = PASS            -> gate pass (0)
 *   archstd-check exit 1 = FAIL            -> gate fail (1)
 *   archstd-check exit 2 = INCOMPLETE      -> gate fail (1, fail-closed: a check
 *                                             that could not complete is not a pass)
 *   archstd-check exit 3 = NOT_APPLICABLE  -> gate fail (1)
 *
 * Optional environment (used by CI evidence collection):
 *   ARCHSTD_OUT_DIR    write archstd-check.json to this directory
 *   ARCHSTD_STAGE      P0|P1|P2 (default P0)
 *   ARCHSTD_REPO_JSON  when set, also write a single-line machine-readable verdict
 *                      JSON (rule counts + evidence path) to this file
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

/** Locate archstd-check CLI: repo-local first, then the arch-standard checkout. */
function resolveArchstdCli(targetPath) {
  // Only repo-local candidates: a developer-home absolute path would make the
  // shipped gate execute machine-local code (code-walkthrough TC-01/SEC-01).
  // An explicit ARCHSTD_CLI selects a trusted CLI; the executed path is logged.
  const candidates = [];
  if (process.env.ARCHSTD_CLI) candidates.push(process.env.ARCHSTD_CLI);
  candidates.push(
    path.join(targetPath, 'tool', 'bin', 'archstd-check.js'),
    path.join(path.dirname(targetPath), 'arch-standard', 'tool', 'bin', 'archstd-check.js'),
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function buildArgs(cli, targetPath, env) {
  const args = [cli, targetPath, '--quiet'];
  const stage = env.ARCHSTD_STAGE || 'P0';
  args.push('--stage', stage);
  if (env.ARCHSTD_OUT_DIR) args.push('--out', env.ARCHSTD_OUT_DIR);
  return args;
}

function writeRepoJson(resultJson, env) {
  if (!env.ARCHSTD_REPO_JSON || !resultJson) return;
  try {
    fs.mkdirSync(path.dirname(env.ARCHSTD_REPO_JSON), { recursive: true });
    fs.writeFileSync(env.ARCHSTD_REPO_JSON, JSON.stringify(resultJson, null, 1) + '\n');
  } catch {
    // evidence write is best-effort; the gate verdict above is authoritative
  }
}

function run(targetPath) {
  const target = targetPath || process.cwd();
  const cli = resolveArchstdCli(target);
  if (!cli) {
    console.log('⏭️  SKIPPED - archstd: archstd-check CLI not found (checked repo-local tool/ and arch-standard/tool/)');
    return 'NOT_RUN';
  }
  const env = process.env;
  console.log('archstd CLI: ' + cli);
  const result = spawnSync(process.execPath, buildArgs(cli, target, env), {
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let parsed = null;
  const jsonPath = env.ARCHSTD_OUT_DIR ? path.join(env.ARCHSTD_OUT_DIR, 'archstd-check.json') : null;
  if (jsonPath && fs.existsSync(jsonPath)) {
    try {
      parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch {
      parsed = null;
    }
  }
  if (parsed) {
    writeRepoJson(
      {
        exit_code: result.status === null ? 2 : result.status,
        stage: parsed.stage,
        verdict: parsed.verdict,
        level: parsed.level,
        summary: parsed.summary,
        findings: (parsed.findings || [])
          .filter((f) => f.status !== 'pass')
          .map((f) => ({
            rule_id: f.rule_id,
            status: f.status,
            severity: f.severity,
            blocking: !!f.blocking,
            evidence: f.evidence,
          })),
      },
      env
    );
  }
  if (result.status === 0) return 0;
  const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-5).join('\n');
  if (detail) console.log('archstd-check output:\n' + detail);
  return 1;
}

module.exports = { run, resolveArchstdCli, buildArgs };
