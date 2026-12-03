/**
 * @test REQ-429
 * @intent api_key references that name an environment variable: an UNSET one must
 *         fail fast and name both the variable and the config path, and a SET one
 *         must be resolved. Split out of delphi-external-review-config.test.cjs,
 *         which carried most of its duplication in these two shapes.
 * @covers AC-429-03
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

describe('readConfig: api_key environment references', () => {
  const { readConfig } = loadModule();
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-envkey-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Write a config whose gateway api_key references `envName`.
   *
   * Both cases below differ only in that name and in what they assert about the
   * environment, and the fourteen-line literal they shared was the file's entire
   * duplication.
   */
  function writeConfigReferencing(envName) {
    const configPath = path.join(tmpDir, '.delphi-config.json');
    try {
      fs.writeFileSync(configPath, JSON.stringify({
        active_profile: 'default',
        profiles: {
          default: {
            providers: { gateway: { base_url: 'https://example.test/v1', api_key: `\${${envName}}` } },
            experts: {
              architecture: { provider: 'gateway', model: 'model-a' },
              technical: { provider: 'gateway', model: 'model-b' },
              feasibility: { provider: 'gateway', model: 'model-c' },
            },
          },
        },
      }));
    } catch (err) {
      throw new Error(`could not write the config fixture at ${configPath}: ${String(err)}`);
    }
    return configPath;
  }

  it('fails fast and names the env var when an api_key reference is unset', () => {
    const configPath = writeConfigReferencing('DELPHI_TEST_UNSET_KEY');
    delete process.env.DELPHI_TEST_UNSET_KEY;

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => readConfig(configPath)).toThrow('process.exit');
      expect(mockExit).toHaveBeenCalledWith(1);
      const messages = mockError.mock.calls.map(([line]) => line).join('\n');
      expect(messages).toContain('ERROR');
      expect(messages).toContain('DELPHI_TEST_UNSET_KEY');
      expect(messages).toContain('profiles.default.providers.gateway.api_key');
      // A WARNING here would mean the old behaviour came back: print, then send the
      // literal placeholder to the provider and fail as an auth error instead.
      expect(messages).not.toContain('WARNING');
    } finally {
      mockExit.mockRestore();
      mockError.mockRestore();
    }
  });

  it('resolves the api_key when the environment does provide it', () => {
    // Anti-vacuity for the case above: the same config must still load when the
    // variable exists, otherwise "fail fast" would just mean "always fail".
    const configPath = writeConfigReferencing('DELPHI_TEST_SET_KEY');
    process.env.DELPHI_TEST_SET_KEY = 'resolved-key';
    try {
      expect(readConfig(configPath).providers.gateway.api_key).toBe('resolved-key');
    } finally {
      delete process.env.DELPHI_TEST_SET_KEY;
    }
  });
});
