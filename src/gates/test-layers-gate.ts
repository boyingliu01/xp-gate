/**
 * Test Layer Gate Report — the P1 measurement report behind `xp-gate test-layers --gate`.
 *
 * Extracted from test-layers.ts to keep that module under the repository's
 * large-file threshold (1050 lines, .principlesrc clean-code.large-file).
 *
 * Measurement only: verdict is always INFO and exit code always 0. Blocking
 * policy belongs to the consumer (quality-hub, DR-007), never this report.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { load as loadYaml } from 'js-yaml';
import * as testLayers from './test-layers';
import { isTestFile } from './test-layers';

/** Access a test-layers helper lazily: the two modules import each other. */
function internals() {
  return testLayers.testLayersInternals;
}

interface GateLayerCount {
  test_files: number;
  test_cases: number;
  min_percent: number;
  percent: number | null;
  below_threshold: boolean;
}

interface GateReflectionFile {
  path: string;
  sha256: string;
  in_baseline: boolean;
}

export interface GateReport {
  schema_version: '1.0';
  verdict: 'INFO';
  exit_code: 0;
  generated_at: string;
  head_commit: string | null;
  changed_files_basis: string;
  changed_files: string[];
  layers: { unit: GateLayerCount; integration: GateLayerCount; e2e: GateLayerCount };
  pairing: { paired: number; needed: number; rate: number; unpaired: string[]; out_of_scope: string[] };
  legacy: { reflection_only: GateReflectionFile[]; shared_helpers: GateReflectionFile[] };
  scope: { declared_layers: string[]; coverage_include: string[]; mismatch: string[] };
  waivers: string[];
  e2e: { declared: boolean; not_applicable: boolean; command: string[] | null; executed: false };
  checks: Array<{ id: string; status: 'INFO'; message: string }>;
  messages: string[];
}

/** Test file conventions that mark a layer, by filename suffix or directory segment. */
function gateLayerOf(filePath: string): 'unit' | 'integration' | 'e2e' {
  // Single rule table: delegate to classifyTestLayer (console path) so both
  // reports classify a file into the same layer.
  const layer = internals().classifyTestLayer(filePath);
  return layer === 'unknown' ? 'unit' : layer;
}

