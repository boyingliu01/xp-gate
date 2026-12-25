/**
 * C# explicit numeric cast audit (#802).
 *
 * C# emits no warning for explicit narrowing / sign-changing casts. This module
 * scans C# source text for `(TargetType)operand` casts, resolves the operand's
 * declared numeric type from a lightweight symbol table, and reports the three
 * dangerous families the issue enumerates. It is deliberately conservative:
 * anything it cannot resolve with confidence is NOT reported (false negatives
 * are acceptable; false positives train users to disable the gate).
 *
 * Exemptions (auto-allow): `checked(...)` wrapping, bit-mask operands, constant
 * literals, widening, and same-type casts. A suppression comment only counts
 * when it carries a reason: `// xp-gate-ignore cast: <reason>`.
 */
export interface CastViolation {
  readonly rule: "unsigned-to-signed" | "narrowing" | "signed-to-unsigned";
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly message: string;
}

interface NumericType {
  readonly min: bigint;
  readonly max: bigint;
  readonly signed: boolean;
}

// Java/C# integer ranges, held as BigInt so the 64-bit maxima stay exact
// (JS `number` rounds 9223372036854775807 up to 9223372036854775808).
const INT8_MIN = -128n;
const INT8_MAX = 127n;
const UINT8_MAX = 255n;
const INT16_MIN = -32768n;
const INT16_MAX = 32767n;
const UINT16_MAX = 65535n;
const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const UINT32_MAX = 4294967295n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const UINT64_MAX = 18446744073709551615n;
/** How far before a cast `checked(...)` may open and still wrap it. */
const CHECKED_LOOKBACK_CHARS = 32;

const TYPES: Record<string, NumericType> = {
  sbyte: { min: INT8_MIN, max: INT8_MAX, signed: true },
  byte: { min: 0n, max: UINT8_MAX, signed: false },
  short: { min: INT16_MIN, max: INT16_MAX, signed: true },
  ushort: { min: 0n, max: UINT16_MAX, signed: false },
  int: { min: INT32_MIN, max: INT32_MAX, signed: true },
  uint: { min: 0n, max: UINT32_MAX, signed: false },
  long: { min: INT64_MIN, max: INT64_MAX, signed: true },
  ulong: { min: 0n, max: UINT64_MAX, signed: false },
  char: { min: 0n, max: UINT16_MAX, signed: false },
};

const NUMERIC_NAMES = Object.keys(TYPES);
const TYPE_ALT: Record<string, string> = { Int32: "int", UInt32: "uint", Byte: "byte", SByte: "sbyte", Int64: "long", UInt64: "ulong", Int16: "short", UInt16: "ushort" };

/** Mask comment lines that suppress a cast, but only with a reason (1-based line). */
function hasReasonedSuppression(lines: string[], lineOneBased: number): boolean {
  for (let i = Math.max(0, lineOneBased - 2); i < Math.min(lines.length, lineOneBased); i += 1) {
    const m = lines[i].match(/\/\/\s*xp-gate-ignore\s+cast\s*:\s*(\S+)/i);
    if (m) return true;
  }
  return false;
}

/** Whether the current position starts a comment token. */
function commentKind(src: string, i: number): "line" | "block" | null {
  if (src[i] !== "/") return null;
  if (src[i + 1] === "/") return "line";
  if (src[i + 1] === "*") return "block";
  return null;
}

/** Consume a line or block comment, preserving character offsets/newlines. */
function consumeComment(src: string, i: number, kind: "line" | "block", state: { block: boolean }): { out: string; i: number } {
  if (kind === "line") {
    let out = "";
    while (i < src.length && src[i] !== "\n") { out += " "; i += 1; }
    return { out, i };
  }
  state.block = true;
  return { out: "  ", i: i + 2 };
}

/** Strip line and block comments while preserving character offsets/newlines. */
function blockCommentChar(src: string, i: number, state: { block: boolean }): { out: string; i: number } | null {
  if (!state.block) return null;
  if (src[i] === "*" && src[i + 1] === "/") {
    state.block = false;
    return { out: "  ", i: i + 2 };
  }
  return { out: src[i] === "\n" ? "\n" : " ", i: i + 1 };
}

function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const state = { block: false };
  while (i < src.length) {
    const block = blockCommentChar(src, i, state);
    if (block) { out += block.out; i = block.i; continue; }
    const kind = commentKind(src, i);
    if (kind) { const step = consumeComment(src, i, kind, state); out += step.out; i = step.i; continue; }
    out += src[i];
    i += 1;
  }
  return out;
}

/** Resolve a C# alias (Int32 -> int) to a canonical numeric name. */
function canonical(name: string): string | undefined {
  const n = TYPE_ALT[name] ?? name;
  return Object.prototype.hasOwnProperty.call(TYPES, n) ? n : undefined;
}

