/**
 * @test REQ-MUT-005 Go mutation runner
 * @intent Verify GoMutantRunner registration, availability checks, and JSON report parsing
 * @covers AC-MUT-005, AC-MUT-006
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { RunMutationOptions } from '../runners/types';

/** Create a fixture directory, naming the path when it fails. */
function ensureDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create directory ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Write a fixture file, naming the path when it fails. */
function writeFixture(file: string, content: string): void {
  try {
    writeFileSync(file, content);
  } catch (err) {
    throw new Error(`cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * A child-process double whose events the test fires explicitly.
 * `fireStderr` emits on the stderr stream, `fireClose` fires 'close' with a
 * code, `fireError` fires 'error'.
 */
function makeChildDouble(): {
  child: ChildProcess;
  fireClose: (code: number | null) => void;
  fireError: (err: Error) => void;
  fireStderr: (data: Buffer) => void;
} {
  let closeCb: ((code: number | null) => void) | null = null;
  let errorCb: ((err: Error) => void) | null = null;
  let stderrCb: ((data: Buffer) => void) | null = null;
  const child = {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn((_event: string, cb: (data: Buffer) => void) => { stderrCb = cb; }) },
    on: vi.fn((event: string, cb: (arg: never) => void) => {
      if (event === 'close') closeCb = cb as unknown as (code: number | null) => void;
      if (event === 'error') errorCb = cb as unknown as (err: Error) => void;
    }),
    kill: vi.fn(),
    killed: false,
  };
  return {
    child: child as unknown as ChildProcess,
    fireClose: (code) => closeCb!(code),
    fireError: (err) => errorCb!(err),
    fireStderr: (data) => stderrCb!(data),
  };
}

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

describe('GoMutantRunner', () => {
  let GoMutantRunner: typeof import('../runners/go-mutant-runner').GoMutantRunner;
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = join(tmpdir(), `xp-gate-go-test-${Date.now()}`);
    ensureDir(tmpDir);
    GoMutantRunner = (await import('../runners/go-mutant-runner')).GoMutantRunner;
  });

  afterEach(() => {
    try { process.kill(process.pid, 0); } catch { /* noop */ }
  });

  /** Run GoMutantRunner over src/main.go with the standard 60 s / tmpDir options. */
  function runGoMutants(overrides: Partial<RunMutationOptions> = {}) {
    const runner = new GoMutantRunner();
    return runner.run({
      files: ['src/main.go'],
      timeoutMs: 60000,
      cwd: tmpDir,
      ...overrides,
    });
  }

  describe('name and extensions', () => {
    it('should have name "gomutants"', () => {
      const runner = new GoMutantRunner();
      expect(runner.name).toBe('gomutants');
    });

    it('should handle .go extension', () => {
      const runner = new GoMutantRunner();
      expect(runner.extensions).toContain('go');
      expect(runner.extensions).not.toContain('ts');
      expect(runner.extensions).not.toContain('py');
    });
  });

  describe('isAvailable', () => {
    it('should return true when gomutants is installed', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        output: [],
        pid: 0,
        signal: null,
      } as unknown as ReturnType<typeof spawnSync>);

      const runner = new GoMutantRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(true);
      expect(spawnSync).toHaveBeenCalledWith('gomutants', ['--version'], {
        stdio: 'pipe',
        timeout: 5000,
      });
    });

    it('should return false when gomutants is not installed', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 1,
        output: [],
        pid: 0,
        signal: null,
      } as unknown as ReturnType<typeof spawnSync>);

      const runner = new GoMutantRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(false);
    });

    it('should return false when spawnSync throws', async () => {
      vi.mocked(spawnSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });

      const runner = new GoMutantRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(false);
    });
  });

  describe('run', () => {
    it('should spawn gomutants with correct args', async () => {
      const { child, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);

      writeFixture(join(tmpDir, '.gomutants-report.json'), JSON.stringify({
        test_efficacy: 80,
        mutants_total: 10,
        mutants_killed: 8,
        mutants_lived: 2,
        mutants_not_viable: 0,
        mutants_not_covered: 0,
      }));

      const promise = runGoMutants();

      fireClose(0);
      const result = await promise;

      expect(spawn).toHaveBeenCalledWith('gomutants', [
        '--output',
        expect.stringContaining('.gomutants-report.json'),
        '--quiet',
      ], expect.objectContaining({ cwd: tmpDir }));

      expect(result.timedOut).toBe(false);
      expect(result.report!.mutationScore).toBe(80);
      expect(result.report!.nrOfMutants).toBe(10);
      expect(result.report!.nrOfKilledMutants).toBe(8);
      expect(result.report!.nrOfSurvivedMutants).toBe(2);
    });

    it('should return timedOut=true when killed', async () => {
      const { child, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);
      setTimeout(() => fireClose(null), 10);

      const result = await runGoMutants({ timeoutMs: 100 });

      expect(result.timedOut).toBe(true);
      expect(result.report).toBeNull();
    });

    it('should return error when spawn fails', async () => {
      const { child, fireError } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);
      setTimeout(() => fireError(new Error('spawn ENOENT')), 10);

      const result = await runGoMutants();

      expect(result.report).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.error).toBe('spawn ENOENT');
    });

    it('should handle gomutants exit code 10 (below threshold) with report', async () => {
      const { child, fireStderr, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);
      setTimeout(() => {
        fireStderr(Buffer.from('below threshold'));
        fireClose(10);
      }, 10);

      writeFixture(join(tmpDir, '.gomutants-report.json'), JSON.stringify({
        test_efficacy: 45,
        mutants_total: 50,
        mutants_killed: 22,
        mutants_lived: 18,
        mutants_not_covered: 10,
      }));

      const result = await runGoMutants();

      expect(result.timedOut).toBe(false);
      expect(result.report).not.toBeNull();
      expect(result.report!.mutationScore).toBe(45);
      expect(result.error).toBeTruthy();
    });

    it('should return null report when report file does not exist', async () => {
      const { child, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);
      setTimeout(() => fireClose(0), 10);

      const result = await runGoMutants();

      expect(result.report).toBeNull();
      expect(result.timedOut).toBe(false);
    });

    it('should parse files array from report', async () => {
      const { child, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(child);

      writeFixture(join(tmpDir, '.gomutants-report.json'), JSON.stringify({
        test_efficacy: 80,
        mutants_total: 20,
        mutants_killed: 16,
        mutants_lived: 4,
        mutants_not_viable: 0,
        mutants_not_covered: 0,
        files: [
          {
            file_name: 'calculator.go',
            mutations: Array(12).fill({ status: 'KILLED' }).concat(Array(8).fill({ status: 'LIVED' })),
          },
        ],
      }));

      const promise = runGoMutants({ files: ['src/calculator.go'] });

      fireClose(0);
      const result = await promise;

      expect(result.report).not.toBeNull();
      expect(result.report!.files).toBeDefined();
      expect(result.report!.files!['calculator.go'].mutationScore).toBe(60);
      expect(result.report!.files!['calculator.go'].nrOfMutants).toBe(20);
    });
  });
});
