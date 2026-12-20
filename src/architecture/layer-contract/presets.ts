/**
 * ARCH-04 (#691) — layer-direction rules R01 / R04 / R19 as layer-contract
 * presets. Per the design docs these rules are expressed as reusable layer
 * configs consumed by the #690 generate/check machinery, not a separate
 * detection backend. The pure evaluator here validates preset semantics
 * (variant testing) and gives a deterministic report for each rule.
 *
 * ENFORCEMENT BOUNDARY: R01/R04/R19 originate from ArchUnit (Java). The #690
 * generators emit native configs for TS (dependency-cruiser) and Python
 * (import-linter); neither parses Java. Java enforcement is therefore via this
 * pure evaluator (fed source + imports by a caller), and the generated config
 * artifact enforces the layer-direction subset on TS. Full Java enforcement in
 * the CLI arrives with ARCH-05's ArchUnit test skeleton. This is a deliberate
 * scope, not a gap — see spec AC-691-03/06.
 *
 * R01 direction (source doc 3.1): Interface → Application → Domain ← Infrastructure.
 * Infrastructure→Domain is LEGAL; Domain→Infrastructure is ILLEGAL.
 *
 * @module presets
 * @covers AC-691-01..06
 */

export interface Violation {
  file: string;
  line: number;
  type: string;
  severity: 'error' | 'warning';
}

export interface LayerPreset {
  id: string;
  name: string;
  description: string;
  severity: 'error' | 'warning';
  /** default enabled state; per-run override passed to evaluatePreset (AC-4) */
  enabled: boolean;
  /** layer name → ordered contiguous path-segment patterns (most-specific, then earliest wins) */
  layers: Record<string, string[]>;
  /** allowed directed layer edges [from, to] */
  allowed: Array<[string, string]>;
  /** only these source layers are checked (scopes R04 to application) */
  sourceLayers?: string[];
  /** external import prefixes treated as legal (R19 framework whitelist) */
  allowedImports?: string[];
  /** 'whitelist' = only allowedImports/allowed-layer targets legal; 'all' = external always legal */
  externalImports: 'all' | 'whitelist';
}

/** R01: strict four-layer direction. */
export const R01_PRESET: LayerPreset = {
  id: 'arch.r01',
  name: 'Four-layer dependency direction (R01)',
  description: 'Interface → Application → Domain ← Infrastructure; only these directed edges are legal.',
  severity: 'error',
  enabled: true,
  layers: {
    interface: ['interface', 'api'],
    application: ['application'],
    domain: ['domain'],
    infrastructure: ['infrastructure', 'infra'],
  },
  allowed: [
    ['interface', 'application'],
    ['interface', 'domain'],
    ['application', 'domain'],
    ['infrastructure', 'domain'],
  ],
  externalImports: 'all',
};

/** R04: Application must not import Infrastructure concrete classes (scoped to application source). */
export const R04_PRESET: LayerPreset = {
  id: 'arch.r04',
  name: 'Application must not depend on Infrastructure (R04)',
  description: 'Application may import Domain (e.g. Repository interfaces) but not Infrastructure implementations.',
  severity: 'error',
  enabled: true,
  layers: {
    application: ['application'],
    domain: ['domain'],
    infrastructure: ['infrastructure', 'infra'],
  },
  allowed: [
    ['application', 'domain'],
    ['infrastructure', 'domain'],
  ],
  sourceLayers: ['application'],
  externalImports: 'all',
};

/** R19: application/service may depend only on Domain + approved frameworks. */
export const R19_PRESET: LayerPreset = {
  id: 'arch.r19',
  name: 'Application service dependency allowlist (R19)',
  description: 'application/service may import Domain, java.*, org.slf4j, Spring transaction/stereotype only.',
  severity: 'error',
  enabled: true,
  layers: {
    'application/service': ['application/service'],
    domain: ['domain'],
  },
  allowed: [['application/service', 'domain']],
  sourceLayers: ['application/service'],
  allowedImports: [
    'java.',
    'javax.',
    'jakarta.',
    'org.slf4j.',
    'org.springframework.transaction.',
    'org.springframework.stereotype.',
  ],
  externalImports: 'whitelist',
};

export const ALL_PRESETS: LayerPreset[] = [R01_PRESET, R04_PRESET, R19_PRESET];

/** Path segments of a file/import, normalizing slashes and dots. */
function segmentsOf(path: string): string[] {
  return path.replace(/\\/g, '/').split(/[/.]/).filter(Boolean);
}

/** Resolve the most-specific layer: longest contiguous pattern, earliest position on tie. */
interface LayerHit {
  layer: string;
  len: number;
  pos: number;
}

/** First position where `pattern` matches inside `segs`, or null (pure). */
function matchingHit(layer: string, pattern: string, segs: string[]): LayerHit | null {
  const parts = segmentsOf(pattern);
  for (let i = 0; i + parts.length <= segs.length; i++) {
    if (parts.every((p, j) => segs[i + j] === p)) {
      return { layer, len: parts.length, pos: i }; // first occurrence is enough
    }
  }
  return null;
}

