/**
 * Shared infrastructure for TypeScript gate modules.
 * Provides cross-platform tool detection, process execution, audit logging,
 * project language detection, and PowerShell project support.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

// ── Types ──

export interface GateInput {
  changedFiles: string[];
  projectLang: string;
  cwd?: string;
}

export interface GateOutput {
  status: 'PASS' | 'FAIL' | 'SKIP' | 'WARN';
  messages: string[];
  exitCode: number;
}

// ── Process & tool primitives (split to common-process.ts for module size) ──

import { runTool, type PowerShellInfo, type ToolResult } from './common-process';
import { isProjectFile } from './project-files';

export {
  type ToolAvailability,
  type ToolResult,
  type PowerShellInfo,
  isToolAvailable,
  runTool,
  getChangedFiles,
  detectPowerShell,
} from './common-process';

// ── Audit Logging ──

const AUDIT_DIR = '.xp-gate';
const AUDIT_FILE = 'audit.jsonl';

/**
 * Current HEAD as an attribution for audit rows written by the TS gate path.
 *
 * `xp-gate check` used to write rows with no commit_hash at all. `audit --check`
 * counts a blank/unknown hash as `missing_commit`, so every check-path row made
 * the ledger fail forever (#1005). Resolve the hash once per process from the
 * local git metadata — never a fabricated placeholder: outside a git checkout
 * the field stays blank, which `audit --check` correctly reports as
 * unattributed rather than inventing an id (#806 "not checked must not look
 * like passed").
 */
let cachedHeadCommit: string | undefined;
const HEAD_RESOLVE_TIMEOUT_MS = 2000;
function currentCommitHash(): string {
  if (cachedHeadCommit !== undefined) return cachedHeadCommit;
  try {
    cachedHeadCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: HEAD_RESOLVE_TIMEOUT_MS,
    }).trim();
  } catch {
    cachedHeadCommit = '';
  }
  return cachedHeadCommit;
}

/**
 * Record gate execution to .xp-gate/audit.jsonl.
 * Field names and the SHAPE of `passed` match bash record_gate_audit() exactly.
 */
export function recordAudit(
  gateId: string,
  gateName: string,
  status: string,
  details: string | number,
  startMs: number
): void {
  const commitHash = currentCommitHash();
  const durationMs = Date.now() - startMs;
  const entry = {
    timestamp: new Date().toISOString(),
    gate_id: gateId,
    gate_name: gateName,
    passed: status === 'PASS',
    issues_found: Number.parseInt(String(details), 10),
    duration_ms: durationMs,
    commit_hash: commitHash,
  };

  try {
    if (!fs.existsSync(AUDIT_DIR)) {
      fs.mkdirSync(AUDIT_DIR, { recursive: true });
    }
    fs.appendFileSync(path.join(AUDIT_DIR, AUDIT_FILE), JSON.stringify(entry) + '\n');
  } catch {
    // Audit logging failure should not block the gate
  }
}

// ── Language Detection ──

/** Any file in `dir` (non-recursive) matching one of the extensions. */
function hasFileWithExtension(dir: string, extensions: string[]): boolean {
  try {
    const files = fs.readdirSync(dir);
    return files.some((f) => extensions.some((ext) => f.endsWith(ext)));
  } catch { /* unreadable dir counts as absent — same as before */ }
  return false;
}

/** Java/Kotlin from Gradle markers: any .kt anywhere tips it to Kotlin. */
function detectJvmLanguage(dir: string): string {
  try {
    const files = fs.readdirSync(dir, { recursive: true }) as string[];
    if (files.some(f => typeof f === 'string' && f.endsWith('.kt'))) return 'kotlin';
  } catch { /* ignore */ }
  return 'java';
}

/** Marker-file language probes, tried in order; first hit wins. */
const LANG_MARKERS: Array<{ lang: string; files: string[] }> = [
  { lang: 'typescript', files: ['tsconfig.json'] },
  { lang: 'python', files: ['pyproject.toml', 'requirements.txt', 'setup.py'] },
  { lang: 'go', files: ['go.mod'] },
];

/** Dart vs Flutter, or null when there is no pubspec.yaml. */
function detectDartFlutter(dir: string): string | null {
  const pubspec = path.join(dir, 'pubspec.yaml');
  if (!fs.existsSync(pubspec)) return null;
  try {
    const content = fs.readFileSync(pubspec, 'utf-8');
    if (content.includes('flutter:') || fs.existsSync(path.join(dir, '.metadata'))) return 'flutter';
  } catch { /* A pubspec we cannot read is still a Dart project. */ }
  return 'dart';
}

