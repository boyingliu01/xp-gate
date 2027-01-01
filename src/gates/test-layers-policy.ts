/**
 * Policy-level helpers for the minimal `test-layers --gate --block` mode:
 * strategy reading, waivers, and mutation sampling linkage.
 *
 * Kept out of test-layers-gate.ts to stay under the 1050-line large-file limit
 * and free of import cycles (this module imports no gate/test-layers modules).
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'node:module';
import { load as loadYaml } from 'js-yaml';

const requireFromHere = createRequire(import.meta.url);
const { isGlobMatch } = requireFromHere('../mutation/glob-match.cjs') as {
  isGlobMatch: (file: string, patterns: string[]) => boolean;
};

const POLICY_READ_LIMIT = 2 * 1024 * 1024;
const BLOCK_DETAIL_LIMIT = 200;
const BLOCK_MAX_PATH_LENGTH = 4096;
const BLOCK_MAX_WAIVERS = 100;

export type BlockFindingKind =
  | 'unpaired_source'
  | 'reflection_only'
  | 'layer_threshold'
  | 'mutation_shared_helper'
  | 'scope_mismatch'
  | 'e2e_missing'
  | 'e2e_failed';

export interface BlockFinding {
  kind: BlockFindingKind;
  path: string;
  layer?: string;
  attributed_changed_files: string[];
  detail: string;
}

export interface BlockWaiver {
  id: string;
  kind: BlockFindingKind;
  path?: string;
  layer?: string;
  reason: string;
  approver?: string;
  expires?: string;
}

export interface BlockWaiverNotApplied extends BlockWaiver {
  not_applied_reason: 'expired';
}

const BLOCK_WAIVER_KINDS = new Set<BlockFindingKind>([
  'unpaired_source',
  'reflection_only',
  'layer_threshold',
  'mutation_shared_helper',
  'scope_mismatch',
  'e2e_missing',
  'e2e_failed',
]);

export function normalizeBlockPath(raw: string, label: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  const invalid = normalized.length === 0
    || normalized.length > BLOCK_MAX_PATH_LENGTH
    || /[\x00-\x1f\x7f]/.test(normalized)
    || normalized.startsWith('/')
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').includes('..');
  if (invalid) throw new Error(`${label}: invalid path`);
  return normalized;
}

function readPolicyText(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > POLICY_READ_LIMIT) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function parseBlockStrategyText(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  let loaded: unknown;
  try {
    loaded = loadYaml(raw);
  } catch {
    throw new Error('invalid test-strategy.yml: malformed YAML');
  }
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
    throw new Error('invalid test-strategy.yml: expected mapping');
  }
  return loaded as Record<string, unknown>;
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function requireWaiverString(
  entry: Record<string, unknown>,
  key: string,
  index: number,
  maxLength: number,
): string {
  const value = entry[key];
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`invalid waiver at index ${index}: ${key}`);
  }
  return value;
}

function optionalWaiverString(
  entry: Record<string, unknown>,
  key: string,
  index: number,
  maxLength: number,
): string | undefined {
  if (entry[key] === undefined) return undefined;
  return requireWaiverString(entry, key, index, maxLength);
}

function waiverTarget(
  entry: Record<string, unknown>,
  kind: BlockFindingKind,
  index: number,
): { path?: string; layer?: string } {
  if (kind === 'layer_threshold' || kind === 'scope_mismatch') {
    return { layer: requireWaiverString(entry, 'layer', index, 64) };
  }
  return { path: normalizeBlockPath(requireWaiverString(entry, 'path', index, 4096), `waiver at index ${index} path`) };
}

function normalizeBlockWaiver(raw: unknown, index: number, seen: Set<string>): BlockWaiver {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`invalid waiver at index ${index}: expected object`);
  }
  const entry = raw as Record<string, unknown>;
  const id = requireWaiverString(entry, 'id', index, 64);
  if (seen.has(id)) throw new Error(`invalid waiver at index ${index}: duplicate id`);
  seen.add(id);
  const kind = requireWaiverString(entry, 'kind', index, 64);
  if (!BLOCK_WAIVER_KINDS.has(kind as BlockFindingKind)) {
    throw new Error(`invalid waiver at index ${index}: kind`);
  }
  const reason = requireWaiverString(entry, 'reason', index, 200);
  const target = waiverTarget(entry, kind as BlockFindingKind, index);
  const approver = optionalWaiverString(entry, 'approver', index, 200);
  const expires = optionalWaiverString(entry, 'expires', index, 10);
  if (expires !== undefined && !isIsoDate(expires)) {
    throw new Error(`invalid waiver at index ${index}: expires`);
  }
  return {
    id,
    kind: kind as BlockFindingKind,
    ...target,
    reason,
    ...(approver ? { approver } : {}),
    ...(expires ? { expires } : {}),
  };
}

export function parseBlockWaivers(strategy: Record<string, unknown> | null): BlockWaiver[] {
  const raw = strategy?.waivers;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('invalid waivers: expected array');
  if (raw.length > BLOCK_MAX_WAIVERS) throw new Error('report limit exceeded: waivers');
  const seen = new Set<string>();
  return raw.map((entry, index) => normalizeBlockWaiver(entry, index, seen));
}

function waiverMatches(waiver: BlockWaiver, finding: BlockFinding): boolean {
  if (waiver.kind !== finding.kind) return false;
  if (waiver.kind === 'layer_threshold' || waiver.kind === 'scope_mismatch') {
    return waiver.layer === finding.layer;
  }
  return waiver.path === finding.path;
}

export interface WaiverResult {
  findings: BlockFinding[];
  waivers_hit: BlockWaiver[];
  waivers_not_applied: BlockWaiverNotApplied[];
  waivers_deferred: BlockWaiver[];
}

export function applyBlockWaivers(
  findings: BlockFinding[],
  waivers: BlockWaiver[],
  strategyChanged: boolean,
  today: string,
): WaiverResult {
  if (strategyChanged) {
    return { findings, waivers_hit: [], waivers_not_applied: [], waivers_deferred: [...waivers] };
  }
  const remaining: BlockFinding[] = [];
  const hit: BlockWaiver[] = [];
  const notApplied: BlockWaiverNotApplied[] = [];
  for (const finding of findings) {
    const matches = waivers.filter((waiver) => waiverMatches(waiver, finding));
    const active = matches.find((waiver) => !(waiver.expires && waiver.expires < today));
    if (active) {
      hit.push({ ...active });
      continue;
    }
    for (const expired of matches) {
      notApplied.push({ ...expired, not_applied_reason: 'expired' });
    }
    remaining.push(finding);
  }
  return { findings: remaining, waivers_hit: hit, waivers_not_applied: notApplied, waivers_deferred: [] };
}

interface MutationPolicy {
  shared_helpers: string[];
  min_killed: number;
}

function mutationSharedHelpers(config: Record<string, unknown>): string[] {
  const helpers = config.shared_helpers;
  if (!Array.isArray(helpers)) throw new Error('invalid mutation policy: shared_helpers');
  for (const helper of helpers) {
    if (typeof helper !== 'string' || helper.length === 0) {
      throw new Error('invalid mutation policy: shared_helpers');
    }
  }
  return helpers as string[];
}

function mutationMinKilled(config: Record<string, unknown>): number {
  const minKilled = config.min_killed;
  if (minKilled === undefined) return 1;
  if (typeof minKilled !== 'number' || !Number.isInteger(minKilled) || minKilled < 1) {
    throw new Error('invalid mutation policy: min_killed');
  }
  return minKilled;
}

function mutationPolicyOf(strategy: Record<string, unknown> | null): MutationPolicy | null {
  const raw = strategy?.mutation;
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid mutation policy');
  const config = raw as Record<string, unknown>;
  return { shared_helpers: mutationSharedHelpers(config), min_killed: mutationMinKilled(config) };
}

interface MutationEvidenceState {
  exists: boolean;
  files?: Record<string, unknown>;
}

function readMutationEvidence(evidencePath: string): MutationEvidenceState {
  const raw = readPolicyText(evidencePath);
  if (raw === null) return { exists: false };
  try {
    const parsed = JSON.parse(raw) as { files?: unknown };
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
      return { exists: true, files: parsed.files as Record<string, unknown> };
    }
  } catch { /* malformed evidence */ }
  return { exists: true };
}

