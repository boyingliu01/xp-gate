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
import { execFileSync } from 'node:child_process';
import { load as loadYaml } from 'js-yaml';
import * as testLayers from './test-layers';
import { isTestFile } from './test-layers';
import { buildPairingIndex, conventionFor, findExpectedTest } from './test-layers-pairing';
import { e2eBlockGate, emptyE2eEvidence, e2eDeclaration, type BlockE2eEvidence } from './test-layers-e2e';
import {
  normalizeBlockPath,
  parseBlockStrategyText,
  parseBlockWaivers,
  applyBlockWaivers,
  buildMutationFindings,
  type BlockFinding,
  type BlockWaiver,
  type BlockWaiverNotApplied,
} from './test-layers-policy';
export type { BlockFinding, BlockFindingKind, BlockWaiver, BlockWaiverNotApplied } from './test-layers-policy';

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
  pairing: { paired: number; needed: number; rate: number | null; unpaired: string[]; out_of_scope: string[] };
  legacy: { reflection_only: GateReflectionFile[]; shared_helpers: Array<GateReflectionFile & { refs: number }> };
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

/** Scan roots matching the console analyzer: src/ plus the conventional test roots.
 *  Delegates to the console scanner so the two reports cannot drift (arch MC-02). */
function gateScanRoots(dir: string): string[] {
  const srcFiles = internals().scanDirectory(path.join(dir, 'src'))
    .map((f: string) => `src/${f.replace(/\\/g, '/')}`);
  return [...new Set([
    ...srcFiles,
    ...internals().collectAdditionalTestRoots(dir).map((f: string) => f.replace(/\\/g, '/')),
  ])];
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
/** Layer counts for one layer key.
 *
 * `percent` is the layer's line coverage read from the project's own coverage
 * report (lcov/cobertura/coverage.json); null when there is no report.
 * `min_percent` comes from .xp-gate/test-strategy.yml (default 80).
 */
function gateLayerCounts(files: string[], dir: string, layer: 'unit' | 'integration' | 'e2e', strategy: Record<string, unknown> | null, lcovPath?: string): GateLayerCount {
  const layerFiles = files.filter(f => gateLayerOf(f) === layer);
  // Count only readable regular files (symlinks / oversized files are not measured):
  // test_files and test_cases must describe the same set (MC-05).
  let counted = 0;
  let cases = 0;
  for (const f of layerFiles) {
    const content = readBounded(path.join(dir, f));
    if (content === null) continue;
    counted += 1;
    cases += countCases(content);
  }
  const minPercent = layerMinPercent(strategy, layer);
  const percent = coveragePercentForLayer(dir, strategy, layer, lcovPath);
  return { test_files: counted, test_cases: cases, min_percent: minPercent, percent, below_threshold: percent !== null && percent < minPercent };
}

/**
 * The layer's line-coverage percentage, read from the project's own report.
 * lcov (`coverage/lcov.info`) or coverage.json (`coverage/coverage-final.json`)
 * under the layer's declared paths; null when no usable report exists.
 */
/** Whether a declared path prefix covers one lcov file path (repo-relative). */
function pathCovers(prefix: string, file: string): boolean {
  return file === prefix || file.startsWith(`${prefix}/`);
}

/** Whether ANY declared path prefix covers `file` (no inline arrow: lizard counts
 *  arrows passed to .some() as their own function with inflated CCN). */
function pathListCovers(prefixes: string[], file: string): boolean {
  for (const p of prefixes) {
    if (pathCovers(p, file)) return true;
  }
  return false;
}

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '');
}

/** One lcov SF: block's line hits, counted against `normPaths`. */
function lcovBlockStats(lines: string[], start: number): { covered: number; found: number; next: number } {
  let covered = 0;
  let found = 0;
  let i = start;
  for (; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('SF:') && i > start) break;
    if (!line.startsWith('DA:')) continue;
    const [ln, hits] = line.slice(3).split(',');
    if (!ln || hits === undefined) continue;
    found += 1;
    if (Number(hits) > 0) covered += 1;
  }
  return { covered, found, next: i };
}

