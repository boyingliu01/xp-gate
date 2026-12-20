/**
 * @test REQ-692
 * @intent ARCH-05 scaffold: generated *ArchitectureTest classes carry machine-
 *         readable // rule markers, @ArchTest annotations, and an @AnalyzeClasses
 *         package matching the project. Package is detected from pom.xml.
 * @covers AC-692-02, AC-692-04, AC-692-06
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  detectPackageName, testClassName, renderTestClass, scaffoldArchUnit,
} = require('../archunit-scaffold.js');

describe('ARCH-05 scaffold generator (#692)', () => {
  it('AC-692-04: generated class name ends with ArchitectureTest (Gate 6 discovery)', () => {
    expect(testClassName('layered')).toBe('LayeredArchitectureTest');
    expect(testClassName('ddd')).toBe('DddArchitectureTest');
    expect(testClassName('layered')).toMatch(/ArchitectureTest$/);
  });

  it('detects package from pom.xml groupId', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-pkg-'));
    fs.writeFileSync(path.join(dir, 'pom.xml'), '<project><groupId>com.acme.demo</groupId></project>');
    expect(detectPackageName(dir)).toBe('com.acme.demo');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('AC-692-02/06: rendered class has @ArchTest + // rule markers for every rule', () => {
    const { TEMPLATE_A_RULES } = require('../archunit-rules.js');
    const code = renderTestClass(TEMPLATE_A_RULES, 'com.acme', 'LayeredArchitectureTest');
    expect(code).toContain('package com.acme;');
    expect(code).toContain('@AnalyzeClasses(packages = "com.acme")');
    expect(code).toContain('public class LayeredArchitectureTest');
    expect(code).toContain('import com.tngtech.archunit.junit.ArchTest;');
    for (const r of TEMPLATE_A_RULES) {
      expect(code).toContain(`// rule: ${r.id}`);
      expect(code).toContain(`@ArchTest`);
      expect(code).toContain(`static final ArchRule ${r.id.replace(/-/g, '_')}_${r.method}`);
    }
  });

  it('AC-692-02: scaffold writes both test classes into src/test/java', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-scaffold-'));
    fs.writeFileSync(path.join(dir, 'pom.xml'), '<project><groupId>com.acme.demo</groupId></project>');
    const res = scaffoldArchUnit({ root: dir, template: 'both' });
    expect(res.packageName).toBe('com.acme.demo');
    expect(res.written).toHaveLength(2);
    for (const file of res.written) {
      expect(fs.existsSync(file)).toBe(true);
      expect(file).toMatch(/src\/test\/java\/com\/acme\/demo\/.*ArchitectureTest\.java$/);
    }
    const res2 = scaffoldArchUnit({ root: dir, template: 'both' });
    expect(res2.skipped).toHaveLength(2); // no overwrite by default
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
