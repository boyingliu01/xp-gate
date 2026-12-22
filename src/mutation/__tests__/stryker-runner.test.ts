/**
 * @test REQ-MUT-004 Stryker mutation runner
 * @intent Verify StrykerRunner registration, availability checks, Stryker report parsing,
 *         timeout handling, spawn errors, and per-file breakdown
 * @covers AC-MUT-004, AC-MUT-006
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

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

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});


/**
 * A child-process double whose 'close' the test fires explicitly.
 *
 * Ten tests built this object inline. The shared spawn helper registers its
 * listeners inside a Promise, so a test must let the microtask queue drain
 * before firing it -- see `untilClose`.
 */
function makeChildDouble(): {
  child: ChildProcess;
  fireClose: (code: number | null) => void;
} {
  let closeCb: ((code: number | null) => void) | null = null;
  const child = {
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on: vi.fn((event: string, cb: (code: number | null) => void) => {
      if (event === 'close') closeCb = cb;
    }),
    kill: vi.fn(),
    killed: false,
  };
  return {
    child: child as unknown as ChildProcess,
    fireClose: (code) => closeCb!(code),
  };
}

/** Let the shared spawn helper install its listeners before a test fires them. */
async function untilClose(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}


/** Write the Stryker config and a report with the given score breakdown. */
function writeStrykerFixtures(
  dir: string,
  report: { score: number; mutants: number; killed: number; survived: number } | null,
): void {
  writeFixture(join(dir, 'stryker.prepush.conf.json'), '{}');
  if (!report) return;
  writeFixture(join(dir, '.stryker-report.json'), JSON.stringify({
    mutationScore: report.score,
    nrOfMutants: report.mutants,
    nrOfKilledMutants: report.killed,
    nrOfSurvivedMutants: report.survived,
  }));
}

