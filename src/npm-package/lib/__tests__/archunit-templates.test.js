/**
 * @test REQ-692
 * @intent ARCH-05: committed template snippet files (templates/archunit/*)
 *         stay in sync with the rule catalog, and each carries a machine-
 *         readable // rule marker + @ArchTest + imports + placeholder note.
 * @covers AC-692-01, AC-692-06
 */
const fs = require('fs');
const path = require('path');
const { ARCHUNIT_RULES } = require('../archunit-rules.js');
const { renderSnippet } = require('../archunit-scaffold.js');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');

describe('ARCH-05 committed template snippets (#692)', () => {
  it('AC-692-01: 33 snippet files exist (21 layered + 12 ddd)', () => {
    const layered = fs.readdirSync(path.join(ROOT, 'templates', 'archunit', 'layered')).filter((f) => f.endsWith('.java.txt'));
    const ddd = fs.readdirSync(path.join(ROOT, 'templates', 'archunit', 'ddd')).filter((f) => f.endsWith('.java.txt'));
    expect(layered).toHaveLength(21);
    expect(ddd).toHaveLength(12);
  });

  it('AC-692-06: each snippet carries // rule, @ArchTest, imports, placeholder', () => {
    for (const rule of ARCHUNIT_RULES) {
      const dir = rule.template === 'layered' ? 'layered' : 'ddd';
      const file = path.join(ROOT, 'templates', 'archunit', dir, `${rule.id}_${rule.method}.java.txt`);
      expect(fs.existsSync(file)).toBe(true);
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain(`// rule: ${rule.id}`);
      expect(text).toContain('@ArchTest');
      expect(text).toContain('import com.tngtech.archunit.lang.ArchRule;');
      expect(text).toContain('被测包路径占位符');
      expect(text).toContain('.allowEmptyShould(true)');
      // In sync with catalog.
      expect(text).toBe(renderSnippet(rule));
    }
  });
});
