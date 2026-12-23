/** CLI helpers + log rotation for the audit module (split to keep exports ≤10). */
import { existsSync, statSync, renameSync, writeFileSync } from 'node:fs';
import { MAX_PLAUSIBLE_DURATION_MS } from './gate-audit-constants.js';
export { MAX_PLAUSIBLE_DURATION_MS } from './gate-audit-constants.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVES = 3;

export const AUDIT_ANOMALY_SINCE = '2026-10-30T00:00:00.000Z';

/**
 * Rotate the audit log if it exceeds MAX_FILE_BYTES.
 * Renames current file to .1, shifts existing archives.
 * Keeps at most MAX_ARCHIVES archived files.
 */
function shouldRotate(logPath: string): boolean {
  if (!existsSync(logPath)) return false;
  try {
    return statSync(logPath).size >= MAX_FILE_BYTES;
  } catch {
    return false;
  }
}

function shiftOldArchives(logPath: string): void {
  for (let i = MAX_ARCHIVES; i >= 2; i--) {
    const from = `${logPath}.${i - 1}`;
    const to = `${logPath}.${i}`;
    if (existsSync(from)) {
      try { renameSync(from, to); } catch { /* skip */ }
    }
  }
}

function archiveCurrent(logPath: string): void {
  const first = `${logPath}.1`;
  if (existsSync(first)) {
    try { renameSync(first, `${logPath}.2`); } catch { /* skip */ }
  }
  try {
    renameSync(logPath, first);
  } catch {
    try { writeFileSync(logPath, '', 'utf8'); } catch { /* skip */ }
  }
}

export function rotateIfNeeded(logPath: string): void {
  if (!shouldRotate(logPath)) return;
  shiftOldArchives(logPath);
  archiveCurrent(logPath);
}


export function parseCliOptions(args: string[]): Record<string, string> {
  const opts: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--') && i + 1 < args.length) {
      opts[args[i].slice(2)] = args[i + 1];
      i++;
    }
  }
  return opts;
}

export function getCommitHash(): string {
  try {
    const { execSync } = require('child_process');
    return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Which commit a gate entry belongs to.
 *
 * Pre-commit fires BEFORE the commit object exists, so `git rev-parse HEAD`
 * there returns the PARENT. If the hook let that stand, every gate entry would
 * be filed under the previous commit — the newest commit would look like it
 * "ran no gates", and any per-commit battery analysis silently mixes one
 * commit's timings into another's. An explicit `--commit-hash` (from a caller
 * that knows the subject, e.g. post-commit) always wins; otherwise HEAD is the
 * subject (push/manual) and the resolver is used.
 *
 * `headResolver` is injectable so the precedence can be tested without a repo.
 */
export function resolveCommitHash(
  opts: Record<string, string>,
  headResolver: () => string = getCommitHash,
): string {
  const explicit = (opts['commit-hash'] || '').trim();
  if (explicit) return explicit;
  return headResolver();
}

// ── Duration sanity (last line of defence) ───────────────────────────────────
// The shell side sanitizes start_ms before computing the delta
// (githooks/lib/audit-sanitize.sh, REQ-B). This is the writer-side backstop:
// if any caller path ever hands us a duration that is provably not a real
// gate runtime, refuse to persist it as a number. An epoch-sized value (the
// old bug produced `end - 0 = now`, ~1.7e12) or anything absurdly large would
// otherwise poison every average and p90 downstream and looks exactly like a
// "78-hour gate". Precision matters less than honesty: a rejected duration is
// null with a reason, never a fabricated number.

export function sanitizeDurationMs(
  raw: number | null,
): { duration_ms: number | null; duration_reason?: 'poisoned_start_ms' } {
  if (raw === null) return { duration_ms: null };
  if (!Number.isFinite(raw) || raw < 0 || raw > MAX_PLAUSIBLE_DURATION_MS) {
    // >6h or negative can only come from a poisoned start_ms (epoch-sized
    // value, unit error) — mark it, don't guess a number.
    return { duration_ms: null, duration_reason: 'poisoned_start_ms' };
  }
  return { duration_ms: raw };
}
