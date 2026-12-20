/**
 * @test REQ-1050
 * @intent #1050: platformArgMax must return a cmd.exe-safe argv ceiling on
 *         win32 so lizard gets batched before hitting the 8191-char limit.
 * @covers AC-1050-01
 */
import { describe, it, expect } from 'vitest';
import { platformArgMax } from '../gate-3.js';

describe('gate-3 platformArgMax (#1050)', () => {
  it('AC-1050-01: win32 uses a cmd.exe-safe limit; linux uses getconf/default', () => {
    expect(platformArgMax('win32')).toBeLessThanOrEqual(8191);
    expect(platformArgMax('linux')).toBeGreaterThan(8191);
  });
});

describe('platformArgMax helper extraction preserves verdicts (CCN paydown)', () => {
  it('zero-arg default still returns a positive ceiling', () => {
    expect(platformArgMax()).toBeGreaterThan(0);
  });
  it('getconf helper and win32 branch agree with the recorded contract', () => {
    // The cmd.exe ceiling is always below the POSIX default; both paths stay finite.
    expect(platformArgMax('win32')).toBeLessThan(platformArgMax('linux'));
    expect(Number.isFinite(platformArgMax('win32'))).toBe(true);
  });
});