/** JVM build files: Gradle wins over Maven, matching the original order. */
function detectJvm(dir: string): string | null {
  const hasGradle = fs.existsSync(path.join(dir, 'build.gradle'))
    || fs.existsSync(path.join(dir, 'build.gradle.kts'));
  if (hasGradle) return detectJvmLanguage(dir);
  if (fs.existsSync(path.join(dir, 'pom.xml'))) return 'java';
  return null;
}

/** Infrastructure-as-code by file extension, or null. */
/**
 * Whether this name is an IaC marker.
 *
 * The suffix test is scoped to `.tf` because `Dockerfile` has no extension -- matching
 * `Dockerfile.dev` too, but NOT `my.tf.json`, which the suffix alone would accept.
 */
function isIacMarker(name: string): boolean {
  return name.endsWith('.tf') || name === 'Dockerfile';
}

function detectIac(dir: string): string | null {
  try {
    return fs.readdirSync(dir).some(isIacMarker) ? 'iac' : null;
  } catch {
    // An unreadable directory proves nothing: not finding a marker is not evidence that
    // the project is not IaC.
    return null;
  }
}

/**
 * The language a marker FILE in this directory declares, or null.
 *
 * Markers are checked before any extension search because a `package.json` is an explicit
 * declaration, while a stray `.sh` is only a hint.
 */
function langFromMarkers(dir: string): string | null {
  const marker = LANG_MARKERS.find((m) => m.files.some((f) => fs.existsSync(path.join(dir, f))));
  return marker ? marker.lang : null;
}

export function detectProjectLang(cwd?: string): string {
  const dir = cwd || process.cwd();
  const byMarker = langFromMarkers(dir);
  if (byMarker) return byMarker;

  const candidates = EXTENSION_PROBES.map((probe) => probe(dir));
  return candidates.find((lang) => lang !== null) ?? 'unknown';
}

/**
 * Language probes that run when no marker FILE matched, in precedence order.
 *
 * Marker files come first because a `package.json` is unambiguous, while an extension
 * search can see a stray script in an otherwise unrelated project. The order among these
 * is the order a reader would try them: the most specific ecosystem first.
 */
const EXTENSION_PROBES: Array<(dir: string) => string | null> = [
  (dir) => detectJvm(dir),
  (dir) => detectDartFlutter(dir),
  (dir) => (hasFileWithExtension(dir, POWERSHELL_EXTENSIONS) ? 'powershell' : null),
  (dir) => (hasFileWithExtension(dir, SHELL_EXTENSIONS) ? 'shell' : null),
  (dir) => detectIac(dir),
];

/** The extensions that mark a PowerShell project. */
const POWERSHELL_EXTENSIONS = ['.psd1', '.psm1', '.ps1'];

/** The extensions that mark a shell project. */
const SHELL_EXTENSIONS = ['.sh', '.bash'];

// ── PowerShell Support ──

/**
 * Detect PowerShell executable (prefer pwsh 7+, fallback to powershell.exe 5.1).
/**
 * Check if the project language is PowerShell.
 */
export function isPowerShellProject(projectLang: string): boolean {
  return projectLang === 'powershell';
}

/**
 * Run a PowerShell tool/script via the detected PowerShell executable.
 */
export function runPowerShellTool(
  psInfo: PowerShellInfo,
  command: string,
  opts?: { cwd?: string; timeoutMs?: number }
): ToolResult {
  if (!psInfo.available) {
    return { stdout: '', stderr: 'PowerShell not available', exitCode: -1, timedOut: false, truncated: false, argvTooLong: false };
  }
  // A raw `-Command` string is passed through cmd.exe on Windows (needsShell is
  // true there), which re-parses `|`, `&`, braces and quotes before PowerShell
  // sees them. `-EncodedCommand` inflates a 52-file command past the 8191-byte
  // cmd.exe ceiling. Write the script to a temp file instead: `-File` carries
  // one safe path argument, no shell, no metacharacters, no length ceiling.
  const script = path.join(os.tmpdir(), `xp-gate-ps-${process.pid}-${Date.now()}.ps1`);
  fs.writeFileSync(script, command, 'utf8');
  let result: ToolResult;
  try {
    result = runTool(psInfo.exe, ['-NoProfile', '-NonInteractive', '-File', script], {
      cwd: opts?.cwd,
      timeoutMs: opts?.timeoutMs,
      shell: false,
    });
  } finally {
    try { fs.unlinkSync(script); } catch { /* best-effort temp cleanup */ }
  }
  return result;
}

// ── Temp Directory ──

/**
 * Cross-platform temp directory (Windows: %TEMP%, Linux/macOS: /tmp).
 */
export function getTempDir(): string {
  return os.tmpdir();
}

// ── File Filtering Helpers ──

