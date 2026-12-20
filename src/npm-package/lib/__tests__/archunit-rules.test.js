/**
 * @test REQ-692
 * @intent ARCH-05: 33-rule catalog integrity — 21 layered / 12 DDD, unique
 *         machine-readable ids, assertions, and A/B split.
 * @covers AC-692-01, AC-692-05, AC-692-06
 */
const {
  ARCHUNIT_RULES, TEMPLATE_A_RULES, TEMPLATE_B_RULES,
  rulesForTemplate, ruleById, validateCatalog,
} = require('../archunit-rules.js');

describe('ARCH-05 rule catalog (#692)', () => {
  it('AC-692-01: 33 rules total, 21 layered + 12 DDD', () => {
    expect(ARCHUNIT_RULES).toHaveLength(33);
    expect(TEMPLATE_A_RULES).toHaveLength(21);
    expect(TEMPLATE_B_RULES).toHaveLength(12);
    expect(validateCatalog()).toEqual([]);
  });

  it('AC-692-01: one-to-one with source doc rule ids', () => {
    const ids = ARCHUNIT_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(33);
    const layered = ['R01','R02','R03','R04','R05','R06','R07','R08','R09','R10','R11','R12','R13','W01','W02','W03','W04','W05','W06','W07','W08'];
    const ddd = ['R14','R15','R16','R17','R18','R19','R20','R21','R22','B-ADP','B-EVT','W09'];
    expect(TEMPLATE_A_RULES.map((r) => r.id)).toEqual(layered);
    expect(TEMPLATE_B_RULES.map((r) => r.id)).toEqual(ddd);
  });

  it('AC-692-06: every rule has machine-readable id + assertion + @ArchTest method', () => {
    for (const r of ARCHUNIT_RULES) {
      expect(r.id).toMatch(/^(R\d{2}|W\d{2}|B-ADP|B-EVT)$/);
      expect(r.assertion).toBeTruthy();
      expect(r.method).toMatch(/^[A-Za-z0-9_]+$/);
      expect(['ERROR', 'WARNING']).toContain(r.severity);
    }
  });

  it('AC-692-05: template A/B decision criteria captured in notes', () => {
    expect(ruleById('R01').note).toContain('Domain');
    expect(ruleById('W08').note).toContain('分层');
    expect(ruleById('W09').note).toContain('DDD');
    expect(ruleById('B-ADP').note).toContain('出站端口');
  });

  it('rulesForTemplate filters correctly', () => {
    expect(rulesForTemplate('layered')).toEqual(TEMPLATE_A_RULES);
    expect(rulesForTemplate('ddd')).toEqual(TEMPLATE_B_RULES);
    expect(rulesForTemplate('nope')).toEqual([]);
  });
});