function coveragePercentForLayer(dir: string, strategy: Record<string, unknown> | null, layer: 'unit' | 'integration' | 'e2e', lcovPath?: string): number | null {
  const paths = declaredLayerPaths(strategy)[layer];
  if (!paths || paths.length === 0) return null;
  const raw = readBounded(lcovPath ?? path.join(dir, 'coverage', 'lcov.info'));
  if (raw === null) return null;
  const lines = raw.split('\n');
  const normPaths = paths.map(normRel);
  let found = 0;
  let covered = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('SF:')) continue;
    const current = normRel(lines[i].slice(3));
    if (!pathListCovers(normPaths, current)) continue;
    const stats = lcovBlockStats(lines, i + 1);
    covered += stats.covered;
    found += stats.found;
  }
  if (found === 0) return null;
  return Math.round((covered / found) * 10000) / 100;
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

/** Per-layer min_percent from the strategy (the layer `paths` may be declared). */
function layerMinPercent(strategy: Record<string, unknown> | null, layer: string): number {
  const layers = strategy?.layers;
  if (!layers || typeof layers !== 'object') return 80;
  const cfg = (layers as Record<string, unknown>)[layer];
  const v = cfg && typeof cfg === 'object' ? (cfg as { min_percent?: unknown }).min_percent : undefined;
  return typeof v === 'number' && Number.isFinite(v) ? v : 80;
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

/** Reflection-only test files, each with its content sha256.
 *
 * `in_baseline` is computed against `.xp-gate/test-layers-baseline.json`'s
 * `reflection_only` list ({path, sha256} entries): a file is baselined only
 * when the same path AND the same content hash are recorded there.
 */
function reflectionOnlyFiles(files: string[], dir: string, baselineSet?: Set<string>): GateReflectionFile[] {
  const baseline = baselineSet ?? readLegacyBaseline(dir);
  const out: GateReflectionFile[] = [];
  for (const f of files) {
    const content = readBounded(path.join(dir, f));
    if (content !== null && REFLECTION_MARKERS.test(content)) {
      const sha256 = crypto.createHash('sha256').update(content).digest('hex');
      out.push({ path: f, sha256, in_baseline: baseline.has(`${f}\u0000${sha256}`) });
    }
  }
  return out;
}

/**
 * Shared helpers: test-directory files that carry reflection markers and are
 * referenced by more than one test file (by basename stem, `refs` = count of
 * tests that mention them). Per the requirement's `legacy.shared_helpers`:
 * a shared helper is a legit but worth-reporting place for reflection-only use.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Files that read as test files — the bucket whose references count. */
function readContents(files: string[], dir: string): Map<string, string> {
  const contents = new Map<string, string>();
  for (const f of files) {
    const c = readBounded(path.join(dir, f));
    if (c !== null) contents.set(f, c);
  }
  return contents;
}

/** How many test files mention `stem` (escaped regex word boundary). */
function refCount(stem: string, self: string, contents: Map<string, string>): number {
  const re = new RegExp(`\\b${escapeRegExp(stem)}\\b`);
  let refs = 0;
  for (const [other, oc] of contents) {
    if (other !== self && isTestLike(other) && re.test(oc)) refs += 1;
  }
  return refs;
}

function reflectionSharedHelpers(files: string[], dir: string): Array<GateReflectionFile & { refs: number }> {
  const contents = readContents(files, dir);
  const out: Array<GateReflectionFile & { refs: number }> = [];
  for (const [f, c] of contents) {
    if (!REFLECTION_MARKERS.test(c)) continue;
    const stem = path.basename(f, path.extname(f));
    if (stem.endsWith('.test') || stem.endsWith('.spec')) continue; // a test itself, not a helper
    const refs = refCount(stem, f, contents);
    if (refs >= 2) {
      out.push({ path: f, sha256: crypto.createHash('sha256').update(c).digest('hex'), in_baseline: false, refs });
    }
  }
  return out;
}

/** The (path + sha256) pairs recorded in `.xp-gate/test-layers-baseline.json`. */
function parseLegacyBaselineText(raw: string | null): Set<string> {
  const keys = new Set<string>();
  if (raw === null) return keys;
  try {
    const parsed = JSON.parse(raw) as { reflection_only?: Array<{ path?: unknown; sha256?: unknown }> };
    for (const e of parsed?.reflection_only ?? []) {
      if (typeof e?.path === 'string' && typeof e?.sha256 === 'string') keys.add(`${e.path}\u0000${e.sha256}`);
    }
  } catch { /* malformed baseline: nothing is baselined */ }
  return keys;
}

function readLegacyBaseline(dir: string): Set<string> {
  return parseLegacyBaselineText(readBounded(path.join(dir, '.xp-gate', 'test-layers-baseline.json')));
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

/** Pairing block for the gate report (P1: no blocking, unpaired listed). */
function gatePairing(sourceFiles: string[], allFiles: string[], dir: string): GateReport['pairing'] {
  // An EMPTY file named like a test must not satisfy pairing (SC-01): only a
  // test file with at least one case/assertion counts as a test for pairing.
  const withContent = allFiles.filter((f) => {
    if (!isTestLike(f)) return true;
    const c = readBounded(path.join(dir, f));
    return c !== null && c.trim().length > 0;
  });
  // Gate paths are repo-root relative, so computePairing is told they are
  // already rooted (rooted: true) — it must not add a second 'src/' prefix.
  const { unpairedSources, outOfScopeSources, pairedCount } = internals().computePairing(sourceFiles, withContent, { rooted: true });
  const needed = sourceFiles.filter((f) => !internals().isExempt(path.basename(f)) && !internals().isPairingOutOfScope(f)).length;
  return {
    paired: pairedCount,
    needed,
    // needed=0 means nothing to pair: null ('not measured'), not a fabricated 0 (#910).
    rate: needed > 0 ? pairedCount / needed : null,
    unpaired: unpairedSources,
    out_of_scope: outOfScopeSources,
  };
}

export type { GateLayerCount, GateReflectionFile };

export interface MeasurementOptions {
  baselineRaw?: string | null;
  lcovPath?: string;
}

/** The P1 measurement report for `xp-gate test-layers --gate`. */
export function analyzeTestLayersGateReport(cwd?: string, options: MeasurementOptions = {}): GateReport {
  const dir = cwd || process.cwd();
  const allFiles = gateScanRoots(dir);
  const testFiles = allFiles.filter(isTestLike);
  const sourceFiles = allFiles.filter(f => !internals().isExcluded(f) && !isTestLike(f) && internals().isScannableSource(f));
  const strategy = readTestStrategy(dir);
  const declaredLayers = declaredLayerKeys(strategy);
  const baseline = options.baselineRaw !== undefined
    ? parseLegacyBaselineText(options.baselineRaw)
    : readLegacyBaseline(dir);
  const reflectionOnly = reflectionOnlyFiles(testFiles, dir, baseline);

  const layers = {
    unit: gateLayerCounts(testFiles, dir, 'unit', strategy, options.lcovPath),
    integration: gateLayerCounts(testFiles, dir, 'integration', strategy, options.lcovPath),
    e2e: gateLayerCounts(testFiles, dir, 'e2e', strategy, options.lcovPath),
  };
  const pairing = gatePairing(sourceFiles, allFiles, dir);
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
    legacy: { reflection_only: reflectionOnly, shared_helpers: reflectionSharedHelpers(allFiles, dir) },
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

const GIT_BLOCK_TIMEOUT_MS = 10_000;
const BLOCK_MAX_CHANGED_FILES = 10_000;
const BLOCK_MAX_FINDINGS = 1_000;
const BLOCK_MAX_ATTRIBUTED = 200;
const BLOCK_DETAIL_LIMIT = 200;
const BLOCK_REPORT_FILE = 'test-layers-block-report.json';
const BLOCK_REPORT_IGNORES = new Set([
  `.xp-gate/${BLOCK_REPORT_FILE}`,
  '.xp-gate/test-layers-report.json',
]);

export interface BlockReport {
  schema_version: '2.0';
  mode: 'blocking';
  verdict: 'PASS' | 'BLOCK';
  exit_code: 0 | 1;
  head_commit: string;
  changed_files_basis: string;
  changed_files: string[];
  evaluated_scope: 'changed-files' | 'no changed files';
  timestamp: string;
  policy_source: string;
  baseline_source: string;
  base_commit: string | null;
  artifacts_dir: string | null;
  artifacts_manifest_sha256: string | null;
  findings: BlockFinding[];
  waiver_count: number;
  waivers_hit: BlockWaiver[];
  waivers_not_applied: BlockWaiverNotApplied[];
  waivers_deferred: BlockWaiver[];
  e2e: BlockE2eEvidence;
}

function gitBlockText(root: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      timeout: GIT_BLOCK_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`git ${args[0] ?? ''} failed: ${message.slice(0, 160)}`);
  }
}

function resolveBlockRoot(cwd: string): string {
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`cwd directory not found: ${cwd}`);
  }
  const rootRaw = gitBlockText(cwd, ['rev-parse', '--show-toplevel']).trim();
  const cwdReal = fs.realpathSync(cwd);
  const rootReal = fs.realpathSync(rootRaw);
  if (cwdReal !== rootReal && !cwdReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error('cwd is outside the git work tree');
  }
  return rootReal;
}

