/**
 * @test REQ-690
 * @intent #690 ARCH-03: one .layer-contract.yaml declares layers + allowed
 *         directions; generate() produces native tool configs that the tools accept.
 * @covers AC-690-01, AC-690-02, AC-690-03
 */
let subject;
beforeEach(() => {
  vi.resetModules();
  subject = require('../layer-contract');
});

const CONTRACT = `
version: 1
layers:
  interface: ['src/api/**']
  application: ['src/application/**']
  domain: ['src/domain/**']
  infrastructure: ['src/infra/**']
allowed_dependencies:
  - [interface, application]
  - [application, domain]
  - [infrastructure, domain]
severity: error
languages: [typescript, python]
python_root_package: myproject
`;

describe('layer-contract parse + generate (#690)', () => {
  it('AC-690-01: parses a contract declaring TS and Python layers', () => {
    const { parseContract } = subject;
    const c = parseContract(CONTRACT);
    expect(c.version).toBe(1);
    expect(Object.keys(c.layers)).toEqual(['interface', 'application', 'domain', 'infrastructure']);
    expect(c.languages).toEqual(['typescript', 'python']);
    expect(c.allowed_dependencies).toHaveLength(3);
  });

  it('AC-690-01: rejects unknown layer references in allowed_dependencies', () => {
    const { parseContract } = subject;
    const bad = CONTRACT.replace('[interface, application]', '[interface, nonexistent]');
    expect(() => parseContract(bad)).toThrow(/unknown layer/);
  });

  it('AC-690-02: import-linter config uses forbidden contracts per disallowed pair', () => {
    const { parseContract, generateImportLinter } = subject;
    const c = parseContract(CONTRACT);
    const out = generateImportLinter(c);
    expect(out).toContain('[importlinter]');
    expect(out).toContain('type = forbidden');
    expect(out).toContain('source_modules');
    expect(out).toContain('forbidden_modules');
    expect(out).toContain('myproject.api');
    expect(out).not.toContain('    src.api');
    // interface->domain is NOT allowed, so a forbidden contract must exist
    expect(out).toContain('no-interface-to-domain');
    // interface->application IS allowed, so no forbidden contract for it
    expect(out).not.toContain('no-interface-to-application');
  });

  it('AC-690-03: dependency-cruiser config is a valid JS module with forbidden rules', () => {
    const { parseContract, generateDependencyCruiser } = subject;
    const c = parseContract(CONTRACT);
    const out = generateDependencyCruiser(c);
    expect(out).toContain('module.exports =');
    expect(out).toContain('forbidden');
    expect(out).toContain('src/domain');
    expect(out).toContain('src/infra');
    // must be require-able JS
    const mod = { exports: {} };
    new Function('module', 'exports', out)(mod, mod.exports);
    expect(Array.isArray(mod.exports.forbidden)).toBe(true);
  });

  it('AC-690-01: generated artifacts carry a do-not-edit header', () => {
    const { parseContract, generateImportLinter, generateDependencyCruiser } = subject;
    const c = parseContract(CONTRACT);
    expect(generateImportLinter(c)).toMatch(/generated.*do not edit/i);
    expect(generateDependencyCruiser(c)).toMatch(/generated.*do not edit/i);
  });

  it('AC-690-01: requires a valid python_root_package when python is present', () => {
    const { parseContract } = subject;
    const missing = CONTRACT.replace('python_root_package: myproject\n', '');
    expect(() => parseContract(missing)).toThrow(/python_root_package is required/);
    const invalid = CONTRACT.replace('python_root_package: myproject', 'python_root_package: src/app');
    expect(() => parseContract(invalid)).toThrow(/not a valid dotted package name/);
  });

  it('AC-690-02: generated import-linter uses the declared root_package', () => {
    const { parseContract, generateImportLinter } = subject;
    const out = generateImportLinter(parseContract(CONTRACT));
    expect(out).toContain('root_package = myproject');
    expect(out).not.toContain('root_package = .');
  });

  it('AC-690-02: import-linter module names are qualified by root_package', () => {
    const { parseContract, generateImportLinter } = subject;
    const out = generateImportLinter(parseContract(CONTRACT));
    expect(out).toContain('myproject.api');
    expect(out).toContain('myproject.application');
    expect(out).toContain('myproject.domain');
    expect(out).toContain('myproject.infra');
    expect(out).not.toMatch(/\n    src\./);
  });

  it('AC-690-01: unknown language fails loudly', () => {
    const { parseContract, renderOutputs } = subject;
    const bad = CONTRACT.replace('languages: [typescript, python]', 'languages: [typescript, ruby]');
    expect(() => renderOutputs(parseContract(bad))).toThrow(/unsupported language: ruby/);
  });
});