/** Every file under `dir`, relative forward-slash paths. */
function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of internals().readDirectoryEntries(dir)) {
    if (internals().isSkippedDirectory(entry)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

function isTestLike(filePath: string): boolean {
  // isTestFile is the single source of test-file conventions; the extra PHP
  // convention mirrors the PHP pairing entry (foo_test.php / test_foo.php).
  return isTestFile(filePath) || /(?:(?:^|\/)test_[^/]+\.php$|_test\.php$)/.test(filePath.replace(/\\/g, '/'));
}

/** Max bytes read from any single candidate file (avoid FIFO/huge-file stalls). */
const GATE_READ_LIMIT = 2 * 1024 * 1024;

/** Read a candidate file safely: regular file, not a symlink, bounded size. */
function readBounded(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > GATE_READ_LIMIT) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Count `it(`/`test(` occurrences as a cheap case-count signal. */
function countCases(content: string): number {
  return (content.match(/\b(?:it|test)\s*\(/g) || []).length;
}

/** Read .xp-gate/test-strategy.yml, tolerating absence and malformed input. */
function readTestStrategy(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, '.xp-gate', 'test-strategy.yml');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = readBounded(file);
    if (raw === null) return null;
    const loaded = loadYaml(raw);
    return loaded && typeof loaded === 'object' ? loaded as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Files matching the reflection-only marker, per language adapter. */
const REFLECTION_MARKERS = /ReflectionMethod|ReflectionProperty|invokeMethod|setAccessible|Reflect\.apply/;

/**
 * The P1 measurement report for `xp-gate test-layers --gate`.
 *
 * Measurement only: verdict is always INFO and exit code always 0. Blocking
 * policy belongs to the consumer (quality-hub, DR-007), never this report.
 */
/** Layer counts for one layer key. */
function gateLayerCounts(files: string[], dir: string, layer: 'unit' | 'integration' | 'e2e'): GateLayerCount {
  const layerFiles = files.filter(f => gateLayerOf(f) === layer);
  let cases = 0;
  for (const f of layerFiles) {
    const content = readBounded(path.join(dir, f));
    if (content !== null) cases += countCases(content);
  }
  return { test_files: layerFiles.length, test_cases: cases, min_percent: 0, percent: null, below_threshold: false };
}

/** Declared layer keys from the parsed strategy object. */
function declaredLayerKeys(strategy: Record<string, unknown> | null): string[] {
  if (!strategy || !strategy.layers || typeof strategy.layers !== 'object') return [];
  return Object.keys(strategy.layers as Record<string, unknown>);
}

/** coverage.include values from the parsed strategy object. */
function coverageIncludeOf(strategy: Record<string, unknown> | null): string[] {
  const coverage = strategy?.coverage as Record<string, unknown> | undefined;
  return Array.isArray(coverage?.include)
    ? (coverage.include as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
}

/** Declared layer paths, keyed by layer name. */
function declaredLayerPaths(strategy: Record<string, unknown> | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const layers = strategy?.layers;
  if (!layers || typeof layers !== 'object') return out;
  for (const [name, cfg] of Object.entries(layers as Record<string, unknown>)) {
    const paths = cfg && typeof cfg === 'object' ? (cfg as { paths?: unknown }).paths : undefined;
    out[name] = Array.isArray(paths) ? (paths as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  }
  return out;
}

/**
 * Layers whose declared paths are NOT covered by coverage.include.
 * A declared path is covered when some include entry equals it or is a prefix
 * of it (dir/ prefix comparison, forward slashes).
 */
function scopeMismatchOf(strategy: Record<string, unknown> | null): string[] {
  const include = coverageIncludeOf(strategy).map(p => p.replace(/\\/g, '/').replace(/\/+$/, ''));
  const declared = declaredLayerPaths(strategy);
  const out: string[] = [];
  for (const [layer, paths] of Object.entries(declared)) {
    const covered = paths.every((p) => {
      const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
      // include must cover the declared path: equal, or a parent directory.
      // (inc inside the declared path does NOT cover the whole declared layer.)
      return include.some((inc) => inc === norm || norm.startsWith(`${inc}/`));
    });
    if (!covered) out.push(layer);
  }
  return out;
}

/** Reflection-only test files, each with its content sha256. */
function reflectionOnlyFiles(files: string[], dir: string): GateReflectionFile[] {
  const out: GateReflectionFile[] = [];
  for (const f of files) {
    const content = readBounded(path.join(dir, f));
    if (content !== null && REFLECTION_MARKERS.test(content)) {
      out.push({ path: f, sha256: crypto.createHash('sha256').update(content).digest('hex'), in_baseline: false });
    }
  }
  return out;
}

/** Drop a previous run's report so a failed write never leaves stale evidence. */
export function removeStaleReport(cwd: string): void {
  try {
    const dir = path.join(cwd, '.xp-gate');
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    const f = path.join(dir, 'test-layers-report.json');
    if (fs.existsSync(f) && fs.lstatSync(f).isFile()) fs.unlinkSync(f);
  } catch { /* nothing to remove */ }
}

/** Whether the path exists as a symlink (including dangling ones). */
function isSymlink(p: string): boolean {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** Resolve the .xp-gate output dir, refusing a symlinked dir or report file. */
export function resolveSafeOutDir(cwd: string): string | null {
  const outDir = path.join(cwd, '.xp-gate');
  try {
    if (fs.lstatSync(outDir).isSymbolicLink()) return null;
    if (fs.existsSync(outDir) && !fs.lstatSync(outDir).isDirectory()) return null;
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, 'test-layers-report.json');
    // lstatSync does not follow the link, so a DANGLING symlink is still
    // detected (existsSync returns false for it) and removed before writing.
    if (fs.existsSync(outFile) || isSymlink(outFile)) {
      if (fs.lstatSync(outFile).isSymbolicLink()) fs.unlinkSync(outFile);
    }
    return outDir;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      try { fs.mkdirSync(outDir, { recursive: true }); return outDir; } catch { return null; }
    }
    return null;
  }
}

/** e2e declaration state read from the strategy object (never executed in P1). */
function e2eDeclaration(strategy: Record<string, unknown> | null): GateReport['e2e'] {
  const e2eCfg = (strategy?.e2e && typeof strategy.e2e === 'object' ? strategy.e2e : {}) as { command?: unknown; not_applicable?: boolean };
  const command = Array.isArray(e2eCfg.command) ? e2eCfg.command as string[] : null;
  return {
    declared: Boolean(command || e2eCfg.not_applicable !== undefined),
    not_applicable: Boolean(e2eCfg.not_applicable),
    command,
    executed: false,
  };
}

/** Pairing block for the gate report (P1: no blocking, unpaired listed). */
function gatePairing(sourceFiles: string[], allFiles: string[]): GateReport['pairing'] {
  // Gate paths are repo-root relative, so computePairing is told they are
  // already rooted (rooted: true) — it must not add a second 'src/' prefix.
  const { unpairedSources, outOfScopeSources, pairedCount } = internals().computePairing(sourceFiles, allFiles, { rooted: true });
  const needed = sourceFiles.filter((f) => !internals().isExempt(path.basename(f)) && !internals().isPairingOutOfScope(f)).length;
  return {
    paired: pairedCount,
    needed,
    rate: needed > 0 ? pairedCount / needed : 0,
    unpaired: unpairedSources,
    out_of_scope: outOfScopeSources,
  };
}

export type { GateLayerCount, GateReflectionFile };

/** The P1 measurement report for `xp-gate test-layers --gate`. */
export function analyzeTestLayersGateReport(cwd?: string): GateReport {
  const dir = cwd || process.cwd();
  const allFiles = walkFiles(dir);
  const testFiles = allFiles.filter(isTestLike);
  const sourceFiles = allFiles.filter(f => !internals().isExcluded(f) && !isTestLike(f) && internals().isScannableSource(f));
  const strategy = readTestStrategy(dir);
  const declaredLayers = declaredLayerKeys(strategy);
  const reflectionOnly = reflectionOnlyFiles(testFiles, dir);

  const layers = {
    unit: gateLayerCounts(testFiles, dir, 'unit'),
    integration: gateLayerCounts(testFiles, dir, 'integration'),
    e2e: gateLayerCounts(testFiles, dir, 'e2e'),
  };
  const pairing = gatePairing(sourceFiles, allFiles);
  const e2e = e2eDeclaration(strategy);

  return {
    schema_version: '1.0',
    verdict: 'INFO',
    exit_code: 0,
    generated_at: new Date().toISOString(),
    head_commit: null,
    changed_files_basis: 'none',
    changed_files: [],
    layers,
    pairing,
    legacy: { reflection_only: reflectionOnly, shared_helpers: [] },
    scope: { declared_layers: declaredLayers, coverage_include: coverageIncludeOf(strategy), mismatch: scopeMismatchOf(strategy) },
    waivers: [],
    e2e,
    checks: [
      { id: 'layers', status: 'INFO', message: `${testFiles.length} test files scanned` },
      { id: 'pairing', status: 'INFO', message: `${pairing.unpaired.length} unpaired sources` },
      { id: 'reflection', status: 'INFO', message: `${reflectionOnly.length} reflection-only files` },
      { id: 'scope', status: 'INFO', message: declaredLayers.length ? `${declaredLayers.length} declared layers` : 'no test-strategy.yml' },
      { id: 'e2e', status: 'INFO', message: 'e2e is never executed in P1 (measurement only)' },
    ],
    messages: [
      `Gate report (P1 measurement): unit=${layers.unit.test_files} integration=${layers.integration.test_files} e2e=${layers.e2e.test_files}`,
      'Measurement only: verdict INFO, exit 0. Blocking policy belongs to the consumer.',
    ],
  };
}

