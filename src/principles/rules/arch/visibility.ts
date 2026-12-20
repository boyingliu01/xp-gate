/**
 * ARCH-08 (#695) — visibility rules R13 / R22.
 *
 * R13: every Domain-layer field must be `private`.
 * R22: a Domain entity must not expose a `public` setter (`setXxx`).
 * Both ERROR by default. Parsed from the class `code` the adapter exposes;
 * no adapter change. Constructor injection / private setters / getters / real
 * methods (cancel) are all legal.
 */
import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';
import { extractPackageSegments, readSeverity } from './shared';

function containsRun(segments: string[], wanted: string[]): boolean {
  for (let start = 0; start + wanted.length <= segments.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (segments[start + offset] !== wanted[offset]) { matched = false; break; }
    }
    if (matched) return true;
  }
  return false;
}

const R13_ID = 'arch.domain-field-visibility';
const R22_ID = 'arch.domain-public-setter';
const DOMAIN_PACKAGE = [['domain']];

/**
 * Field declarations in a class body — SCOPE-AWARE.
 *
 * Scanning the whole class text with a regex misclassifies method-local
 * variables (`int count;`) and `return`/assignment statements as fields
 * (false positives), and misses initialized fields (`public String x = "n";`).
 * Instead: mask strings/comments, collect only `;`-terminated statements at
 * brace depth 1 (the class body — method bodies are depth 2+), and inspect each.
 */
function maskStringsAndComments(code: string): string {
  return code
    .replace(/"(?:[^"\\\n]|\\[^\n])*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\[^\n])'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/.*$/gm, '');
}

/** Semicolon-terminated statements at class-body depth (1), not inside methods. */
interface ScanState {
  depth: number;
  start: number;
}

/** Handle a brace char, returning true if it was one. */
function noteDepthChange(c: string, i: number, state: ScanState): boolean {
  if (c === '{') {
    state.depth += 1;
    // The first '{' opens the class body; begin statements after it.
    if (state.depth === 1) state.start = i + 1;
    return true;
  }
  if (c === '}') {
    state.depth -= 1;
    // A method/nested body just closed back to class level — begin the next
    // statement here so the following field is not glued to the method text.
    if (state.depth === 1) state.start = i + 1;
    return true;
  }
  return false;
}

function scanClassLevelChar(c: string, i: number, state: ScanState, statements: string[], masked: string): void {
  if (noteDepthChange(c, i, state)) return;
  if (c === ';' && state.depth === 1) {
    statements.push(masked.slice(state.start, i + 1));
    state.start = i + 1;
  }
}

function classLevelStatements(code: string): string[] {
  const masked = maskStringsAndComments(code);
  const statements: string[] = [];
  const state: ScanState = { depth: 0, start: 0 };
  for (let i = 0; i < masked.length; i += 1) {
    scanClassLevelChar(masked[i], i, state, statements, masked);
  }
  return statements;
}

/** A class-level statement is a field unless it is a method signature or statement keyword. */
function isMethodSignature(s: string, eq: number, paren: number): boolean {
  // A '(' before any initializer '=' means a method/constructor signature.
  return paren >= 0 && (eq < 0 || paren < eq);
}

function isFieldStatement(stmt: string): boolean {
  const s = stmt.trim();
  if (!s.endsWith(';')) return false;
  const eq = s.indexOf('=');
  const paren = s.indexOf('(');
  if (isMethodSignature(s, eq, paren)) return false;
  if (/^(return|throw|if|for|while|switch|break|continue|assert)\b/.test(s)) return false;
  return true;
}

/** The leading modifier list of a field statement. */
function fieldModifiersOf(stmt: string): string {
  const m = /^\s*((?:(?:public|protected|private|static|final|transient|volatile)\s+)*)/.exec(stmt);
  return m ? m[1] : '';
}

/** Strip leading Java annotations (`@Id`, `@JsonProperty("x")`) from a statement. */
function stripAnnotations(stmt: string): string {
  let s = stmt.trim();
  let prev: string;
  do {
    prev = s;
    // Strings are masked to "" above, so annotation args are a simple non-'*' run.
    s = s.replace(/^@\w+(?:\s*\([^)]*\))?\s*/, '');
  } while (s !== prev);
  return s;
}

