/** Tests for the blocking policy helpers (strategy/waiver/mutation policy). */
import { describe, it, expect } from 'vitest';
import {
  normalizeBlockPath,
  parseBlockWaivers,
  buildMutationFindings,
} from '../test-layers-policy';

describe('test-layers-policy helpers', () => {
  it('normalizes repo-relative paths and rejects unsafe paths', () => {
    expect(normalizeBlockPath('src\\foo.ts', 'path')).toBe('src/foo.ts');
    expect(() => normalizeBlockPath('src/../x.ts', 'path')).toThrow(/invalid path/);
    expect(() => normalizeBlockPath('src/\u0001.ts', 'path')).toThrow(/invalid path/);
    expect(() => normalizeBlockPath('/abs/path.ts', 'path')).toThrow(/invalid path/);
  });

  it('parses valid waivers and rejects duplicate or malformed entries', () => {
    const valid = parseBlockWaivers({
      waivers: [
        { id: 'w1', kind: 'reflection_only', path: 'src/a.test.ts', reason: 'legacy' },
        { id: 'w2', kind: 'layer_threshold', layer: 'unit', reason: 'debt' },
      ],
    } as Record<string, unknown>);
    expect(valid).toEqual([
      expect.objectContaining({ id: 'w1', kind: 'reflection_only', path: 'src/a.test.ts' }),
      expect.objectContaining({ id: 'w2', kind: 'layer_threshold', layer: 'unit' }),
    ]);
    expect(() => parseBlockWaivers({
      waivers: [
        { id: 'dup', kind: 'reflection_only', path: 'src/a.test.ts', reason: 'a' },
        { id: 'dup', kind: 'reflection_only', path: 'src/b.test.ts', reason: 'b' },
      ],
    } as Record<string, unknown>)).toThrow(/duplicate id/);
    expect(() => parseBlockWaivers({
      waivers: [{ id: 'bad', kind: 'reflection_only', path: 'src/a.test.ts' }],
    } as Record<string, unknown>)).toThrow(/reason/);
  });

  it('does not create mutation findings when no mutation policy is declared', () => {
    expect(buildMutationFindings('/nonexistent', null, ['src/a.ts'])).toEqual([]);
  });
});
