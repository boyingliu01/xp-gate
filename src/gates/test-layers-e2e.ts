/**
 * Test-layers E2E release gate helpers (#1182).
 *
 * Kept out of test-layers-gate.ts so that module stays below the 1050-line
 * large-file limit and its export count stays bounded.
 */
import { spawnSync } from 'node:child_process';
import type { BlockFinding } from './test-layers-policy';

export interface BlockE2eEvidence {
  requested: boolean;
  declared: boolean;
  not_applicable: boolean;
  command: string[] | null;
  executed: boolean;
  exit_code: number | null;
  duration_ms: number | null;
  output_tail: string;
}

export interface GateE2eDeclaration {
  declared: boolean;
  not_applicable: boolean;
  command: string[] | null;
  executed: false;
}

const E2E_OUTPUT_TAIL_LIMIT = 1000;
const E2E_DEFAULT_TIMEOUT_MS = 300000;
const E2E_DETAIL_LIMIT = 200;

/** e2e declaration state read from the strategy object (measurement never executes). */
export function e2eDeclaration(strategy: Record<string, unknown> | null): GateE2eDeclaration {
  const e2eCfg = (strategy?.e2e && typeof strategy.e2e === 'object' ? strategy.e2e : {}) as { command?: unknown; not_applicable?: boolean };
  const command = Array.isArray(e2eCfg.command) ? e2eCfg.command as string[] : null;
  return {
    declared: Boolean(command || e2eCfg.not_applicable !== undefined),
    not_applicable: Boolean(e2eCfg.not_applicable),
    command,
    executed: false,
  };
}

export function emptyE2eEvidence(requested: boolean): BlockE2eEvidence {
  return {
    requested,
    declared: false,
    not_applicable: false,
    command: null,
    executed: false,
    exit_code: null,
    duration_ms: null,
    output_tail: '',
  };
}

function e2eTimeoutMs(): number {
  const raw = Number(process.env.XP_GATE_E2E_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : E2E_DEFAULT_TIMEOUT_MS;
}

/** True when the strategy's e2e.command is a non-empty argv array of strings. */
function validE2eCommand(command: unknown): command is string[] {
  return Array.isArray(command)
    && command.length > 0
    && command.every((part) => typeof part === 'string' && part.length > 0);
}

/** null on success, otherwise a short reason for the E2E command failure. */
function e2eFailureReason(result: { error?: Error; status: number | null }): string | null {
  if (result.error) return result.error.message;
  if (result.status !== 0) return `exit ${String(result.status)}`;
  return null;
}

function e2eFinding(kind: 'e2e_missing' | 'e2e_failed', detail: string): BlockFinding {
  return {
    kind,
    path: '.xp-gate/test-strategy.yml',
    attributed_changed_files: [],
    detail: detail.slice(0, E2E_DETAIL_LIMIT),
  };
}

/** #1182: opt-in E2E command gate (--e2e) with fail-closed missing/failed evidence. */
export function e2eBlockGate(
  root: string,
  strategy: Record<string, unknown> | null,
  requested: boolean,
): { evidence: BlockE2eEvidence; findings: BlockFinding[] } {
  const evidence = emptyE2eEvidence(requested);
  if (!requested) return { evidence, findings: [] };
  const decl = e2eDeclaration(strategy);
  evidence.declared = decl.declared;
  evidence.not_applicable = decl.not_applicable;
  evidence.command = decl.command;
  if (decl.not_applicable) return { evidence, findings: [] };
  if (!validE2eCommand(decl.command)) {
    return { evidence, findings: [e2eFinding('e2e_missing', 'e2e command not declared')] };
  }
  const started = Date.now();
  let result;
  try {
    result = spawnSync(decl.command[0], decl.command.slice(1), {
      cwd: root,
      encoding: 'utf8',
      timeout: e2eTimeoutMs(),
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    evidence.executed = true;
    evidence.duration_ms = Date.now() - started;
    evidence.output_tail = (error instanceof Error ? error.message : String(error)).slice(-E2E_OUTPUT_TAIL_LIMIT);
    return { evidence, findings: [e2eFinding('e2e_failed', `e2e command failed: ${evidence.output_tail}`)] };
  }
  evidence.executed = true;
  evidence.exit_code = typeof result.status === 'number' ? result.status : null;
  evidence.duration_ms = Date.now() - started;
  evidence.output_tail = `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-E2E_OUTPUT_TAIL_LIMIT);
  const failure = e2eFailureReason(result);
  if (failure) {
    return { evidence, findings: [e2eFinding('e2e_failed', `e2e command failed: ${failure}`)] };
  }
  return { evidence, findings: [] };
}