function readBlockChangedFiles(root: string): string[] {
  const diff = gitBlockText(root, ['diff', '--name-only', '-z', '--no-renames', 'HEAD']);
  const status = gitBlockText(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const changed = new Set<string>();
  for (const raw of diff.split('\0')) {
    if (!raw) continue;
    const normalized = normalizeBlockPath(raw, 'changed file');
    if (!BLOCK_REPORT_IGNORES.has(normalized)) changed.add(normalized);
  }
  for (const entry of status.split('\0')) {
    if (!entry.startsWith('?? ')) continue;
    const raw = entry.slice(3);
    if (!raw) continue;
    const normalized = normalizeBlockPath(raw, 'untracked file');
    if (!BLOCK_REPORT_IGNORES.has(normalized)) changed.add(normalized);
  }
  return [...changed].sort();
}

function readBlockHead(root: string): string {
  const head = gitBlockText(root, ['rev-parse', 'HEAD']).trim();
  if (!/^[0-9a-fA-F]{40,64}$/.test(head)) throw new Error('unable to resolve HEAD commit');
  return head;
}

function readGitFile(root: string, commit: string, file: string): string | null {
  try {
    return gitBlockText(root, ['show', `${commit}:${file}`]);
  } catch {
    return null;
  }
}

function resolveBaseCommit(root: string, ref: string, head: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith('-') || ref.includes('..') || ref.includes('//')) {
    throw new Error('invalid --base ref');
  }
  const commit = gitBlockText(root, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  const base = gitBlockText(root, ['merge-base', commit, head]).trim();
  if (!/^[0-9a-fA-F]{40,64}$/.test(base)) throw new Error('unable to resolve merge-base for --base');
  return base;
}

function readBaseChangedFiles(root: string, baseCommit: string, head: string): string[] {
  const diff = gitBlockText(root, ['diff', '--name-only', '-z', '--no-renames', `${baseCommit}..${head}`]);
  const changed = new Set<string>();
  for (const raw of diff.split('\0')) {
    if (!raw) continue;
    const normalized = normalizeBlockPath(raw, 'changed file');
    if (!BLOCK_REPORT_IGNORES.has(normalized)) changed.add(normalized);
  }
  return [...changed].sort();
}

interface BlockPolicy {
  strategy: Record<string, unknown> | null;
  baselineRaw: string | null;
  policySource: string;
  baselineSource: string;
}

function loadBlockPolicy(root: string, commit: string): BlockPolicy {
  let policyText = readGitFile(root, commit, '.xp-gate/test-strategy.yml');
  let policySource = `git:${commit}`;
  if (policyText === null) {
    policyText = readBounded(path.join(root, '.xp-gate', 'test-strategy.yml'));
    policySource = 'working-tree:initial';
  }
  const strategy = parseBlockStrategyText(policyText);
  const baselineText = readGitFile(root, commit, '.xp-gate/test-layers-baseline.json');
  return {
    strategy,
    baselineRaw: baselineText,
    policySource,
    baselineSource: baselineText === null ? 'empty' : `git:${commit}`,
  };
}

function validateArtifactsRoot(root: string, artifactsDir: string): string {
  if (!path.isAbsolute(artifactsDir)) throw new Error('--artifacts must be an absolute directory');
  if (!fs.existsSync(artifactsDir) || !fs.statSync(artifactsDir).isDirectory()) {
    throw new Error('--artifacts directory not found');
  }
  const real = fs.realpathSync(artifactsDir);
  if (real === root || real.startsWith(`${root}${path.sep}`)) {
    throw new Error('--artifacts must be outside the repository');
  }
  return real;
}

function validateArtifactsManifest(dir: string, head: string): string {
  const raw = readBounded(path.join(dir, 'artifacts.json'));
  if (raw === null) throw new Error('invalid artifacts manifest');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('invalid artifacts manifest');
  }
  const manifest = parsed as { version?: unknown; head_commit?: unknown; generated_at?: unknown };
  const generatedMs = typeof manifest.generated_at === 'string' ? Date.parse(manifest.generated_at) : NaN;
  const now = Date.now();
  const valid = manifest.version === 1
    && manifest.head_commit === head
    && Number.isFinite(generatedMs)
    && generatedMs <= now + 60_000
    && now - generatedMs <= 24 * 60 * 60 * 1000;
  if (!valid) throw new Error('invalid artifacts manifest');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

interface BlockArtifacts {
  dir: string;
  lcovPath: string;
  mutationPath: string;
  manifestSha: string;
}

function validateArtifacts(root: string, artifactsDir: string, head: string): BlockArtifacts {
  const dir = validateArtifactsRoot(root, artifactsDir);
  const manifestSha = validateArtifactsManifest(dir, head);
  return {
    dir,
    lcovPath: path.join(dir, 'coverage', 'lcov.info'),
    mutationPath: path.join(dir, 'mutation-evidence.json'),
    manifestSha,
  };
}

interface BlockScan {
  allFiles: string[];
  sourceFiles: string[];
  testFiles: Set<string>;
  index: ReturnType<typeof buildPairingIndex>;
}

function buildBlockScan(root: string, deletedTests: string[]): BlockScan {
  const allFiles = gateScanRoots(root);
  const testFiles = new Set(allFiles.filter((f) => isTestLike(f)));
  const sourceFiles = allFiles.filter((f) => !internals().isExcluded(f) && !isTestLike(f) && internals().isScannableSource(f));
  const index = buildPairingIndex([...new Set([...allFiles, ...deletedTests])], true);
  return { allFiles, sourceFiles, testFiles, index };
}

function pairedSourcesOfDeleted(scan: BlockScan, deletedTests: string[]): Map<string, string[]> {
  const deletedSet = new Set(deletedTests);
  const paired = new Map<string, string[]>();
  for (const source of scan.sourceFiles) {
    const convention = conventionFor(source);
    if (!convention) continue;
    const expected = findExpectedTest(source, convention, scan.index);
    if (!expected || !deletedSet.has(expected)) continue;
    const list = paired.get(source) ?? [];
    list.push(expected);
    paired.set(source, list);
  }
  return paired;
}

type BlockLayer = 'unit' | 'integration' | 'e2e';
const BLOCK_LAYERS: readonly BlockLayer[] = ['unit', 'integration', 'e2e'];

function layerForChangedPath(
  changedPath: string,
  scan: BlockScan,
): BlockLayer | null {
  if (isTestLike(changedPath)) return gateLayerOf(changedPath);
  if (!scan.sourceFiles.includes(changedPath)) return null;
  const convention = conventionFor(changedPath);
  if (!convention) return null;
  const expected = findExpectedTest(changedPath, convention, scan.index);
  return expected ? gateLayerOf(expected) : null;
}

function touchedLayers(changedFiles: string[], scan: BlockScan): Map<BlockLayer, string[]> {
  const touched = new Map<BlockLayer, Set<string>>();
  for (const changed of changedFiles) {
    const layer = layerForChangedPath(changed, scan);
    if (!layer) continue;
    const set = touched.get(layer) ?? new Set<string>();
    set.add(changed);
    touched.set(layer, set);
  }
  const out = new Map<BlockLayer, string[]>();
  for (const layer of BLOCK_LAYERS) {
    const set = touched.get(layer);
    if (set) out.set(layer, [...set].sort());
  }
  return out;
}

function unpairedFinding(
  sourcePath: string,
  changedSet: Set<string>,
  pairedDeleted: Map<string, string[]>,
): BlockFinding | null {
  if (changedSet.has(sourcePath)) {
    return {
      kind: 'unpaired_source',
      path: sourcePath,
      attributed_changed_files: [sourcePath],
      detail: 'unpaired source changed',
    };
  }
  const deleted = pairedDeleted.get(sourcePath);
  if (!deleted || deleted.length === 0) return null;
  return {
    kind: 'unpaired_source',
    path: sourcePath,
    attributed_changed_files: [...deleted].sort(),
    detail: 'paired source lost its test',
  };
}

function unpairedBlockFindings(
  measurement: GateReport,
  changedSet: Set<string>,
  pairedDeleted: Map<string, string[]>,
): BlockFinding[] {
  const findings: BlockFinding[] = [];
  for (const raw of measurement.pairing.unpaired) {
    const pathValue = normalizeBlockPath(normRel(raw), 'unpaired source');
    const finding = unpairedFinding(pathValue, changedSet, pairedDeleted);
    if (finding) findings.push(finding);
  }
  return findings;
}

function reflectionBlockFindings(
  measurement: GateReport,
  changedSet: Set<string>,
): BlockFinding[] {
  const findings: BlockFinding[] = [];
  for (const reflection of measurement.legacy.reflection_only) {
    const pathValue = normalizeBlockPath(normRel(reflection.path), 'reflection-only test');
    if (!reflection.in_baseline && changedSet.has(pathValue)) {
      findings.push({
        kind: 'reflection_only',
        path: pathValue,
        attributed_changed_files: [pathValue],
        detail: 'reflection-only test changed (not in baseline)',
      });
    }
  }
  return findings;
}

function layerBlockFindings(
  measurement: GateReport,
  touched: Map<BlockLayer, string[]>,
): BlockFinding[] {
  const findings: BlockFinding[] = [];
  for (const layer of BLOCK_LAYERS) {
    const attributed = touched.get(layer);
    if (!attributed || attributed.length === 0) continue;
    const counts = measurement.layers[layer];
    const detail = counts.percent === null
      ? 'coverage not measured'
      : (counts.below_threshold ? `${layer} coverage ${counts.percent}% below ${counts.min_percent}%` : '');
    if (!detail) continue;
    findings.push({
      kind: 'layer_threshold',
      path: attributed[0],
      layer,
      attributed_changed_files: attributed,
      detail: detail.slice(0, BLOCK_DETAIL_LIMIT),
    });
  }
  return findings;
}

function scopeMismatchFindings(measurement: GateReport): BlockFinding[] {
  return measurement.scope.mismatch.map((layer) => ({
    kind: 'scope_mismatch' as const,
    path: '.xp-gate/test-strategy.yml',
    layer,
    attributed_changed_files: ['.xp-gate/test-strategy.yml'],
    detail: `coverage.include does not cover declared layer ${layer}`,
  }));
}

function buildBlockFindings(
  measurement: GateReport,
  changedFiles: string[],
  scan: BlockScan,
  pairedDeleted: Map<string, string[]>,
): BlockFinding[] {
  const changedSet = new Set(changedFiles);
  const findings = [
    ...unpairedBlockFindings(measurement, changedSet, pairedDeleted),
    ...reflectionBlockFindings(measurement, changedSet),
    ...layerBlockFindings(measurement, touchedLayers(changedFiles, scan)),
    ...scopeMismatchFindings(measurement),
  ];
  findings.sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind.localeCompare(b.kind)));
  return findings;
}

