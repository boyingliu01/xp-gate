/**
 * @test REQ-GATE-NAMES
 * @intent The user-visible gate identity is the semantic G-* name, never a numeric ordinal.
 *         Display surfaces must map legacy row ids and aliases onto G-* labels.
 * @covers AC-GATE-NAMES-01
 */
'use strict';

const { gateDisplayLabel, gateDisplayHeading } = require('../gate-manifest.js');
const { printBriefSummary } = require('../check.js');

describe('semantic gate display labels', () => {
  it('maps legacy row ids and legacy aliases to G-* labels', () => {
    expect(gateDisplayLabel('0')).toBe('G-VERSION');
    expect(gateDisplayLabel('G-VERSION')).toBe('G-VERSION');
    expect(gateDisplayLabel('version')).toBe('G-VERSION');
    expect(gateDisplayLabel('12b')).toBe('G-MIRROR');
    expect(gateDisplayLabel('M')).toBe('G-MUTATION');
    expect(gateDisplayLabel('13')).toBe('G-COMPILER');
    expect(gateDisplayHeading('3', 'Cyclomatic Complexity')).toBe('G-CCN: Cyclomatic Complexity');
  });

  it('labels a shared row with every semantic gate bound to it', () => {
    expect(gateDisplayLabel('5')).toBe('G-COVERAGE/G-TEST');
  });

  it('prints semantic gate ids in check --changed --brief', () => {
    const lines = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    try {
      printBriefSummary(['a.ts'], ['a.ts'], [{ id: '3', code: 0 }, { id: '4', code: 0 }], 12);
    } finally {
      spy.mockRestore();
    }
    const out = lines.join('\n');
    expect(out).toMatch(/G-CCN\s+Complexity\s+PASS/);
    expect(out).toMatch(/G-PRINCIPLES\s+Principles\s+PASS/);
    expect(out).not.toMatch(/Gate \d/);
  });
});
