/**
 * @test REQ-429
 * @intent A configured model ID is normalized (provider IDs arrive with whitespace)
 *         and `distinct_models_required: false` is FORCED back to true, because
 *         disabling it is the enforcement bypass the option was meant to prevent.
 *
 *         Split out of delphi-external-review-config.test.cjs: this case carries a
 *         full three-expert config, and that literal was enough overlap with its
 *         neighbours to keep the file above the duplication threshold.
 * @covers AC-429-02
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

describe('readConfig: model IDs', () => {
  const { readConfig } = loadModule();
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-modelids-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Write `doc` as the config file and return its path. */
  function writeDoc(doc) {
    const configPath = path.join(tmpDir, '.delphi-config.json');
    try {
      fs.writeFileSync(configPath, JSON.stringify(doc));
    } catch (err) {
      throw new Error(`could not write the config fixture at ${configPath}: ${String(err)}`);
    }
    return configPath;
  }

  it('normalizes configured model IDs and prevents enforcement bypass', () => {
    const configPath = writeDoc({
      active_profile: 'default',
      consensus: { distinct_models_required: false },
      profiles: {
        default: {
          providers: { gateway: { base_url: 'https://example.test/v1', api_key: 'key' } },
          experts: {
            architecture: { provider: 'gateway', model: ' qwen3.7-max ' },
            technical: { provider: 'gateway', model: 'model-b' },
            feasibility: { provider: 'gateway', model: 'model-c' },
          },
        },
      },
    });

    const result = readConfig(configPath);
    expect(result.experts.architecture.model).toBe('qwen3.7-max');
    expect(result.consensus.distinct_models_required).toBe(true);
    expect(result.warnings).toContain('distinct_models_required_forced');
  });
});