function collectBlockFindings(
  root: string,
  changedFiles: string[],
  strategy: Record<string, unknown> | null,
  measurementOptions: MeasurementOptions,
  mutationPath?: string,
): BlockFinding[] {
  const measurement = analyzeTestLayersGateReport(root, measurementOptions);
  const initialScan = buildBlockScan(root, []);
  const deletedTests = changedFiles.filter((p) => isTestLike(p) && !initialScan.testFiles.has(p));
  const scan = buildBlockScan(root, deletedTests);
  const pairedDeleted = pairedSourcesOfDeleted(scan, deletedTests);
  return [
    ...buildBlockFindings(measurement, changedFiles, scan, pairedDeleted),
    ...buildMutationFindings(root, strategy, changedFiles, mutationPath),
  ].sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind.localeCompare(b.kind)));
}

function assertBlockBounds(changedFiles: string[], findings: BlockFinding[]): void {
  if (changedFiles.length > BLOCK_MAX_CHANGED_FILES) throw new Error('report limit exceeded: changed_files');
  if (findings.length > BLOCK_MAX_FINDINGS) throw new Error('report limit exceeded: findings');
  for (const finding of findings) {
    if (finding.attributed_changed_files.length > BLOCK_MAX_ATTRIBUTED) {
      throw new Error('report limit exceeded: attributed_changed_files');
    }
  }
}