/**
 * Source file extensions that lizard can analyze.
 *
 * `cs` belongs here because lizard parses C# natively (#717). Omitting it was
 * never a tool limitation: lizard reports the CCN 11-22 functions the issue
 * names, and the gate dropped those files before lizard was invoked, so the
 * report said "no source files to check" for a tree full of them.
 *
 * #732 is the same defect with a different four letters. mjs/cjs/mts/cts were
 * missing, so a .cjs build script was never a candidate and Gate 3 answered
 * "no source files to check" about a file that HAD changed. They lead the list
 * because they are what this entry exists to keep.
 *
 * The list lives in src/npm-package/lib/language-extensions.json (lizard);
 * parity with githooks/lib/file-classifier.sh is pinned by language-extension-contract.test.js.
 */
function readLanguageContract(p: string): { lizard?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as { lizard?: unknown };
  } catch {
    return null;
  }
}

function lizardListFrom(data: { lizard?: unknown } | null): string[] | null {
  if (!data) return null;
  const list = data.lizard;
  return Array.isArray(list) && list.length > 0 ? list.map(String) : null;
}

/**
 * Resolve the language-extension contract from the package/workspace root by
 * walking upward from this module instead of hard-coding two relative paths.
 * Loading is deferred until a Gate 3 check actually needs the pattern so a
 * missing contract cannot crash module import (walkthrough AR-04).
 */
function resolveLizardList(): string[] | null {
  // Anchor to the package/workspace root (the nearest package.json ancestor) so
  // an unrelated language-extensions.json in an outer directory cannot shadow
  // the shipped contract (walkthrough AR-03). package.json detection uses
  // readFileSync rather than existsSync so a caller's fs mock cannot hide it.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i += 1) {
    let hasPackageJson = false;
    try {
      JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      hasPackageJson = true;
    } catch {
      hasPackageJson = false;
    }
    if (hasPackageJson) {
      for (const rel of ['lib/language-extensions.json', 'src/npm-package/lib/language-extensions.json', 'npm-package/lib/language-extensions.json']) {
        const list = lizardListFrom(readLanguageContract(path.join(dir, rel)));
        if (list) return list;
      }
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let _lizardPattern: RegExp | null = null;
function lizardExtensionPattern(): RegExp {
  if (_lizardPattern) return _lizardPattern;
  const list = resolveLizardList();
  if (!list) throw new Error('language-extensions.json with a lizard list was not found upward from src/gates/common.ts');
  _lizardPattern = new RegExp(`\\.(${list.join('|')})$`);
  return _lizardPattern;
}
/**
 * File extensions that semgrep supports.
 *
 * #732: mjs/cjs/mts/cts added. semgrep parses and flags them — measured 6
 * ERROR-level findings on a real .mjs/.cjs fixture — so excluding them meant
 * "the scanner never looked", which is not a verdict.
 * Kept equivalent to XP_GATE_SEMGREP_EXTS in githooks/lib/file-classifier.sh.
 */
const SEMGREP_EXTENSIONS = /\.(mjs|cjs|mts|cts|ts|tsx|js|jsx|py|go|java|c|cpp|cs|rb|php|scala|swift|ps1|psm1)$/;

/** IaC file patterns. */
const IAC_PATTERN = /\.(tf|yaml|yml)$|Dockerfile/;

/** PowerShell DSC file patterns. */
const PS_DSC_PATTERN = /\.configuration\.ps1$|\.mof$/;

/**
 * The source files lizard should grade: right extension AND project-owned (#960).
 *
 * The extension test alone graded every tracked file with a source extension, which on
 * a repository that commits its dependencies meant 16,163 reported violations of which
 * 22 belonged to the project. The ownership half is `isProjectFile`, imported rather
 * than re-implemented -- see that module for the five definitions this replaced.
 *
 * @param files repository-relative paths
 * @returns the subset lizard should analyse
 */
/**
 * Whether lizard should grade this path: right extension AND project-owned.
 *
 * The two halves are separate facts -- "can lizard parse it" and "did we write it" --
 * and keeping them as one predicate stops `filterSourceFiles` from growing a branch
 * every time another reason to skip a file appears.
 *
 * @param filePath repository-relative path
 * @returns true when the file belongs in lizard's population
 */
function isGradableSource(filePath: string): boolean {
  return lizardExtensionPattern().test(filePath) && isProjectFile(filePath);
}

export function filterSourceFiles(files: string[]): string[] {
  return files.filter(isGradableSource);
}

export function filterSemgrepFiles(files: string[]): string[] {
  return files.filter(f => SEMGREP_EXTENSIONS.test(f));
}

export function filterIaCFiles(files: string[]): string[] {
  return files.filter(f => IAC_PATTERN.test(f) || PS_DSC_PATTERN.test(f));
}
