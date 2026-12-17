import { readFileSync } from 'fs';
import type { CheckResult } from './types';

const sharedTscFindingLines = (findings: unknown[]): string[] =>
  findings.slice(0, 10).map((f) => (f && typeof f === 'object' && 'message' in f ? String((f as { message?: unknown }).message) : ''));

const formatSharedTscFailure = (parsed: { detail?: string; findings?: unknown[] }): CheckResult => {
  const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const lines = sharedTscFindingLines(findings);
  const detail = parsed.detail || 'TypeScript compilation failed';
  return { status: 'fail', message: lines.length ? `${detail}\n${lines.join('\n')}` : detail, durationMs: 0 };
};

const mapSharedTscResult = (parsed: { status?: string; detail?: string; findings?: unknown[] }): CheckResult | null => {
  if (parsed.status === 'clean') {
    return { status: 'pass', message: parsed.detail || 'TypeScript compilation successful (shared run result)', durationMs: 0 };
  }
  if (parsed.status === 'findings') return formatSharedTscFailure(parsed);
  return null;
};

/** Reuse the orchestrator's tsc result when present; null means compile directly. */
export const readSharedTscResult = (): CheckResult | null => {
  const file = process.env.XP_GATE_TSC_RESULT;
  if (!file) return null;
  try {
    return mapSharedTscResult(JSON.parse(readFileSync(file, 'utf8')) as { status?: string; detail?: string; findings?: unknown[] });
  } catch {
    return null;
  }
};
