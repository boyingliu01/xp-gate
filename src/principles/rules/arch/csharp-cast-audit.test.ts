/**
 * @test REQ-802
 * @intent C# cast-audit rule reads C# source, maps each dangerous cast to a
 *         Violation with the rule id and configured severity, and is a no-op
 *         for non-C# files or unreadable files.
 * @covers AC-802-01, AC-802-02, AC-802-05
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { csharpCastAuditRule } from "./csharp-cast-audit";

describe("arch.csharp-cast-audit rule (#802)", () => {
  const dir = mkdtempSync(join(tmpdir(), "cast-rule-"));
  it("AC-802-01: maps a dangerous cast to a Violation", () => {
    const file = join(dir, "Bad.cs");
    writeFileSync(file, "namespace N; public class C { public static int Bad(uint u) => (int)u; }\n");
    const v = csharpCastAuditRule.check(file, {} as never);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe("arch.csharp-cast-audit");
    expect(v[0].message).toContain("uint -> int");
  });

  it("AC-802-02: safe cast yields no violations", () => {
    const file = join(dir, "Safe.cs");
    writeFileSync(file, "namespace N; public class C { public static int Safe(byte b) => (int)b; }\n");
    expect(csharpCastAuditRule.check(file, {} as never)).toEqual([]);
  });

  it("AC-802-02: non-C# file is a no-op", () => {
    expect(csharpCastAuditRule.check("src/Foo.ts", {} as never)).toEqual([]);
  });

  it("AC-802-05: multiple casts keep distinct lines", () => {
    const file = join(dir, "Multi.cs");
    writeFileSync(file, "namespace N;\npublic class C {\n public static int A(uint u) => (int)u;\n public static uint B(int i) => (uint)i;\n}\n");
    const v = csharpCastAuditRule.check(file, {} as never);
    expect(v.map((x) => x.line)).toEqual([3, 4]);
  });

  it("AC-802-05: unreadable file is a no-data case", () => {
    expect(csharpCastAuditRule.check(join(dir, "missing.cs"), {} as never)).toEqual([]);
  });
});
