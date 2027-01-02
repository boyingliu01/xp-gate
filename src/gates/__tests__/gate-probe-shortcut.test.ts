/**
 * Tests for REQ-GATE-PROBE-SHORTCUT — gate input short-circuit (2026-11-09 handoff, P0-A/P0-B).
 *
 * @test REQ-GATE-PROBE-SHORTCUT
 * @intent A gate must decide "is there anything to check?" BEFORE it pays for a tool
 *         probe. On a project with no matching input the probe cost buys no information
 *         about the code. Proving this requires asserting on WHAT WAS SPAWNED — asserting
 *         only on the verdict cannot distinguish "cheap skip" from "expensive skip".
 *         Every short-circuit is paired with a "must NOT be short-circuited" case,
 *         because a filter written against the project instead of the change set
 *         produces "claims to have checked, checked nothing" (#615/#728 family).
 * @covers AC-GATE-PROBE-01 (no semgrep probe when no semgrep-supported file changed)
 * @covers AC-GATE-PROBE-02 (semgrep still probed+called when supported files changed)
 * @covers AC-GATE-PROBE-05 (npx fallback probe is off unless XP_GATE_NPX_PROBE=1)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';

vi.mock('child_process', () => ({
  spawnSync: vi.fn(),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: { ...actual, existsSync: vi.fn(), appendFileSync: vi.fn(), mkdirSync: vi.fn() },
    existsSync: vi.fn(),
    appendFileSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

import { spawnSync } from 'child_process';
import { runGate9 } from '../gate-9';
import { isToolAvailable } from '../common';

const mockSpawnSync = vi.mocked(spawnSync);
const mockExistsSync = vi.mocked(fs.existsSync);


/** Every command string spawnSync was called with, in order. */
function spawnedCommands(): string[] {
  return mockSpawnSync.mock.calls.map((c) => String(c[0]));
}


/** True when any spawn was the npx fallback probe. */
function spawnedNpx(): boolean {
  return spawnedCommands().some((c) => /(^|[\\/])npx(\.cmd)?$/i.test(c) || c === 'npx');
}

/** A spawn result that means "tool found on PATH". */
function found(toolPath: string) {
  return {
    status: 0, stdout: `${toolPath}\n`, stderr: '', pid: 1,
    output: ['', `${toolPath}\n`, ''], signal: null,
  } as any;
}

/** A spawn result that means "nothing found / failed". */
function notFound() {
  return { status: 1, stdout: '', stderr: '', pid: 1, output: ['', '', ''], signal: null } as any;
}

const ORIGINAL_NPX = process.env.XP_GATE_NPX_PROBE;

beforeEach(() => {
  vi.clearAllMocks();
  mockExistsSync.mockReturnValue(false);
  delete process.env.XP_GATE_NPX_PROBE;
});

afterEach(() => {
  if (ORIGINAL_NPX === undefined) delete process.env.XP_GATE_NPX_PROBE;
  else process.env.XP_GATE_NPX_PROBE = ORIGINAL_NPX;
});

