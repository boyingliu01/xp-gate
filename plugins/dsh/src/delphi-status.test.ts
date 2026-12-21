/**
 * @test REQ-978
 * @intent DSH 状态面板：展示生效配置来源与三席、requested/resolved 及证据来源；
 *         缺席/超时/重复 ID/密钥不得显示为已通过；网关不可观测的 resolved 明确标未验证。
 * @covers AC-978-01, AC-978-02, AC-978-03, AC-978-04
 */
import { describe, it, expect } from "vitest";
import { buildDelphiStatus, DelphiStatusInput } from "./delphi-status.js";

function base(over: Partial<DelphiStatusInput> = {}): DelphiStatusInput {
  return {
    configSource: "settings",
    activeProfile: "default",
    seats: [
      { role: "architecture", model: "g-deepseek-v4-pro" },
      { role: "technical", model: "g-hy4" },
      { role: "feasibility", model: "g-gpt-6.1" },
    ],
    ...over,
  };
}

describe("delphi status snapshot (#978)", () => {
  it("AC-978-01: reports config source and three seats", () => {
    const s = buildDelphiStatus(base());
    expect(s.configSource).toBe("settings");
    expect(s.seats.length).toBe(3);
    expect(s.seats[0].role).toBe("architecture");
    expect(s.seats[0].requestedModel).toBe("g-deepseek-v4-pro");
  });

  it("AC-978-02: resolved model is 'unverified' when no gateway observation", () => {
    const s = buildDelphiStatus(base());
    expect(s.seats[0].resolvedVerified).toBe(false);
    expect(s.seats[0].resolvedModel).toBe("unverified");
    expect(s.seats[0].evidenceSource).toBe("none");
  });

  it("AC-978-02: gateway-observed route is marked verified", () => {
    const s = buildDelphiStatus(base({ observedRoutes: { architecture: "g-deepseek-v4-pro" } }));
    expect(s.seats[0].resolvedVerified).toBe(true);
    expect(s.seats[0].resolvedModel).toBe("g-deepseek-v4-pro");
    expect(s.seats[0].evidenceSource).toBe("gateway");
  });

  it("AC-978-02: requested vs resolved mismatch produces a warning", () => {
    const s = buildDelphiStatus(base({ observedRoutes: { architecture: "g-other-model" } }));
    expect(s.warnings.some((w) => w.includes("architecture") && w.includes("route mismatch"))).toBe(true);
  });

  it("AC-978-03: duplicate model IDs produce a warning, never a pass", () => {
    const s = buildDelphiStatus(base({ seats: [
      { role: "architecture", model: "same" },
      { role: "technical", model: "same" },
      { role: "feasibility", model: "third" },
    ] }));
    expect(s.warnings.some((w) => w.toLowerCase().includes("duplicate"))).toBe(true);
  });

  it("AC-978-03: missing model id produces a warning", () => {
    const s = buildDelphiStatus(base({ seats: [
      { role: "architecture", model: "" },
      { role: "technical", model: "b" },
      { role: "feasibility", model: "c" },
    ] }));
    expect(s.warnings.some((w) => w.includes("missing"))).toBe(true);
  });

  it("AC-978-01: secret is never in the snapshot, only whether it is a reference", () => {
    const s = buildDelphiStatus(base({ apiKey: "sk-literal-secret-should-never-appear" } as DelphiStatusInput));
    expect(JSON.stringify(s)).not.toContain("sk-literal-secret");
    expect(s.apiKeyIsReference).toBe(false); // literal key flagged
  });

  it("AC-978-04: evidence verdict/consensus is surfaced when present", () => {
    const s = buildDelphiStatus(base({ evidence: {
      verdict: "APPROVED", consensusRatio: 0.92, commit: "abc1234", branch: "main",
      seats: [{ role: "architecture", model: "g-deepseek-v4-pro", resolved: "" }],
    } }));
    expect(s.evidence).not.toBeNull();
    expect(s.evidence!.verdict).toBe("APPROVED");
    expect(s.evidence!.consensusRatio).toBe(0.92);
  });

  it("AC-978-04: absent evidence is reported as not-reviewed, not passed", () => {
    const s = buildDelphiStatus(base());
    expect(s.evidence).toBeNull();
    expect(s.warnings.some((w) => w.toLowerCase().includes("no review evidence"))).toBe(true);
  });

  it("AC-978-03: timeout / absent observed route is unverified with a warning", () => {
    const s = buildDelphiStatus(base({ observedRoutes: { architecture: "TIMEOUT" } }));
    expect(s.seats[0].resolvedVerified).toBe(false);
    expect(s.warnings.some((w) => w.toLowerCase().includes("timeout"))).toBe(true);
  });
});