export interface BlockOptions {
  base?: string;
  artifactsDir?: string;
  e2e?: boolean;
}

interface BlockInputs {
  baseCommit: string | null;
  artifacts: BlockArtifacts | null;
  changedFiles: string[];
  policy: BlockPolicy;
  waivers: BlockWaiver[];
}

function buildBlockBase(head: string, inputs: BlockInputs) {
  const { baseCommit, artifacts, changedFiles, policy, waivers } = inputs;
  return {
    schema_version: '2.0' as const,
    mode: 'blocking' as const,
    head_commit: head,
    changed_files_basis: baseCommit ? `base:${baseCommit}` : 'working-tree',
    changed_files: changedFiles,
    timestamp: new Date().toISOString(),
    policy_source: policy.policySource,
    baseline_source: policy.baselineSource,
    base_commit: baseCommit,
    artifacts_dir: artifacts?.dir ?? null,
    artifacts_manifest_sha256: artifacts?.manifestSha ?? null,
    waiver_count: waivers.length,
    waivers_hit: [] as BlockWaiver[],
    waivers_not_applied: [] as BlockWaiverNotApplied[],
    waivers_deferred: [] as BlockWaiver[],
  };
}

function resolveBlockInputs(root: string, head: string, options: BlockOptions): BlockInputs {
  if (options.artifactsDir && !options.base) throw new Error('--artifacts requires --base');
  let baseCommit: string | null = null;
  let artifacts: BlockArtifacts | null = null;
  if (options.base) {
    if (!options.artifactsDir) throw new Error('--base requires --artifacts');
    baseCommit = resolveBaseCommit(root, options.base, head);
    artifacts = validateArtifacts(root, options.artifactsDir, head);
  }
  const changedFiles = baseCommit
    ? readBaseChangedFiles(root, baseCommit, head)
    : readBlockChangedFiles(root);
  const policy = loadBlockPolicy(root, baseCommit ?? head);
  return { baseCommit, artifacts, changedFiles, policy, waivers: parseBlockWaivers(policy.strategy) };
}