// ─────────────────────────────────────────────────────────────
// AC-GATE-PROBE-01 — gate-9 must not probe when there is nothing to scan
// ─────────────────────────────────────────────────────────────
describe('AC-GATE-PROBE-01: gate-9 does not probe semgrep when no supported file changed', () => {
  it('performs ZERO spawns and reports SKIP for a change set of unsupported files', () => {
    mockSpawnSync.mockReturnValue(notFound());

    const result = runGate9({ changedFiles: ['README.md', 'data.json'], projectLang: 'typescript' });

    expect(result.status).toBe('SKIP');
    // The point of the fix: not "skipped after probing" but "never probed".
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('does not spawn npx for the probe even when semgrep is genuinely absent', () => {
    mockSpawnSync.mockReturnValue(notFound());

    runGate9({ changedFiles: ['docs/notes.md'], projectLang: 'typescript' });

    expect(spawnedNpx()).toBe(false);
  });

  it('still reports a semgrep-not-installed WARN (not SKIP) when supported files changed', () => {
    // Guards the neighbouring behaviour: the short-circuit must not turn a real
    // "tool missing" signal into a silent skip for inputs we are supposed to scan.
    mockSpawnSync.mockReturnValue(notFound());

    const result = runGate9({ changedFiles: ['src/app.ts'], projectLang: 'typescript' });

    expect(result.status).toBe('WARN');
    expect(result.messages.some((m) => m.includes('semgrep not installed'))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// AC-GATE-PROBE-02 — the short-circuit must not swallow real input
// ─────────────────────────────────────────────────────────────
describe('AC-GATE-PROBE-02: a supported file must never be short-circuited away', () => {
  const SEMGREP_SUPPORTED = [
    'src/a.ts', 'src/b.tsx', 'src/c.js', 'src/d.jsx', 'src/e.py',
    'src/f.go', 'src/g.java', 'src/h.c', 'src/i.cpp', 'src/j.cs',
    'src/k.rb', 'src/l.php', 'src/m.scala', 'src/n.swift',
  ];

  it.each(SEMGREP_SUPPORTED)('probes semgrep and runs a scan for %s', (file) => {
    mockSpawnSync.mockReturnValueOnce(found('/usr/bin/semgrep'));
    mockSpawnSync.mockReturnValueOnce({
      status: 0, stdout: '{"results":[]}', stderr: '', pid: 1, output: ['', '{"results":[]}', ''], signal: null,
    } as any);

    const result = runGate9({ changedFiles: [file], projectLang: 'typescript' });

    expect(result.status).toBe('PASS');
    // Two spawns: the PATH probe, then the real scan.
    expect(mockSpawnSync.mock.calls.length).toBeGreaterThanOrEqual(2);
    const scanCall = mockSpawnSync.mock.calls.find((c) => Array.isArray(c[1]) && (c[1] as string[]).includes('scan'));
    expect(scanCall, 'semgrep scan must actually be invoked').toBeTruthy();
    // #987: the file is scanned as a directory target + --include basename so
    // .semgrepignore stays effective. The raw path must NOT be a target.
    const args = scanCall![1] as string[];
    expect(args).toContain(`--include=${file.split('/').pop()}`);
    expect(args).not.toContain(file);
  });

  it('probes when the supported file is the ONLY entry in a large change set', () => {
    mockSpawnSync.mockReturnValueOnce(found('/usr/bin/semgrep'));
    mockSpawnSync.mockReturnValueOnce({
      status: 0, stdout: '{"results":[]}', stderr: '', pid: 1, output: ['', '{"results":[]}', ''], signal: null,
    } as any);

    const docs = Array.from({ length: 200 }, (_, i) => `docs/page-${i}.md`);
    const result = runGate9({ changedFiles: [...docs, 'src/one.ts'], projectLang: 'typescript' });

    expect(result.status).toBe('PASS');
  });
});

// ─────────────────────────────────────────────────────────────
// AC-GATE-PROBE-05 — npx fallback probe off by default
// ─────────────────────────────────────────────────────────────
describe('AC-GATE-PROBE-05: the npx fallback probe is opt-in', () => {
  it('never spawns npx when XP_GATE_NPX_PROBE is unset', () => {
    mockSpawnSync.mockReturnValue(notFound());

    isToolAvailable('semgrep', '/some/project');

    expect(spawnedNpx()).toBe(false);
  });

  it('never spawns npx when XP_GATE_NPX_PROBE=0', () => {
    process.env.XP_GATE_NPX_PROBE = '0';
    mockSpawnSync.mockReturnValue(notFound());

    isToolAvailable('some-uninstalled-tool', '/some/project');

    expect(spawnedNpx()).toBe(false);
  });

  it('spawns npx when XP_GATE_NPX_PROBE=1 (opt-in still works)', () => {
    process.env.XP_GATE_NPX_PROBE = '1';
    mockSpawnSync.mockImplementation(((cmd: string) => {
      if (String(cmd).includes('npx')) return found('npx some-tool');
      return notFound();
    }) as any);

    const result = isToolAvailable('some-uninstalled-tool', '/some/project');

    expect(spawnedNpx()).toBe(true);
    expect(result.via).toBe('npx');
  });

  it('PATH hits do not consult npx at all, even when the opt-in is on', () => {
    process.env.XP_GATE_NPX_PROBE = '1';
    mockSpawnSync.mockImplementation(((cmd: string) => {
      if (String(cmd).includes('npx')) return notFound();
      return found('/usr/bin/semgrep');
    }) as any);

    const result = isToolAvailable('semgrep', '/some/project');

    expect(result.via).toBe('path');
    expect(spawnedNpx()).toBe(false);
  });
});