function mutationKilledOf(files: Record<string, unknown> | undefined, file: string): number | null {
  if (!files || !Object.prototype.hasOwnProperty.call(files, file)) return null;
  const entry = files[file];
  if (!entry || typeof entry !== 'object') return null;
  const killed = (entry as Record<string, unknown>).killed;
  return typeof killed === 'number' && Number.isInteger(killed) && killed >= 0 ? killed : null;
}

export function buildMutationFindings(
  root: string,
  strategy: Record<string, unknown> | null,
  changedFiles: string[],
  evidencePath?: string,
): BlockFinding[] {
  const policy = mutationPolicyOf(strategy);
  if (!policy) return [];
  const evidence = readMutationEvidence(evidencePath ?? path.join(root, '.xp-gate', 'mutation-evidence.json'));
  const findings: BlockFinding[] = [];
  for (const file of changedFiles) {
    if (!isGlobMatch(file, policy.shared_helpers) || !fs.existsSync(path.join(root, file))) continue;
    const killed = mutationKilledOf(evidence.files, file);
    if (killed === null) {
      const detail = !evidence.exists
        ? 'mutation evidence missing'
        : (evidence.files ? `mutation evidence missing for ${file}` : 'mutation evidence invalid');
      findings.push({
        kind: 'mutation_shared_helper',
        path: file,
        attributed_changed_files: [file],
        detail: detail.slice(0, BLOCK_DETAIL_LIMIT),
      });
      continue;
    }
    if (killed < policy.min_killed) {
      findings.push({
        kind: 'mutation_shared_helper',
        path: file,
        attributed_changed_files: [file],
        detail: `mutants killed ${killed} < ${policy.min_killed}`,
      });
    }
  }
  return findings;
}
