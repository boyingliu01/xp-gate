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
  readonly min: number;
  readonly max: number;
  readonly signed: boolean;
}

// Java/C# integer ranges. JS numbers cannot hold ulong maxima exactly; the
// audit stores a float approximation but only uses ordering comparisons, which
// remain correct for the decisions made here.
const TYPES: Record<string, NumericType> = {
  sbyte: { min: -128, max: 127, signed: true },
  byte: { min: 0, max: 255, signed: false },
  short: { min: -32768, max: 32767, signed: true },
  ushort: { min: 0, max: 65535, signed: false },
  int: { min: -2147483648, max: 2147483647, signed: true },
  uint: { min: 0, max: 4294967295, signed: false },
  long: { min: -9223372036854775808, max: 9223372036854775807, signed: true },
  ulong: { min: 0, max: 18446744073709551615, signed: false },
  char: { min: 0, max: 65535, signed: false },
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

/** Strip line and block comments while preserving character offsets/newlines. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let inBlock = false;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (inBlock) {
      if (c === "*" && n === "/") { out += "  "; i += 2; inBlock = false; }
      else { out += c === "\n" ? "\n" : " "; i += 1; }
      continue;
    }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") { out += " "; i += 1; } continue; }
    if (c === "/" && n === "*") { out += "  "; i += 2; inBlock = true; continue; }
    out += c;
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
  const before = clean.slice(Math.max(0, index - 32), index);
  return /checked\s*\(\s*$/.test(before);
}

/**
 * Audit one C# source string. Returns the dangerous casts with line numbers.
 */
export function auditCasts(source: string): CastViolation[] {
  const rawLines = source.split(/\r?\n/);
  const clean = stripComments(source);
  const cleanLines = clean.split(/\r?\n/);
  const symbols = buildSymbols(cleanLines);
  const violations: CastViolation[] = [];

  const castRe = new RegExp(`\\(\\s*(${NUMERIC_NAMES.join("|")}|Int32|UInt32|Int64|UInt64|Int16|UInt16|Byte|SByte)\\s*\\)\\s*([A-Za-z_]\\w*)`, "g");
  let match: RegExpExecArray | null;
  while ((match = castRe.exec(clean)) !== null) {
    const to = canonical(match[1]);
    const operand = match[2];
    if (!to) continue;
    // A declaration `(int x)` has the identifier INSIDE the parens; our regex
    // requires `)` then an identifier, so `(int x)` cannot match. Array/generic
    // forms (`byte[]`, `List<int>`) also do not match the strict cast shape.
    const from = symbols.get(operand);
    if (!from || from === to) continue; // same type / unresolved => skip

    // Violation.line is 1-based: text before the cast ends with N newlines,
    // so the cast sits on line N+1.
    const line = clean.slice(0, match.index).split("\n").length;
    if (isCheckedContext(clean, match.index)) continue;
    if (isExemptOperand(match[2])) continue;
    if (hasReasonedSuppression(rawLines, line)) continue;

    const srcType = TYPES[from];
    const dstType = TYPES[to];
    let rule: CastViolation["rule"] | undefined;

    if (!srcType.signed && dstType.signed && srcType.max > dstType.max) {
      rule = "unsigned-to-signed";
    } else if (srcType.max > dstType.max) {
      rule = "narrowing";
    } else if (srcType.signed && srcType.min < 0 && !dstType.signed) {
      rule = "signed-to-unsigned";
    }

    if (rule) {
      const messages: Record<CastViolation["rule"], string> = {
        "unsigned-to-signed": `Unsafe cast ${from} -> ${to}: target cannot hold the full unsigned range (sign flip risk).`,
        narrowing: `Narrowing cast ${from} -> ${to}: source range exceeds target; truncation possible.`,
        "signed-to-unsigned": `Unsafe cast ${from} -> ${to}: a negative value wraps to a large unsigned number.`,
      };
      violations.push({ rule, from, to, line, message: messages[rule] });
    }
  }
  return violations;
}