/** Collect all layer hits for a file's segments (pure). */
function collectHits(preset: LayerPreset, segs: string[]): LayerHit[] {
  const hits: LayerHit[] = [];
  for (const [layer, patterns] of Object.entries(preset.layers)) {
    for (const pattern of patterns) {
      const hit = matchingHit(layer, pattern, segs);
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

export function layerOf(file: string, preset: LayerPreset): string | null {
  const hits = collectHits(preset, segmentsOf(file));
  if (hits.length === 0) return null;
  hits.sort((a, b) => (b.len - a.len) || (a.pos - b.pos));
  return hits[0].layer;
}

/** Whether an import is an allowed external/framework prefix. */
function isAllowedExternal(imp: string, preset: LayerPreset): boolean {
  if (!preset.allowedImports) return false;
  return preset.allowedImports.some((prefix) => imp.startsWith(prefix));
}

/** Short rule label for a preset (pure). */
function violationType(preset: LayerPreset): string {
  return preset.id === 'arch.r01' ? 'R01' : preset.id === 'arch.r04' ? 'R04' : 'R19';
}

/** Whether a from->to layer pair is allowed by the preset (pure). */
function isAllowedDependency(preset: LayerPreset, from: string, to: string): boolean {
  return preset.allowed.some(([a, b]) => a === from && b === to);
}

/** Verdict for an import whose target layer is absent or the same as source. */
function sameLayerViolation(
  preset: LayerPreset,
  sourceFile: string,
  type: string,
  to: string | null,
): Violation | null {
  return preset.externalImports === 'whitelist' && !to
    ? { file: sourceFile, line: 0, type, severity: preset.severity }
    : null;
}

/** The violation one import produces, or null when it is legal (pure). */
function violationForImport(
  preset: LayerPreset,
  sourceFile: string,
  type: string,
  from: string,
  imp: string,
): Violation | null {
  if (isAllowedExternal(imp, preset)) return null;
  const to = layerOf(imp, preset);
  if (!to || to === from) return sameLayerViolation(preset, sourceFile, type, to);
  return isAllowedDependency(preset, from, to)
    ? null
    : { file: sourceFile, line: 0, type, severity: preset.severity };
}

/** The source layer to evaluate, or null when this preset skips the file. */
function sourceLayerOf(preset: LayerPreset, sourceFile: string, enabled: boolean): string | null {
  if (!enabled) return null;
  const from = layerOf(sourceFile, preset);
  if (!from) return null;
  return preset.sourceLayers && !preset.sourceLayers.includes(from) ? null : from;
}

/** Evaluate one source file's imports against a preset. Pure. `enabled` is per-run (AC-4). */
export function evaluatePreset(
  preset: LayerPreset,
  sourceFile: string,
  imports: string[],
  enabled: boolean = preset.enabled,
): Violation[] {
  const from = sourceLayerOf(preset, sourceFile, enabled);
  if (!from) return [];
  const type = violationType(preset);
  const violations: Violation[] = [];
  for (const imp of imports) {
    const violation = violationForImport(preset, sourceFile, type, from, imp);
    if (violation) violations.push(violation);
  }
  return violations;
}

/** Per-rule report shape (AC-4). */
export function presetReport(preset: LayerPreset, sourceFile: string, imports: string[], enabled?: boolean) {
  return { rule: preset.id, name: preset.name, enabled: enabled ?? preset.enabled, violations: evaluatePreset(preset, sourceFile, imports, enabled) };
}

/**
 * Convert a preset into a #690-compatible layer-contract YAML document. This is
 * the production bridge: presets are not a separate detector; they feed the
 * #690 generate/check machinery (AR-03/TC-02/FC-02). R19's external-import
 * whitelist is carried in a `forbidden_imports` extension the evaluator uses.
 * @returns YAML string parseable by #690's parseContract
 */
export function presetToContractYaml(preset: LayerPreset): string {
  const lines: string[] = ['version: 1', 'layers:'];
  for (const [layer, patterns] of Object.entries(preset.layers)) {
    lines.push(`  ${layer}: [${patterns.map((p) => `'**/${p}/**'`).join(', ')}]`);
  }
  lines.push('allowed_dependencies:');
  for (const [from, to] of preset.allowed) lines.push(`  - [${from}, ${to}]`);
  lines.push(`severity: ${preset.severity}`);
  lines.push('languages: [typescript, python]');
  lines.push('python_root_package: generated');
  if (preset.sourceLayers) {
    lines.push(`source_layers: [${preset.sourceLayers.map((l) => `'${l}'`).join(', ')}]`);
  }
  if (preset.allowedImports) {
    lines.push(`allowed_imports: [${preset.allowedImports.map((p) => `'${p}'`).join(', ')}]`);
  }
  return lines.join('\n') + '\n';
}
