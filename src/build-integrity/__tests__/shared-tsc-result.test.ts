import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSharedTscResult } from '../shared-tsc-result';

describe('shared tsc result reuse', () => {
  const dirs: string[] = [];
  afterEach(() => {
    delete process.env.XP_GATE_TSC_RESULT;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reuses a clean shared result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xp-shared-tsc-'));
    dirs.push(dir);
    const file = join(dir, 'result.json');
    writeFileSync(file, JSON.stringify({ status: 'clean', detail: 'done' }));
    process.env.XP_GATE_TSC_RESULT = file;
    expect(readSharedTscResult()).toEqual({ status: 'pass', message: 'done', durationMs: 0 });
  });

  it('maps findings to a failed result and ignores unusable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xp-shared-tsc-'));
    dirs.push(dir);
    const file = join(dir, 'result.json');
    writeFileSync(file, JSON.stringify({ status: 'findings', detail: 'broken', findings: [{ message: 'one' }] }));
    process.env.XP_GATE_TSC_RESULT = file;
    expect(readSharedTscResult()).toEqual({ status: 'fail', message: 'broken\none', durationMs: 0 });
    writeFileSync(file, '{');
    expect(readSharedTscResult()).toBeNull();
  });
});