/**
 * Build a symbol table of variable name -> numeric type from declarations.
 * Covers: `(uint u)`, `uint u = ...`, `private uint u;`, `uint u, v;`.
 */
function buildSymbols(lines: string[]): Map<string, string> {
  const symbols = new Map<string, string>();
  const declRe = new RegExp(`\\b(${NUMERIC_NAMES.join("|")}|Int32|UInt32|Int64|UInt64|Int16|UInt16|Byte|SByte)\\b\\s+([A-Za-z_]\\w*)\\b`, "g");
  for (const line of lines) {
    declRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(line)) !== null) {
      const t = canonical(m[1]);
      if (t) symbols.set(m[2], t);
    }
  }
  return symbols;
}

/** True when the operand text is a constant literal or a bit-mask expression. */
function isExemptOperand(operand: string): boolean {
  const o = operand.trim();
  // Numeric literal (with optional suffix L/U/etc), or a bitwise-and mask.
  if (/^[+-]?\d[\d_]*(?:[UuLl]*)(\.\d+)?$/.test(o)) return true;
  if (/&\s*0[xX][0-9a-fA-F]+/.test(o) || /&\s*0[bB][01]+/.test(o) || /&\s*\d+/.test(o)) return true;
  return false;
}

/** True when the cast at `index` is wrapped in checked(...). */
function isCheckedContext(clean: string, index: number): boolean {
  const before = clean.slice(Math.max(0, index - CHECKED_LOOKBACK_CHARS), index);
  return /checked\s*\(\s*$/.test(before);
}

/**
 * Audit one C# source string. Returns the dangerous casts with line numbers.
 */
function isUnsignedToSigned(srcType: NumericType, dstType: NumericType): boolean {
  return !srcType.signed && dstType.signed && srcType.max > dstType.max;
}

function isNarrowing(srcType: NumericType, dstType: NumericType): boolean {
  return srcType.max > dstType.max;
}

function isSignedToUnsigned(srcType: NumericType, dstType: NumericType): boolean {
  return srcType.signed && srcType.min < 0n && !dstType.signed;
}

function castRule(srcType: NumericType, dstType: NumericType): CastViolation["rule"] | undefined {
  if (isUnsignedToSigned(srcType, dstType)) return "unsigned-to-signed";
  if (isNarrowing(srcType, dstType)) return "narrowing";
  return isSignedToUnsigned(srcType, dstType) ? "signed-to-unsigned" : undefined;
}

function castMessage(rule: CastViolation["rule"], from: string, to: string): string {
  const messages: Record<CastViolation["rule"], string> = {
    "unsigned-to-signed": `Unsafe cast ${from} -> ${to}: target cannot hold the full unsigned range (sign flip risk).`,
    narrowing: `Narrowing cast ${from} -> ${to}: source range exceeds target; truncation possible.`,
    "signed-to-unsigned": `Unsafe cast ${from} -> ${to}: a negative value wraps to a large unsigned number.`,
  };
  return messages[rule];
}

function castLocation(clean: string, match: RegExpExecArray): number {
  return clean.slice(0, match.index).split("\n").length;
}

function isExemptCast(clean: string, rawLines: string[], match: RegExpExecArray, line: number): boolean {
  return isCheckedContext(clean, match.index) || isExemptOperand(match[2]) || hasReasonedSuppression(rawLines, line);
}

function castTypes(clean: string, rawLines: string[], symbols: Map<string, string>, match: RegExpExecArray): { from: string; to: string; line: number } | null {
  const to = canonical(match[1]);
  if (!to) return null;
  const from = symbols.get(match[2]);
  if (!from || from === to) return null;
  const line = castLocation(clean, match);
  return isExemptCast(clean, rawLines, match, line) ? null : { from, to, line };
}

function evaluateCast(clean: string, rawLines: string[], symbols: Map<string, string>, match: RegExpExecArray): CastViolation | null {
  const types = castTypes(clean, rawLines, symbols, match);
  if (!types) return null;
  const rule = castRule(TYPES[types.from], TYPES[types.to]);
  return rule ? { rule, ...types, message: castMessage(rule, types.from, types.to) } : null;
}

/**
 * Audit one C# source string. Returns the dangerous casts with line numbers.
 */
export function auditCasts(source: string): CastViolation[] {
  const rawLines = source.split(/\r?\n/);
  const clean = stripComments(source);
  const symbols = buildSymbols(clean.split(/\r?\n/));
  const violations: CastViolation[] = [];
  const castRe = new RegExp(`\\(\\s*(${NUMERIC_NAMES.join("|")}|Int32|UInt32|Int64|UInt64|Int16|UInt16|Byte|SByte)\\s*\\)\\s*([A-Za-z_]\\w*)`, "g");
  let match: RegExpExecArray | null;
  while ((match = castRe.exec(clean)) !== null) {
    const violation = evaluateCast(clean, rawLines, symbols, match);
    if (violation) violations.push(violation);
  }
  return violations;
}

