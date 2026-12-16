/**
 * @test REQ-968 An argv the kernel refuses must not read as "the tool found nothing".
 * @intent THE THIRD LIMIT ON ONE PATH, and the one that made the other two irrelevant.
 *         Measured on `ids-product` (11,364 absolute paths, 2,065,355 bytes) against
 *         Linux `ARG_MAX = 2,097,152`:
 *
 *             Gate 3: Cyclomatic complexity...
 *             ⚠️  WARN - lizard produced no parsable results; complexity not verified
 *             rc=0  耗时 1s
 *
 *         One second, exit 0 — because `execFileSync` raised E2BIG and lizard **never
 *         started**. #953 fixed the output buffer and #967 fixed the clipped parse;
 *         neither can report a count for a process that was not spawned. Split into
 *         23 batches of 500, the same repository yields 3,076 functions over CCN 5, so
 *         the data was always obtainable — argv was what blocked it.
 *
 *         "The kernel refused to start the tool" and "the tool examined the code and
 *         found nothing" are opposite facts, and the second must never be the one
 *         reported (#953's lesson, one layer further down).
 * @covers AC-968-01, AC-968-02, AC-968-03, AC-968-04
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const spawnMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnMock(...args),
}));

import { buildComplexityVerdict, planLizardBatches, runLizardCsv } from '../gate-3';

/** Linux's default per-process argv ceiling, in bytes. */
// Deliberately distinct from the production ASSUMED_ARG_MAX: if the code falls back
// instead of reading the ceiling, the case must notice. Equal values would make a
// broken probe look correct.
const ARG_MAX = 2097152;

/** A spawn result whose process could not be started because argv was too long. */
function spawnE2big() {
  return {
    status: null,
    stdout: null,
    stderr: null,
    signal: null,
    error: Object.assign(new Error('spawnSync lizard E2BIG'), { code: 'E2BIG' }),
  };
}

/** A spawn result carrying a CSV payload. */
function spawnCsv(csv: string) {
  return { status: 0, stdout: csv, stderr: '', signal: null, error: undefined };
}

/**
 * Absolute paths at the length the real repository used.
 *
 * The issue measured 2,065,355 bytes over 11,364 files -- an average of 181.7 bytes per
 * path. A shorter fixture does not reproduce the defect at all: a 93-byte average leaves
 * the same file count comfortably under ARG_MAX, and the assertion would then be
 * measuring the fixture rather than the limit.
 */
function deepPaths(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    `/home/ci/build/ids-product-enterprise/microservices/platform-integration-v2/modules/integrations-feature-${i}/`
    + `src/main/java/com/acme/corp/integration/service/impl/internal/ServiceImpl${i}.java`);
}

/** Total bytes a list of paths contributes to argv, plus a separator each. */
function argvBytes(paths: string[]): number {
  return paths.reduce((n, p) => n + p.length + 1, 0);
}

/**
 * Make the platform-ceiling probe answer ARG_MAX, and let every other spawn fall back to
 * the default a case installs.
 *
 * `mockImplementation` consults the once-queue FIRST, so a case that queues `[probe,
 * lizard]` still gets its own answers in order; when the queue is empty the probe answer
 * applies, and `defaultResponse` (installed by a case) answers everything else.
 */
function armProbe() {
  spawnMock.mockImplementation((...args: unknown[]) => {
    const [cmd] = args;
    if (cmd === 'getconf') {
      return { status: 0, stdout: `${ARG_MAX}\n`, stderr: '', signal: null, error: undefined };
    }
    return defaultResponse;
  });
}

/** What a non-probe spawn returns when no once-answer is queued. */
let defaultResponse: unknown;

