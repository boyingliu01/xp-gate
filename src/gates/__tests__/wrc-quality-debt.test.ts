/**
 * Regression tests for the Windows-Residual-Cleaner internal-quality debt.
 *
 * Three upstream defects turned PowerShell gates into SYS-NOOPs on Windows:
 *   1. gate-3's CLI entry point ran before `POWERSHELL_EXTENSIONS` was
 *      initialized (TDZ ReferenceError) — the whole gate crashed under --run.
 *   2. gate-3 / gate-9 built `Invoke-ScriptAnalyzer -Path 'a','b'` — on Windows
 *      PowerShell 5.1 / PSSA 1.25.0 the Object[] cannot bind to [string], so the
 *      analyzer "failed" and the gate degraded to WARN/unreadable.
 *   3. runPowerShellTool passed a raw `-Command` string through cmd.exe, which
 *      re-parses `|`, `&`, braces and quotes; `-EncodedCommand` then inflated a
 *      52-file command past the 8191-byte cmd.exe ceiling.
 *
 * This file pins all three so the fixes cannot silently rot again.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('child_process', () => ({
  spawnSync: vi.fn(),
  execFileSync: vi.fn(() => '7.4.0\n'),
}));

import { spawnSync } from 'child_process';
import { runPowerShellTool } from '../common';
import { buildPSScriptAnalyzerCommand } from '../gate-9';

const mockSpawnSync = vi.mocked(spawnSync);

describe('WRC internal-quality debt regressions', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('gate-3 CLI entry point is declared after every module-level const it uses', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../gate-3.ts'), 'utf8');
    const entry = src.indexOf("process.argv.includes('--run')");
    const constPos = src.indexOf('const POWERSHELL_EXTENSIONS');
    expect(entry).toBeGreaterThan(-1);
    expect(constPos).toBeGreaterThan(-1);
    // The entry point must come after the const; otherwise --run crashes with
    // "Cannot access 'POWERSHELL_EXTENSIONS' before initialization".
    expect(entry).toBeGreaterThan(constPos);
  });

  it('gate-9 PSSA command iterates paths and always emits a JSON array', () => {
    const cmd = buildPSScriptAnalyzerCommand(['a.ps1', "b'c.ps1"]);
    // Multi-file comma-array binding is the exact shape that fails on PS 5.1.
    expect(cmd).toContain('foreach ($f in @(');
    expect(cmd).toContain('-Path $f');
    expect(cmd).not.toContain("-Path 'a.ps1','b");
    // Piping an empty array to ConvertTo-Json emits nothing; -InputObject emits []
    // so the gate can parse "no findings" as a real verdict.
    expect(cmd).toContain('ConvertTo-Json -InputObject @(');
    expect(cmd).not.toMatch(/\)\s*\|\s*ConvertTo-Json/);
    // A single quote inside a filename must be doubled, not left to break parsing.
    expect(cmd).toContain("'b''c.ps1'");
  });

  it('runPowerShellTool executes via -File on a temp script with no shell', () => {
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
    mockSpawnSync.mockReturnValue({ status: 0, stdout: '[]', stderr: '', pid: 1, output: [], signal: null } as any);

    const result = runPowerShellTool(
      { available: true, exe: 'C:\\pwsh.exe', version: '7.4.0' },
      'Write-Output hi',
      { cwd: 'C:\\work' },
    );

    expect(result.stdout).toBe('[]');
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const [scriptPath, scriptBody] = writeSpy.mock.calls[0] as [string, string];
    expect(scriptPath).toMatch(/xp-gate-ps-.*\.ps1$/);
    expect(scriptBody).toBe('Write-Output hi');
    expect(unlinkSpy).toHaveBeenCalledWith(scriptPath);

    const [cmd, args, opts] = mockSpawnSync.mock.calls[0] as [string, string[], any];
    expect(cmd).toBe('C:\\pwsh.exe');
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-File', scriptPath]);
    expect(opts.shell).toBe(false);
    expect(opts.cwd).toBe('C:\\work');

    writeSpy.mockRestore();
    unlinkSpy.mockRestore();
  });
});