/** Field names declared at class-body level (scope-aware; shared with R21 in ddd.ts). */
function pushFieldNames(out: string[], decl: string): void {
  for (const part of decl.split(',')) {
    const name = part.trim().split(/\s+/)[0];
    if (name) out.push(name);
  }
}

export function classFieldNames(code: string): string[] {
  const out: string[] = [];
  for (const stmt of classLevelStatements(code)) {
    const s = stripAnnotations(stmt);
    if (!isFieldStatement(s)) continue;
    const mods = fieldModifiersOf(s);
    const rest = s.slice(mods.length).trim();
    const m = /^[\w<>[\],.$]+(?:\s*<[^>]*>)?\s+([\w\s,]+?)\s*(?:=|;)/.exec(rest);
    if (!m) continue;
    pushFieldNames(out, m[1]);
  }
  return out;
}

/** Any class-body field whose modifier list lacks `private`. */
function nonPrivateFields(code: string): boolean {
  for (const stmt of classLevelStatements(code)) {
    const s = stripAnnotations(stmt);
    if (!isFieldStatement(s)) continue;
    if (!/\bprivate\b/.test(fieldModifiersOf(s))) return true;
  }
  return false;
}

/** A public setter: `public void setXxx(` — no need for a trailing `{` (abstract setters count). */
const PUBLIC_SETTER = /public\s+(?:final\s+)?(?:void|[\w.<>]+)\s+set[A-Z]\w*\s*\([^)]*\)/g;

function hasPublicSetter(code: string): boolean {
  PUBLIC_SETTER.lastIndex = 0;
  return PUBLIC_SETTER.test(code);
}

interface VisibilityClass {
  name?: string;
  code?: string;
  line?: number;
}

function isDetectableClass(cls: VisibilityClass, detect: (code: string) => boolean): boolean {
  return typeof cls.code === 'string' && detect(cls.code);
}

function toVisibilityViolation(cls: VisibilityClass, file: string, ruleId: string, message: (name: string) => string, severity: Severity): Violation {
  return {
    file,
    line: cls.line ?? 1,
    ruleId,
    message: message(cls.name || '?'),
    severity,
  };
}

function visibilityViolations(file: string, adapter: unknown, options: {
  id: string;
  configKey: 'domainFieldVisibility' | 'domainPublicSetter';
  detect: (code: string) => boolean;
  message: (name: string) => string;
}): Violation[] {
  const severity: Severity = readSeverity(getActiveConfig().rules.arch, options.configKey, 'error');
  const segments = extractPackageSegments(file);
  if (!containsRun(segments, DOMAIN_PACKAGE[0])) return [];
  const classes = (adapter as { extractClasses?: () => VisibilityClass[] }).extractClasses?.() ?? [];
  return classes
    .filter((cls) => isDetectableClass(cls, options.detect))
    .map((cls) => toVisibilityViolation(cls, file, options.id, options.message, severity));
}

function buildVisibilityRule(options: {
  id: string;
  name: string;
  configKey: 'domainFieldVisibility' | 'domainPublicSetter';
  detect: (code: string) => boolean;
  message: (name: string) => string;
}): Rule {
  return {
    id: options.id,
    name: options.name,
    threshold: 0,
    severity: 'error',
    check: (file: string, adapter: unknown): Violation[] => visibilityViolations(file, adapter, options),
  };
}

/** R13 — Domain fields must be private. */
export const domainFieldVisibilityRule: Rule = buildVisibilityRule({
  id: R13_ID,
  name: 'Domain Field Visibility Rule (R13)',
  configKey: 'domainFieldVisibility',
  detect: nonPrivateFields,
  message: (name) => `Domain entity "${name}" has a non-private field (R13)`,
});

/** R22 — Domain entities must not expose public setters. */
export const domainPublicSetterRule: Rule = buildVisibilityRule({
  id: R22_ID,
  name: 'Domain Public Setter Rule (R22)',
  configKey: 'domainPublicSetter',
  detect: hasPublicSetter,
  message: (name) => `Domain entity "${name}" exposes a public setter (R22)`,
});

export const archVisibilityRules: Rule[] = [domainFieldVisibilityRule, domainPublicSetterRule];