/**
 * The minimal opt-in blocking report (`--block`): PASS/BLOCK over the current
 * working-tree change set (or base..HEAD when `--base` is given). It recomputes
 * the measurement in-process and reads policy/baseline from the source commit.
 */
export function analyzeTestLayersBlockReport(cwd: string = process.cwd(), options: BlockOptions = {}): BlockReport {
  const root = resolveBlockRoot(cwd);
  const head = readBlockHead(root);
  const inputs = resolveBlockInputs(root, head, options);
  const { artifacts, changedFiles, policy, waivers } = inputs;
  const base = buildBlockBase(head, inputs);
  const e2eRequested = options.e2e === true;
  const e2eGate = e2eBlockGate(root, policy.strategy, e2eRequested);
  if (changedFiles.length === 0 && !e2eRequested) {
    return {
      ...base, e2e: emptyE2eEvidence(false),
      verdict: 'PASS', exit_code: 0, evaluated_scope: 'no changed files', findings: [],
    };
  }
  if (changedFiles.length > BLOCK_MAX_CHANGED_FILES) throw new Error('report limit exceeded: changed_files');
  const changedFindings = changedFiles.length > 0
    ? collectBlockFindings(
      root,
      changedFiles,
      policy.strategy,
      { baselineRaw: policy.baselineRaw, lcovPath: artifacts?.lcovPath },
      artifacts?.mutationPath,
    )
    : [];
  const findingsBeforeWaivers = [...changedFindings, ...e2eGate.findings];
  const today = new Date().toISOString().slice(0, 10);
  const waiverResult = applyBlockWaivers(
    findingsBeforeWaivers,
    waivers,
    changedFiles.includes('.xp-gate/test-strategy.yml'),
    today,
  );
  assertBlockBounds(changedFiles, waiverResult.findings);
  return {
    ...base,
    e2e: e2eGate.evidence,
    verdict: waiverResult.findings.length > 0 ? 'BLOCK' : 'PASS',
    exit_code: waiverResult.findings.length > 0 ? 1 : 0,
    evaluated_scope: changedFiles.length === 0 ? 'no changed files' : 'changed-files',
    findings: waiverResult.findings,
    waivers_hit: waiverResult.waivers_hit,
    waivers_not_applied: waiverResult.waivers_not_applied,
    waivers_deferred: waiverResult.waivers_deferred,
  };
}

/** Remove a previous blocking report (symlink/dir-safe, best-effort). */
export function removeStaleBlockReport(cwd: string): void {
  try {
    const dir = path.join(cwd, '.xp-gate');
    if (!fs.existsSync(dir)) return;
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    const file = path.join(dir, BLOCK_REPORT_FILE);
    if (!fs.existsSync(file) && !isSymlink(file)) return;
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(file);
  } catch { /* best-effort cleanup */ }
}

/** Write the block report atomically; refuses a symlinked .xp-gate/report. */
export function writeBlockReport(cwd: string, report: BlockReport): boolean {
  try {
    const dir = path.join(cwd, '.xp-gate');
    if (fs.existsSync(dir)) {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    const file = path.join(dir, BLOCK_REPORT_FILE);
    if (fs.existsSync(file) || isSymlink(file)) {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(file);
      else return false;
    }
    const tmp = path.join(dir, `.${BLOCK_REPORT_FILE}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(report, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
