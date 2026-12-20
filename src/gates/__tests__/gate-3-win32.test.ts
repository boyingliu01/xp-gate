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