describe('StrykerRunner', () => {
  let StrykerRunner: typeof import('../runners/stryker-runner').StrykerRunner;
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = join(tmpdir(), `xp-gate-stryker-test-${Date.now()}`);
    ensureDir(tmpDir);
    StrykerRunner = (await import('../runners/stryker-runner')).StrykerRunner;
  });

  // ── name and extensions ──────────────────────────────────────────────────────

  describe('name and extensions', () => {
    it('should have name "Stryker"', () => {
      const runner = new StrykerRunner();
      expect(runner.name).toBe('Stryker');
    });

    it('should handle .ts and .tsx extensions', () => {
      const runner = new StrykerRunner();
      expect(runner.extensions).toContain('ts');
      expect(runner.extensions).toContain('tsx');
      expect(runner.extensions).not.toContain('go');
      expect(runner.extensions).not.toContain('py');
    });
  });

  // ── isAvailable ──────────────────────────────────────────────────────────────

  describe('isAvailable', () => {
    it('should return true when npx stryker is available (exit 0)', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        output: [],
        pid: 0,
        signal: null,
      } as unknown as ReturnType<typeof spawnSync>);

      const runner = new StrykerRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(true);
      expect(spawnSync).toHaveBeenCalledWith(
        'npx',
        ['stryker', '--version'],
        expect.objectContaining({ stdio: 'pipe', timeout: 5000 }),
      );
    });

    it('should return false when npx stryker is not installed (non-zero exit)', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 1,
        output: [],
        pid: 0,
        signal: null,
      } as unknown as ReturnType<typeof spawnSync>);

      const runner = new StrykerRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(false);
    });

    it('should return false when spawnSync throws', async () => {
      vi.mocked(spawnSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });

      const runner = new StrykerRunner();
      const result = await runner.isAvailable();
      expect(result).toBe(false);
    });
  });

  // ── run ──────────────────────────────────────────────────────────────────────

  describe('run', () => {
    it('should spawn npx stryker run with correct args and parse valid report', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      writeStrykerFixtures(tmpDir, { score: 75, mutants: 40, killed: 30, survived: 10 });

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts', 'src/b.tsx'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      await untilClose();
      fireClose!(0);
      const result = await promise;

      // #948 REVERSED THIS. It used to assert `--config <path>` followed by one
      // `--mutate` per file -- both wrong, and both fatal in different ways:
      //
      //   `--config` is not an option stryker accepts (the config file is its last
      //   POSITIONAL argument), and a repeated `--mutate` keeps only the last
      //   value, so a 20-file change set mutated one file and reported PASS.
      expect(spawn).toHaveBeenCalledWith(
        'npx',
        [
          'stryker', 'run',
          '--mutate', 'src/a.ts,src/b.tsx',
          join(tmpDir, 'stryker.prepush.conf.json'),
        ],
        // stdin is explicitly ignored: a mutation tool that decides to prompt
        // would otherwise block until the gate times out.
        expect.objectContaining({
          cwd: tmpDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
        }),
      );

      expect(result.timedOut).toBe(false);
      expect(result.report).not.toBeNull();
      expect(result.report!.mutationScore).toBe(75);
      expect(result.report!.nrOfMutants).toBe(40);
      expect(result.report!.nrOfKilledMutants).toBe(30);
      expect(result.report!.nrOfSurvivedMutants).toBe(10);
      expect(result.error).toBeUndefined();
    });

    it('should omit --config when stryker.prepush.conf.json does not exist', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      fireClose!(0);
      await promise;

      expect(spawn).toHaveBeenCalledWith(
        'npx',
        ['stryker', 'run', '--mutate', 'src/a.ts'],
        expect.objectContaining({ cwd: tmpDir }),
      );
    });

    it('should return timedOut=true when child is killed (close code null)', async () => {
      const mockChild = {
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, cb: (code: number | null) => void) => {
          if (event === 'close') setTimeout(() => cb(null), 10);
        }),
        kill: vi.fn(),
        killed: false,
      };
      vi.mocked(spawn).mockReturnValue(mockChild as unknown as ChildProcess);

      const runner = new StrykerRunner();
      const result = await runner.run({
        files: ['src/a.ts'],
        timeoutMs: 100,
        cwd: tmpDir,
      });

      expect(result.timedOut).toBe(true);
      expect(result.report).toBeNull();
    });

    it('should return error when spawn fails (error event)', async () => {
      const mockChild = {
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, cb: (err: Error) => void) => {
          if (event === 'error') setTimeout(() => cb(new Error('spawn ENOENT')), 10);
        }),
        kill: vi.fn(),
        killed: false,
      };
      vi.mocked(spawn).mockReturnValue(mockChild as unknown as ChildProcess);

      const runner = new StrykerRunner();
      const result = await runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      expect(result.report).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.error).toBe('spawn ENOENT');
    });

    it('should include stderr as error on non-zero exit code', async () => {
      let stderrCb: ((d: Buffer) => void) | null = null;
      const mockChild = {
        stdout: { on: vi.fn() },
        stderr: {
          on: vi.fn((_event: string, cb: (d: Buffer) => void) => {
            stderrCb = cb;
          }),
        },
        on: vi.fn((event: string, cb: (code: number) => void) => {
          if (event === 'close') {
            setTimeout(() => {
              if (stderrCb) stderrCb(Buffer.from('mutation score below threshold'));
              cb(1);
            }, 10);
          }
        }),
        kill: vi.fn(),
        killed: false,
      };
      vi.mocked(spawn).mockReturnValue(mockChild as unknown as ChildProcess);

      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify({
        mutationScore: 40,
        nrOfMutants: 50,
        nrOfKilledMutants: 20,
        nrOfSurvivedMutants: 30,
      }));

      const runner = new StrykerRunner();
      const result = await runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      expect(result.timedOut).toBe(false);
      expect(result.report).not.toBeNull();
      expect(result.report!.mutationScore).toBe(40);
      expect(result.error).toContain('mutation score below threshold');
    });

    it('should return null report when .stryker-report.json does not exist', async () => {
      const mockChild = {
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, cb: (code: number) => void) => {
          if (event === 'close') setTimeout(() => cb(0), 10);
        }),
        kill: vi.fn(),
        killed: false,
      };
      vi.mocked(spawn).mockReturnValue(mockChild as unknown as ChildProcess);

      const runner = new StrykerRunner();
      const result = await runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      expect(result.report).toBeNull();
      expect(result.timedOut).toBe(false);
    });
  });

  // ── Report parsing ────────────────────────────────────────────────────────────

  describe('report parsing', () => {
    it('should parse valid Stryker JSON report', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify({
        mutationScore: 88.5,
        nrOfMutants: 100,
        nrOfKilledMutants: 88,
        nrOfSurvivedMutants: 12,
      }));

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      await untilClose();
      fireClose!(0);
      const result = await promise;

      expect(result.report).not.toBeNull();
      expect(result.report!.mutationScore).toBe(88.5);
      expect(result.report!.nrOfMutants).toBe(100);
      expect(result.report!.nrOfKilledMutants).toBe(88);
      expect(result.report!.nrOfSurvivedMutants).toBe(12);
    });

    it('should return null report for invalid JSON', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      writeFixture(join(tmpDir, '.stryker-report.json'), 'not valid json {{{');

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      await untilClose();
      fireClose!(0);
      const result = await promise;

      expect(result.report).toBeNull();
    });

    it('should return null for a report with no aggregate fields (#929)', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify({
        someOtherField: 'value',
      }));

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      await untilClose();
      fireClose!(0);
      const result = await promise;

      // #929 REVERSED THIS. It used to assert `mutationScore === 0` for a report
      // it could not read: `asNumber` returned 0 for absent fields, `isNaN(0)` is
      // false, so the guard below it never fired and "unreadable" became "0%".
      // Gate M then compared that 0% against a 60% threshold and blocked every
      // push -- for Stryker 9 reports, which carry no aggregate fields at all, that
      // was every project. A report that cannot be read is null, not zero.
      expect(result.report).toBeNull();
    });

    it('should parse per-file breakdown from files object', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);

      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify({
        mutationScore: 70,
        nrOfMutants: 30,
        nrOfKilledMutants: 21,
        nrOfSurvivedMutants: 9,
        files: {
          'src/a.ts': {
            mutationScore: 80,
            nrOfMutants: 10,
            nrOfKilledMutants: 8,
            nrOfSurvivedMutants: 2,
          },
          'src/b.tsx': {
            mutationScore: 60,
            nrOfMutants: 20,
            nrOfKilledMutants: 12,
            nrOfSurvivedMutants: 8,
          },
        },
      }));

      const runner = new StrykerRunner();
      const promise = runner.run({
        files: ['src/a.ts', 'src/b.tsx'],
        timeoutMs: 60000,
        cwd: tmpDir,
      });

      await untilClose();
      fireClose!(0);
      const result = await promise;

      expect(result.report).not.toBeNull();
      expect(result.report!.files).toBeDefined();
      expect(result.report!.files!['src/a.ts'].mutationScore).toBe(80);
      expect(result.report!.files!['src/a.ts'].nrOfMutants).toBe(10);
      expect(result.report!.files!['src/a.ts'].nrOfKilledMutants).toBe(8);
      expect(result.report!.files!['src/a.ts'].nrOfSurvivedMutants).toBe(2);
      expect(result.report!.files!['src/b.tsx'].mutationScore).toBe(60);
      expect(result.report!.files!['src/b.tsx'].nrOfMutants).toBe(20);
    });
  });

  describe('#929 Stryker 9 reports have no aggregate fields', () => {
    /**
     * A Stryker 9 report: `files[path].mutants[]` and nothing else.
     *
     * Counts come from the issue's real report, whose CLI score was 72.22%:
     * 144 mutants, 104 killed, 36 survived, 4 no-coverage.
     */
    function stryker9Report() {
      const make = (status: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: String(i), status, mutatorName: 'X' }));
      return {
        schemaVersion: '1.0',
        thresholds: { high: 80, low: 60, break: 0 },
        files: {
          'src/services/stream-message-utils.ts': {
            language: 'typescript',
            source: '...',
            mutants: [...make('Killed', 104), ...make('Survived', 36), ...make('NoCoverage', 4)],
          },
        },
      };
    }

    /**
     * Run the runner against a report written into the fixture directory.
     *
     * @param report the JSON the runner will read
     * @returns the parsed result
     */
    async function runAgainst(report: unknown) {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);
      try {
        writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify(report));
      } catch (err) {
        throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const runner = new StrykerRunner();
      const promise = runner.run({ files: ['src/a.ts'], timeoutMs: 60000, cwd: tmpDir });
      await untilClose();
      fireClose!(0);
      return promise;
    }

    it('AC-929-01: aggregates the score Stryker itself prints, not 0%', async () => {
      const result = await runAgainst(stryker9Report());

      // 104 / 144 = 72.22% -- the number Stryker's own CLI printed, including
      // NoCoverage in the denominator. Reading this report through the legacy
      // path gave 0.0%, which Gate M blocked.
      expect(result.report).not.toBeNull();
      expect(result.report!.mutationScore).toBeCloseTo(72.22, 1);
      expect(result.report!.nrOfMutants).toBe(144);
      expect(result.report!.nrOfKilledMutants).toBe(104);
      expect(result.report!.nrOfSurvivedMutants).toBe(36);
    })

    it('AC-929-02: a legacy report with aggregate fields still parses', async () => {
      // Reverse judgement: the pre-9 shape must keep working.
      const result = await runAgainst({
        mutationScore: 81.5, nrOfMutants: 200, nrOfKilledMutants: 163, nrOfSurvivedMutants: 37,
      });

      expect(result.report!.mutationScore).toBe(81.5);
      expect(result.report!.nrOfMutants).toBe(200);
    })

    it('AC-929-03: Timeout counts as killed, unknown/prototype statuses add nothing', async () => {
      // Stryker's own score treats a mutant the suite could not finish as
      // detected; an unrecognised status must not inflate any bucket. A
      // prototype key (toString/constructor/__proto__) would resolve to an
      // inherited truthy member in a plain-object lookup table -- the Map
      // must treat them as ordinary unknown statuses.
      const statuses = [
        'Killed', 'Timeout', 'Survived', 'NoCoverage', 'FutureStatus',
        'toString', 'constructor', '__proto__',
      ];
      const mutants = statuses.map((status) => ({ id: status, status, mutatorName: 'X' }));
      const result = await runAgainst({
        schemaVersion: '1.0',
        files: { 'src/a.ts': { language: 'typescript', source: '', mutants } },
      });

      const expectedTotal = statuses.length;
      expect(result.report!.nrOfMutants).toBe(expectedTotal);
      expect(result.report!.nrOfKilledMutants).toBe(2); // Killed + Timeout
      expect(result.report!.nrOfSurvivedMutants).toBe(1);
    })
  })

  describe('#948 --mutate takes ONE comma-joined value', () => {
    /**
     * A Stryker 9 report covering every file the run mutated.
     *
     * @param files the files the report should cover
     */
    function reportCovering(files: string[]) {
      const mutants = Array.from({ length: files.length * 2 }, (_, i) => ({ id: String(i), status: 'Killed' }))
      const byFile: Record<string, unknown> = {}
      for (const f of files) byFile[f] = { language: 'typescript', source: '', mutants }
      return { schemaVersion: '1.0', files: byFile }
    }

    it('AC-948-01: several files become one flag, not one flag per file', async () => {
      // Measured on a 20-file change set: `--mutate f1 --mutate f2 ...` keeps only
      // the LAST value, the report covered one file, and Gate M reported PASS over
      // 19 files it never mutated.
      const { child: mockChild, fireClose } = makeChildDouble()
      vi.mocked(spawn).mockReturnValue(mockChild)
      const files = ['src/a.ts', 'src/b.tsx', 'src/c.ts']
      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify(reportCovering(files)))

      const runner = new StrykerRunner()
      const promise = runner.run({ files, timeoutMs: 60000, cwd: tmpDir })
      await untilClose()
      fireClose!(0)
      await promise

      const argv = vi.mocked(spawn).mock.calls.at(-1)![1] as string[]
      expect(argv.filter((a) => a === '--mutate').length).toBe(1)
      const value = argv[argv.indexOf('--mutate') + 1]
      expect(value.split(',')).toEqual(files)
    })

    it('AC-948-02: the config file is the LAST positional, never --config', async () => {
      // `--config` is not an option stryker accepts; its help states the config file
      // is the last positional argument.
      const { child: mockChild, fireClose } = makeChildDouble()
      vi.mocked(spawn).mockReturnValue(mockChild)
      writeFixture(join(tmpDir, 'stryker.prepush.conf.json'), '{}')
      writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify(reportCovering(['src/a.ts'])))

      const runner = new StrykerRunner()
      const promise = runner.run({ files: ['src/a.ts'], timeoutMs: 60000, cwd: tmpDir })
      await untilClose()
      fireClose!(0)
      await promise

      const argv = vi.mocked(spawn).mock.calls.at(-1)![1] as string[]
      expect(argv).not.toContain('--config')
      expect(argv.at(-1)).toBe(join(tmpDir, 'stryker.prepush.conf.json'))
    })

    // Verifies the aggregateFile helper folds each file's Killed/Survived into
    // the running tally and keeps the per-file result consistent.
    it('AC-CCN-BATCH23: folds per-file mutant counts into the aggregate tally', async () => {
      const { child: mockChild, fireClose } = makeChildDouble();
      vi.mocked(spawn).mockReturnValue(mockChild);
      try {
        writeFixture(join(tmpDir, 'stryker.prepush.conf.json'), '{}');
        // Stryker 9 per-file shape: two files with different kill/survive counts.
        writeFixture(join(tmpDir, '.stryker-report.json'), JSON.stringify({
          schemaVersion: '1.0',
          files: {
            'src/a.ts': { language: 'typescript', source: '', mutants: [
              { id: '1', status: 'Killed', mutatorName: 'X' },
              { id: '2', status: 'Survived', mutatorName: 'X' },
            ] },
            'src/b.ts': { language: 'typescript', source: '', mutants: [
              { id: '3', status: 'Killed', mutatorName: 'X' },
              { id: '4', status: 'Killed', mutatorName: 'X' },
            ] },
          },
        }));
      } catch (err) {
        throw new Error(`could not write stryker fixtures: ${err instanceof Error ? err.message : String(err)}`);
      }

      const runner = new StrykerRunner();
      const promise = runner.run({ files: ['src/a.ts', 'src/b.ts'], timeoutMs: 60000, cwd: tmpDir });
      await untilClose();
      fireClose!(0);
      const result = await promise;

      expect(result.report!.nrOfMutants).toBe(4);
      expect(result.report!.nrOfKilledMutants).toBe(3);
      expect(result.report!.nrOfSurvivedMutants).toBe(1);
      expect(result.report!.files!['src/a.ts'].nrOfKilledMutants).toBe(1);
      expect(result.report!.files!['src/b.ts'].nrOfKilledMutants).toBe(2);
    });
  })
});
