#!/usr/bin/env node
/**
 * @test REQ-792
 * @intent `hasPythonSignal()` added a short-circuit to skip gate work on projects that are
 *         not Python, bounded by:
 *
 *           const SIGNAL_MAX_DEPTH = 4;
 *           const SIGNAL_MAX_ENTRIES = 5000;
 *
 *         When the walk hits either bound it `return false` -- and `false` already meant
 *         "no Python here". A project whose only `.py` file sits at depth 6 was therefore
 *         declared not-a-Python-project, and the consequence chain ran to the end:
 *
 *           resolvePythonTools(..., pythonSignal=false)  -> unprobedTools(), mypy/pytest
 *                                                           never checked
 *           required tools marked `skipped (required)`   -> not counted as missing
 *           healthy = ... && (!pythonSignal || ...)      -> always true
 *
 *         finishing with a confident `✅ Python environment is healthy.` for a project
 *         with real Python code and no mypy installed. Measured by the reporter across
 *         four fixture shapes differing only in directory depth.
 *
 * @intent THE DISTINCTION. There are three outcomes, not two:
 *
 *           found        a marker, venv, or .py file        -> it IS a Python project
 *           absent       walked the whole tree, found none   -> it is NOT one
 *           inconclusive the walk ran out of budget          -> we do not know
 *
 *         Collapsing the third into the second is the defect. Collapsing it into the
 *         first would be the opposite error -- every huge monorepo would probe Python
 *         tools it does not have. What the gate must do with "unknown" is SKIP loudly,
 *         never report healthy.
 * @covers AC-792-01, AC-792-02, AC-792-03
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * One deeper than the production depth bound (SIGNAL_MAX_DEPTH = 4 in
 * python-health.ts). The extra margin keeps the fixture meaningful if that bound
 * changes: the point is "below the limit", not the literal number.
 */
const DEPTH_BEYOND_BUDGET = 6;

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A temp tree with a `.py` file at the given depth. */
function treeWithPyAtDepth(depth: number): string {
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'py-signal-'));
    scratch.push(root);
    let dir = root;
    for (let i = 0; i < depth; i += 1) {
      dir = path.join(dir, `level${i}`);
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'deep.py'), 'print("hi")\n');
    return root;
  } catch (err) {
    throw new Error(`could not build the depth fixture: ${String(err)}`);
  }
}

import { pythonSignalStatus } from '../python-health';

describe('REQ-792: the Python signal is three-valued', () => {
  it('AC-792-01: a .py file BELOW the depth bound is still a Python signal', () => {
    expect(pythonSignalStatus(treeWithPyAtDepth(DEPTH_BEYOND_BUDGET))).not.toBe('absent');
  });

  it('AC-792-02: running out of budget is distinguishable from finding nothing', () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'py-empty-'));
    scratch.push(emptyRoot);
    fs.writeFileSync(path.join(emptyRoot, 'README.md'), '# not python\n');

    expect(pythonSignalStatus(emptyRoot)).toBe('absent');
    expect(pythonSignalStatus(treeWithPyAtDepth(DEPTH_BEYOND_BUDGET))).toBe('inconclusive');
  });

  it('AC-792-03 anti-vacuity: a plain marker or .py file is still "found"', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'py-found-'));
    scratch.push(root);
    fs.writeFileSync(path.join(root, 'app.py'), 'print(1)\n');
    expect(pythonSignalStatus(root)).toBe('found');
  });
});
