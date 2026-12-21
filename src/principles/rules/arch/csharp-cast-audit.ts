/**
 * ARCH-802 (#802) — C# explicit numeric cast audit.
 *
 * Reports the three dangerous cast families with no built-in C# analyzer:
 * unsigned->signed overflow, narrowing truncation, and signed-negative->unsigned.
 * The scan lives in adapters/csharp-cast-audit.ts; this rule reads the file and
 * runs that pure scanner. It only applies to C# files, so other languages are
 * untouched. Kept as a module-level scan (not an adapter method) because
 * CSharpAdapter sits at the class-size ceiling and adding a method trips god/SRP.
 */
import { readFileSync } from "node:fs";
import { Rule, Violation, Severity } from "../../types";
import { getActiveConfig } from "../../config";
import { readSeverity } from "./shared";
import { auditCasts } from "../../adapters/csharp-cast-audit";

const RULE_ID = "arch.csharp-cast-audit";

/** Only C# sources are scanned; other languages are a no-op. */
function isCSharp(file: string): boolean {
  return /\.csx?$/i.test(file);
}

export const csharpCastAuditRule: Rule = {
  id: RULE_ID,
  name: "C# Numeric Cast Audit Rule (R21-csharp)",
  threshold: 0,
  severity: "warning",
  check: (file: string, _adapter: unknown): Violation[] => {
    if (!isCSharp(file)) return [];
    const severity: Severity = readSeverity(getActiveConfig().rules.arch, "csharpCastAudit", "warning");
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      // Unreadable file is a legitimate no-data case, not a rule bug.
      return [];
    }
    return auditCasts(source).map((c) => ({
      file,
      line: c.line,
      ruleId: RULE_ID,
      message: c.message,
      severity,
    }));
  },
};
