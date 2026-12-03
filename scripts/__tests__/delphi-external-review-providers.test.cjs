/**
 * @test REQ-429
 * @intent Provider-level validation: a provider field is checked even when no expert
 *         uses it, because a dormant provider with a bad base_url is still shipped
 *         config that the next sprint will use.
 *
 *         Split out of delphi-external-review-config.test.cjs, whose remaining cases
 *         shared their config literals with this one and pushed it over the
 *         duplication threshold.
 * @covers AC-429-04
 */
// vitest globals: true — no import needed
const path = require('path');
const fs = require('fs');
const os = require('os');

/** Load the module under review with a clean require cache. */
function loadModule() {
  const modulePath = path.resolve(__dirname, '..', 'delphi-external-review.cjs');
  delete require.cache[modulePath];
  return require(modulePath);
}

describe('readConfig: provider validation', () => {
  const { readConfig } = loadModule();
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-providers-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates every provider in the profile, including ones no expert uses', () => {
    const configPath = path.join(tmpDir, '.delphi-config.json');
    const profile = (dormantBaseUrl) => ({
      active_profile: 'default',
      profiles: {
        default: {
          providers: {
            gateway: { base_url: 'https://example.test/v1', api_key: 'key' },
            dormant: { base_url: dormantBaseUrl, api_key: 'key' },
          },
          experts: {
            architecture: { provider: 'gateway', model: 'model-a' },
            technical: { provider: 'gateway', model: 'model-b' },
            feasibility: { provider: 'gateway', model: 'model-c' },
          },
        },
      },
    });
    fs.writeFileSync(configPath, JSON.stringify(profile('')));

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => readConfig(configPath)).toThrow('process.exit');
      const messages = mockError.mock.calls.map(([line]) => line).join('\n');
      expect(messages).toContain('providers.dormant');
      expect(messages).toContain('base_url');

      // Anti-vacuity: the same profile with the dormant provider repaired loads.
      fs.writeFileSync(configPath, JSON.stringify(profile('https://dormant.test/v1')));
      expect(readConfig(configPath).providers.dormant.base_url).toBe('https://dormant.test/v1');
    } finally {
      mockExit.mockRestore();
      mockError.mockRestore();
    }
  });
});
