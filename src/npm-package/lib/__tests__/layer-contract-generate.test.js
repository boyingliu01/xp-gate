/**
 * @test REQ-690
 * @intent #690: generate writes native configs into the repo; --check detects drift;
 *         it refuses to overwrite a user-maintained (non-generated) config.
 * @covers AC-690-02, AC-690-03
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

let subject;
beforeEach(() => {
  vi.resetModules();
  subject = require('../layer-contract');
});

const CONTRACT = `version: 1
layers:
  application: ['src/application/**']
  domain: ['src/domain/**']
  infrastructure: ['src/infra/**']
allowed_dependencies:
  - [application, domain]
  - [infrastructure, domain]
severity: error
languages: [typescript, python]
python_root_package: myproject
`;

function fixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'layer-gen-'));
}

describe('generateLayerConfigs (#690 file IO)', () => {
  it('writes .importlinter and .dependency-cruiser.js', () => {
    const { generateLayerConfigs } = subject;
    const root = fixture();
    const paths = generateLayerConfigs(root, CONTRACT);
    expect(paths).toHaveLength(2);
    for (const p of paths) expect(fs.existsSync(p)).toBe(true);
    expect(fs.readFileSync(path.join(root, '.importlinter'), 'utf8')).toContain('type = forbidden');
  });

  it('check mode returns 0 when in sync, 1 when drifted', () => {
    const { generateLayerConfigs, checkLayerConfigs } = subject;
    const root = fixture();
    generateLayerConfigs(root, CONTRACT);
    expect(checkLayerConfigs(root, CONTRACT)).toBe(0);
    fs.writeFileSync(path.join(root, '.importlinter'), 'drifted');
    expect(checkLayerConfigs(root, CONTRACT)).toBe(1);
  });

  it('refuses to overwrite a user-maintained config without the generated header', () => {
    const { generateLayerConfigs } = subject;
    const root = fixture();
    fs.writeFileSync(path.join(root, '.importlinter'), '# hand written by a user\n[importlinter]\n');
    expect(() => generateLayerConfigs(root, CONTRACT)).toThrow(/refusing to overwrite/);
  });
});