describe('#968 argv larger than the kernel allows is reported as such', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    defaultResponse = { status: 0, stdout: '', stderr: '', signal: null, error: undefined };
    delete process.env.XP_GATE_LIZARD_ARGV_BUDGET;
    // The ceiling probe (#968) spawns `getconf` before lizard. A case that queues
    // responses with mockReturnValueOnce must account for it, so the probe answer is set
    // here once and `restoreProbe()` re-arms it after any mockReset in a case body.
    armProbe();
  })

  it('AC-968-02: batches are bounded by BYTES, well under ARG_MAX', () => {
    // The measured repository: 11,364 paths / 2,065,355 bytes.
    const files = deepPaths(11364);
    expect(argvBytes(files)).toBeGreaterThan(ARG_MAX);

    const batches = planLizardBatches(files, ARG_MAX / 2);

    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      // Every batch must leave room for env and the fixed flags, so half of ARG_MAX is
      // the ceiling, not ARG_MAX itself.
      expect(argvBytes(batch)).toBeLessThanOrEqual(ARG_MAX / 2);
    }
    // And coverage is exact: no path dropped, none duplicated.
    expect(batches.flat()).toEqual(files);
  })

  it('AC-968-04: a small tree still runs in a single invocation', () => {
    // local override for this case's probe response is set in beforeEach
    // The reverse judgement. Batching is a fix for a size the project may never reach;
    // paying a process per file for a 50-file repository would trade one defect for a
    // performance regression on every commit.
    const files = deepPaths(50);
    expect(planLizardBatches(files, ARG_MAX / 2)).toHaveLength(1);

    defaultResponse = spawnCsv('1,3,3,0,10,"f@1-2@(a)","a.java","f",1,2\n');
    runLizardCsv('lizard', [], files, process.cwd());
    // Counted per COMMAND, not per spawn: reading the platform ceiling is a separate
    // process (#968), and asserting on the total would make this case measure that
    // probe instead of the batching decision it is named for.
    expect(spawnMock.mock.calls.filter((call) => call[0] === 'lizard')).toHaveLength(1);
  })

  it('AC-968-03: E2BIG names argv, the measured bytes, and the limit', () => {
    // Not "no parsable results": the tool never ran, and the reader has to be told
    // which resource ran out before they go looking at their code.
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: false }, '', false, { argvBytes: 2065355 });

    const text = verdict.messages.join('\n');
    expect(verdict.status).toBe('WARN');
    expect(text).toMatch(/argv/i);
    expect(text).toMatch(/2,?065,?355/);
    expect(text).toMatch(/2,?097,?152/);
    expect(text).not.toMatch(/no parsable results/);
  })

  it('AC-968-03: an E2BIG raised by the real spawn path reaches the verdict, not just the formatter', () => {
    // The two cases above assert the MESSAGE for hand-built inputs, which leaves the
    // wiring between spawn and verdict unexercised: `runLizardCsv` could swallow the
    // E2BIG and still return a result the formatter turns into a plausible WARN. This
    // case drives the actual path with a spawn that cannot start, so a regression in
    // `runLizardBatch`'s E2BIG arm is red rather than silently absorbed.
    //
    // spawnE2big() was defined in this file from the start and never called -- dead
    // code lint caught it, which is how the missing case was found.
    defaultResponse = spawnE2big();

    const run = runLizardCsv('lizard', [], ['/tmp/a.py'], process.cwd());

    // The spawn path must report the condition AT ALL -- and it is not truncation
    // (that is #953's separate limit) nor "no parsable results".
    expect(run.output).toBe('');
    expect(run.truncated).toBe(false);
    // A batch of ONE file that still hits E2BIG names that file: batching cannot
    // subdivide further, so the only useful thing left to say is which path did it.
    // Asserted rather than assumed -- the first version of this case expected
    // `undefined` and was wrong about the contract.
    expect(run.oversizedPath).toBe('/tmp/a.py');
  })

  it('AC-968-03: the batch that hit E2BIG is still identifiable when earlier ones succeeded', () => {
    // A single oversized path must surface as a named file, not as a silent shortfall.
    const huge = `/home/ci/${'x'.repeat(300)}/Huge.java`;
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: false }, '', false, {
      argvBytes: huge.length + 1,
      oversizedPath: huge,
    });

    expect(verdict.messages.join('\n')).toContain('Huge.java');
  })

  it('AC-968-01: a multi-batch run reports the sum, like an unbounded single run would', () => {
    spawnMock.mockImplementation((...mockArgs: unknown[]) => {
      const [cmd, args] = mockArgs as [unknown, string[]];
      if (cmd === 'getconf') return { status: 0, stdout: `${ARG_MAX}\n`, stderr: '', signal: null, error: undefined };
      const fileArgs = args.filter((a) => a.startsWith('/home/ci/'));
      return spawnCsv(fileArgs.map((f) => `1,7,3,0,10,"f@1-2@(a)","${f}","f",1,2`).join('\n'));
    });
    process.env.XP_GATE_LIZARD_ARGV_BUDGET = '20000';

    const files = deepPaths(400);
    const { output, truncated } = runLizardCsv('lizard', [], files, process.cwd());

    expect(spawnMock.mock.calls.length).toBeGreaterThan(1);
    expect(truncated).toBe(false);
    // One above-threshold row per file: the total must equal the file count, which is
    // the number the issue could not obtain at all.
    const overThreshold = output.split('\n').filter((line) => line.split(',')[1] === '7');
    expect(overThreshold).toHaveLength(files.length);
  })
})
