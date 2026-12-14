/**
 * Tests for #952 — the per-tool budget must be reachable from the environment.
 * @test REQ-952
 * @intent `--all` asks a tool to measure the whole tracked tree, so the budget is a
 *         property of the repository. The knob must work, and a bad value must keep
 *         the bound rather than removing it.
 * @covers AC-952-05, AC-952-06
 */
import { describe, it, expect, afterEach } from 'vitest';
import { resolveToolTimeoutMs } from '../common-process';

const ORIGINAL = process.env.XP_GATE_TOOL_TIMEOUT_MS;

describe('XP_GATE_TOOL_TIMEOUT_MS', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.XP_GATE_TOOL_TIMEOUT_MS;
    else process.env.XP_GATE_TOOL_TIMEOUT_MS = ORIGINAL;
  });

  it('AC-952-05: honours a positive override', () => {
    process.env.XP_GATE_TOOL_TIMEOUT_MS = '900000';
    expect(resolveToolTimeoutMs()).toBe(900000);
  });

  it('AC-952-06: keeps the 120s default for absent, empty, zero, negative and junk values', () => {
    for (const bad of [undefined, '', '0', '-5', 'abc', 'NaN']) {
      if (bad === undefined) delete process.env.XP_GATE_TOOL_TIMEOUT_MS;
      else process.env.XP_GATE_TOOL_TIMEOUT_MS = bad;
      expect(resolveToolTimeoutMs(), `value ${String(bad)}`).toBe(120000);
    }
  });
});
