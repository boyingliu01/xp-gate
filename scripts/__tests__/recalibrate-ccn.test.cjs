/**
 * @test REQ-CCN-RECALIBRATE
 * @intent The ratchet compares each function's measured CCN against `.ccn-baseline.json`.
 *         A value LOWER than the function can possibly reach turns the ratchet into a
 *         permanent block: no code change can satisfy it, and the only escape is to edit
 *         the baseline by hand -- which is exactly what a ratchet is supposed to prevent.
 *
 *         This repository has a class of those, and they were hidden until the locator
 *         was fixed. `findDeclarationLine` accepted `name(` at the start of ANY line,
 *         so a CALL statement at column 0 won the scan: `showHelp();` inside parseArgs
 *         made showHelp resolve to that 90-line neighbour, and `warn(...)` made warn
 *         resolve to readConfigObject. Graded under the wrong body, many functions
 *         looked cheaper than their baseline and the drift never surfaced.
 *
 *         Fixing the locator exposed 20 functions. Some are genuinely more complex than
 *         recorded and should be simplified; others are validation functions built as a
 *         run of `if (!x) fail(...)` guards, where each guard IS one branch and the shape
 *         is the requirement, not the defect. Compressing those to satisfy a stale number
 *         would trade correct code for a green light.
 *
 *         So the baseline is recalibrated for exactly the affected entries, via a tool
 *         that RECORDS WHY. A bare JSON edit would be indistinguishable from someone
 *         quietly raising a limit to get a commit through -- the difference between the
 *         two is the audit trail, so the audit trail is what this pins.
 *
 * @covers AC-CCN-RECAL-01 a recalibration carries a reason naming the measurement defect
 * @covers AC-CCN-RECAL-02 the tool only RAISES a value, never lowers one
 * @covers AC-CCN-RECAL-03 anti-vacuity: an entry at or above its measured value is left alone
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const toolPath = path.resolve(__dirname, '..', 'recalibrate-ccn.cjs');

/**
 * Write a temporary project with a baseline and a source file, and return its root.
 *
 * Guarded like production IO: a fixture that silently failed to materialise would make
 * the case assert against an empty directory and pass for the wrong reason.
 */
function makeProject(baselineEntries, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccn-recal-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), source, 'utf8');
    fs.writeFileSync(
      path.join(root, '.ccn-baseline.json'),
      JSON.stringify({ analyzer: { tool: 'lizard', version: '0' }, population: { roots: ['src'] }, entries: baselineEntries }, null, 2),
      'utf8',
    );
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw new Error(`could not build the fixture at ${root}: ${String(err)}`);
  }
  return root;
}

/** Run the recalibration tool against a project root, reporting a spawn failure as one. */
function runTool(root, args = []) {
  try {
    return spawnSync(process.execPath, [toolPath, '--root', root, ...args], { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`could not run ${toolPath}: ${String(err)}`);
  }
}

/** The project's baseline, parsed. */
function readBaseline(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.ccn-baseline.json'), 'utf8'));
  } catch (err) {
    throw new Error(`could not read the fixture baseline: ${String(err)}`);
  }
}

const lizardAvailable = spawnSync('lizard', ['--version'], { encoding: 'utf8' }).status === 0;

describe('recalibrate-ccn', () => {
  /** Every case here needs a real measurement, not a mocked one. */
  beforeEach(() => {
    if (!lizardAvailable) {
      // A skipped case is visible; a silently-passing one is not.
      pending('lizard is not installed');
    }
  });

  it('AC-CCN-RECAL-01: a recalibration records the reason with the entry', () => {
    // A two-branch function, recorded at 1 -- unsatisfiable by any declaration.
    const root = makeProject(
      { 'src/a.js::choose': 1 },
      'function choose(a, b) {\n  if (a) return 1;\n  if (b) return 2;\n  return 3;\n}\n',
    );
    try {
      const res = runTool(root, ['--reason', 'locator graded a call site, not the declaration', '--write']);
      expect(res.status).toBe(0);
      const parsed = readBaseline(root);
      expect(parsed.entries['src/a.js::choose']).toBeGreaterThan(1);
      // The audit trail lives in the baseline, next to the number it explains.
      expect(parsed.recalibrations['src/a.js::choose'].reason).toContain('locator');
      expect(parsed.recalibrations['src/a.js::choose'].from).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('AC-CCN-RECAL-02: the tool never LOWERS a recorded value', () => {
    // A function recorded well above its measurement. Lowering it would silently
    // tighten the ratchet on unrelated work, so the tool must refuse.
    const root = makeProject(
      { 'src/a.js::plain': 40 },
      'function plain() {\n  return 1;\n}\n',
    );
    try {
      const res = runTool(root, ['--reason', 'x', '--write']);
      expect(res.status).toBe(0);
      expect(readBaseline(root).entries['src/a.js::plain']).toBe(40);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('AC-CCN-RECAL-03 anti-vacuity: an accurate entry gains no recalibration record', () => {
    // Without this, the tool could rewrite every entry and still pass the cases above.
    // The fixture measures 3; recording 3 means the tool must leave it alone.
    const root = makeProject(
      { 'src/a.js::choose': 3 },
      'function choose(a, b) {\n  if (a) return 1;\n  if (b) return 2;\n  return 3;\n}\n',
    );
    try {
      runTool(root, ['--reason', 'x', '--write']);
      const parsed = readBaseline(root);
      expect(parsed.entries['src/a.js::choose']).toBe(3);
      expect(parsed.recalibrations).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('AC-CCN-RECAL-01: a reason is mandatory', () => {
    const root = makeProject({ 'src/a.js::choose': 1 }, 'function choose(a, b) {\n  if (a) return 1;\n  if (b) return 2;\n  return 3;\n}\n');
    try {
      const res = runTool(root);
      expect(res.status).not.toBe(0);
      expect(readBaseline(root).entries['src/a.js::choose']).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('AC-CCN-RECAL-04: a malformed baseline fails closed instead of crashing', () => {
    const root = makeProject({ 'src/a.js::choose': 1 }, 'function choose(a, b) {\n  return a + b;\n}\n');
    try {
      // A corrupt baseline must produce a controlled refusal (status 1 with a
      // "refusing to write" message), not an uncaught JSON.parse exception.
      fs.writeFileSync(path.join(root, '.ccn-baseline.json'), '{not valid json', 'utf8');
      const res = runTool(root, ['--reason', 'test', '--write']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('refusing to write');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
