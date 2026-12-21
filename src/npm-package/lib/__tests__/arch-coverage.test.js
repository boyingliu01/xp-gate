/**
 * @test REQ-693
 * @intent ARCH-06: coverage matrix parser — counts // rule markers against the
 *         33-rule catalog, computes four-state verdict, handles .architecture-skip
 *         and no-tests, and exposes machine + human readable forms.
 * @covers AC-693-01, AC-693-02, AC-693-03, AC-693-04, AC-693-05, AC-693-06
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ALL_IDS, ERROR_IDS, findArchTestFiles, extractRuleIds,
  computeArchCoverage, formatMatrix, toJson,
} = require('../arch-coverage.js');

function fixture(files, { skip = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-cov-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    if (skip) fs.writeFileSync(path.join(root, '.architecture-skip'), '');
  } catch (err) {
    throw new Error(`fixture setup failed: ${err.message}`);
  }
  return root;
}

describe('ARCH-06 coverage matrix (#693)', () => {
  it('AC-693-01: catalog has 33 ids, 24 ERROR', () => {
    expect(ALL_IDS).toHaveLength(33);
    expect(ERROR_IDS).toHaveLength(24);
  });

  it('AC-693-01: extracts @ArchTest-backed rule fields', () => {
    const ids = extractRuleIds(`
      @ArchTest
      public static final ArchRule R01_foo = ...;
      // rule: R02
      @ArchTest static final ArchRule R02_bar = ...;
      @ArchTest
      static final ArchRule B_ADP_baz = ...;
      @ArchTest
      static final ArchRule B_EVT_qux = ...;
      // rule: NOTREAL
      static final ArchRule R99_stray = ...; // no @ArchTest
    `);
    expect([...ids].sort()).toEqual(['B-ADP', 'B-EVT', 'R01', 'R02'].sort());
  });

  it('AC-693-03: comment-only file yields no coverage (FC-03)', () => {
    const ids = extractRuleIds('// rule: R01\n// rule: R02\n// rule: W01\n');
    expect(ids.size).toBe(0);
  });

  it('AC-693-03: stray ArchRule declaration without @ArchTest yields no coverage (FC-03)', () => {
    const ids = extractRuleIds('static final ArchRule R01_foo = ...;\n');
    expect(ids.size).toBe(0);
  });

  it('FC-03/FC-04: commented-out @ArchTest and // ArchRule do not count', () => {
    const ids = extractRuleIds(`
      // @ArchTest
      // static final ArchRule R01_spoof = ...;
      @ArchTest
      // static final ArchRule R02_spoof = ...;
      public static final ArchRule R03_real = ...;
    `);
    expect([...ids]).toEqual(['R03']);
  });

  it('FC-04: block-commented @ArchTest does not count', () => {
    const ids = extractRuleIds(`
      /* @ArchTest
      static final ArchRule R01_spoof = ...; */
      @ArchTest
      private static final ArchRule R02_real = ...;
    `);
    expect([...ids]).toEqual(['R02']);
  });

  it('FC-03: non-static-final ArchRule declaration does not count', () => {
    const ids = extractRuleIds('@ArchTest\nArchRule R01_notstatic = ...;\n');
    expect(ids.size).toBe(0);
  });

  it('FC-06: @ArchTest on a method does not bind a later unannotated field', () => {
    const ids = extractRuleIds(`
      @ArchTest
      void someHelper() { doSomething(); }
      static final ArchRule R01_spoof = ...;
      @ArchTest
      public static final ArchRule R02_real = classes();
    `);
    expect([...ids]).toEqual(['R02']);
  });

  it('FC-06: field with a method call in its initializer still counts', () => {
    const ids = extractRuleIds('@ArchTest\npublic static final ArchRule R01_real = buildRule(1);\n');
    expect([...ids]).toEqual(['R01']);
  });

  it('TC-02/FC-01: split modifiers across annotation and field lines count', () => {
    const a = extractRuleIds('@ArchTest public\nstatic final ArchRule R01_rule = ...;\n');
    const b = extractRuleIds('@ArchTest\nstatic\nfinal ArchRule R02_rule = ...;\n');
    expect([...a]).toEqual(['R01']);
    expect([...b]).toEqual(['R02']);
  });

  it('AR-02: same-line @ArchTest method does not bind a later field', () => {
    const ids = extractRuleIds(`
      @ArchTest void helper() {}
      static final ArchRule R01_spoof = ...;
      @ArchTest
      public static final ArchRule R02_real = ...;
    `);
    expect([...ids]).toEqual(['R02']);
  });

  it('AC-693-01: correct coverage count for a fixture', () => {
    const root = fixture({
      'src/test/java/com/acme/LayeredArchitectureTest.java': '@ArchTest static final ArchRule R01_test = ...;\n@ArchTest static final ArchRule R02_test = ...;\n@ArchTest static final ArchRule W01_test = ...;\n',
    });
    const r = computeArchCoverage(root);
    expect(r.coveredCount).toBe(3);
    expect(r.covered).toEqual(['R01', 'R02', 'W01']);
    expect(r.missing).toHaveLength(30);
    expect(r.hasTests).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('AC-693-03: uncovered ERROR rules → FAIL', () => {
    const root = fixture({
      'src/test/java/com/acme/LayeredArchitectureTest.java': '@ArchTest static final ArchRule R01_test = ...;\n',
    });
    const r = computeArchCoverage(root);
    expect(r.status).toBe('FAIL');
    expect(r.reason).toBe('architecture_rules_uncovered');
    expect(r.errorMissing).toContain('R02');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('AC-693-03: all ERROR rules covered → PASS', () => {
    const content = ERROR_IDS.map((id) => `@ArchTest static final ArchRule ${id.replace(/-/g, '_')}_test = ...;\n`).join('');
    const root = fixture({ 'src/test/java/com/acme/AllArchitectureTest.java': content });
    const r = computeArchCoverage(root);
    expect(r.status).toBe('PASS');
    expect(r.errorMissing).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('AC-693-04: .architecture-skip → DEBT with distinguishable reason', () => {
    const root = fixture({ 'src/test/java/com/acme/AArchitectureTest.java': '@ArchTest static final ArchRule R01_test = ...;\n' }, { skip: true });
    const r = computeArchCoverage(root);
    expect(r.status).toBe('DEBT');
    expect(r.reason).toBe('architecture_skip_exemption');
    expect(r.exempt).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('AC-693-05: no ArchUnit tests → SKIP with architecture_not_configured, not pass', () => {
    const root = fixture({ 'src/main/java/com/acme/Foo.java': 'public class Foo {}' });
    const r = computeArchCoverage(root);
    expect(r.hasTests).toBe(false);
    expect(r.status).toBe('SKIP');
    expect(r.reason).toBe('architecture_not_configured');
    expect(r.status).not.toBe('PASS');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('AC-693-02: machine + human readable forms', () => {
    const root = fixture({ 'src/test/java/com/acme/AArchitectureTest.java': '@ArchTest static final ArchRule R01_test = ...;\n' });
    const r = computeArchCoverage(root);
    const json = toJson(r);
    expect(json.covered).toBe(1);
    expect(json.total).toBe(33);
    expect(json.errorMissing).toBeInstanceOf(Array);
    expect(json.status).toBe('FAIL');
    const lines = formatMatrix(r);
    expect(lines[0]).toMatch(/1\/33 covered/);
    expect(lines.join('\n')).toContain('uncovered ERROR');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('multi-module: finds tests under nested src/test/java', () => {
    const root = fixture({
      'module-a/src/test/java/com/a/ArchitectureTest.java': '@ArchTest static final ArchRule R05_test = ...;\n',
      'module-b/src/test/java/com/b/DddArchitectureTest.java': '@ArchTest static final ArchRule R14_test = ...;\n',
    });
    expect(findArchTestFiles(root)).toHaveLength(2);
    const r = computeArchCoverage(root);
    expect(r.covered).toEqual(['R05', 'R14']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
