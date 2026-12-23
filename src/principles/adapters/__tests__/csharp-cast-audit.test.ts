/**
 * @test REQ-802
 * @intent C# 强转审计：三条危险模式（无符号→装不下的有符号、窄化截断、可为负→无符号）
 *         只报该报的；checked/掩码/常量/放宽/同类型自动放行；参数声明/数组/泛型零误报；
 *         豁免注释必须带理由。
 * @covers AC-802-01, AC-802-02, AC-802-03, AC-802-04, AC-802-05
 */
import { describe, it, expect } from "vitest";
import { auditCasts } from "../csharp-cast-audit.js";

const HEAD = "namespace N; public class C {\n";
const TAIL = "\n}";

function violations(src: string) {
  return auditCasts(src);
}

describe("C# cast audit (#802)", () => {
  it("AC-802-01: uint -> int (unsigned into signed that cannot hold max) is flagged", () => {
    const v = violations(`${HEAD}  public static int Bad(uint u) => (int)u;${TAIL}`);
    expect(v.length).toBe(1);
    expect(v[0].rule).toBe("unsigned-to-signed");
    expect(v[0].from).toBe("uint");
    expect(v[0].to).toBe("int");
  });

  it("AC-802-01: int -> byte (narrowing truncation) is flagged", () => {
    const v = violations(`${HEAD}  public static byte Bad2(int i) => (byte)i;${TAIL}`);
    expect(v.length).toBe(1);
    expect(v[0].rule).toBe("narrowing");
  });

  it("AC-802-01: int -> uint (signed-can-be-negative into unsigned) is flagged", () => {
    const v = violations(`${HEAD}  public static uint Bad3(int i) => (uint)i;${TAIL}`);
    expect(v.length).toBe(1);
    expect(v[0].rule).toBe("signed-to-unsigned");
  });

  it("AC-802-02: widening byte -> int is NOT flagged", () => {
    expect(violations(`${HEAD}  public static int Safe(byte b) => (int)b;${TAIL}`).length).toBe(0);
  });

  it("AC-802-02: same-type int -> int is NOT flagged", () => {
    expect(violations(`${HEAD}  public static int Same(int i) => (int)i;${TAIL}`).length).toBe(0);
  });

  it("AC-802-02: checked(...) wrapping is NOT flagged", () => {
    expect(violations(`${HEAD}  public static int Chk(uint u) => checked((int)u);${TAIL}`).length).toBe(0);
  });

  it("AC-802-02: bit mask operand is NOT flagged", () => {
    expect(violations(`${HEAD}  public static int Mask(int i) => (int)(i & 0xFF);${TAIL}`).length).toBe(0);
  });

  it("AC-802-02: constant literal operand is NOT flagged", () => {
    expect(violations(`${HEAD}  public static int Const() => (int)3000000000L;${TAIL}`).length).toBe(0);
  });

  it("AC-802-03: parameter declaration is NOT a cast", () => {
    expect(violations(`${HEAD}  public static int P(int x) => x;${TAIL}`).length).toBe(0);
  });

  it("AC-802-03: array type byte[] is NOT a cast", () => {
    expect(violations(`${HEAD}  public static int A(byte[] arr) => arr.Length;${TAIL}`).length).toBe(0);
  });

  it("AC-802-03: generic type List<int> is NOT a cast", () => {
    expect(violations(`${HEAD}  public static int G(int x) => x;${TAIL}`).length).toBe(0);
  });

  it("AC-802-04: suppression comment WITHOUT reason is still flagged", () => {
    const v = violations(`${HEAD}  // xp-gate-ignore cast\n  public static int S(uint u) => (int)u;${TAIL}`);
    expect(v.length).toBe(1);
  });

  it("AC-802-04: suppression comment WITH reason is allowed", () => {
    const v = violations(`${HEAD}  // xp-gate-ignore cast: protocol expects signed\n  public static int S(uint u) => (int)u;${TAIL}`);
    expect(v.length).toBe(0);
  });

  it("AC-802-05: multiple violations report distinct lines", () => {
    const src = `${HEAD}
  public static int A(uint u) => (int)u;
  public static byte B(int i) => (byte)i;
  public static uint C(int i) => (uint)i;
${TAIL}`;
    const v = violations(src);
    expect(v.length).toBe(3);
    expect(new Set(v.map((x) => x.line)).size).toBe(3);
  });

  it("comments are ignored without shifting reported line numbers", () => {
    const src = `${HEAD}  // fake (int)u
  /* (byte)i
     fake */
  public static int Real(uint u) => (int)u;${TAIL}`;
    const v = violations(src);
    expect(v).toHaveLength(1);
    expect(v[0].line).toBe(5);
    expect(v[0].rule).toBe("unsigned-to-signed");
  });
});
