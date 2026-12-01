/**
 * @test REQ-429
 * @intent The consensus-bound clamping rules: threshold_percent floors at 90 and
 *         max_review_rounds ceilings at 5, with a warning recorded each time a
 *         value is changed. Split out of delphi-external-review-config.test.cjs
 *         because those cases share one shape (write, read, assert two fields) and
 *         together were most of the duplication that file carried.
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

describe('readConfig: consensus bounds', () => {
  const { readConfig } = loadModule();
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-threshold-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Write a config carrying `consensus`, then read it back. */
  function writeConfig(consensus) {
    const configPath = path.join(tmpDir, '.delphi-config.json');
    try {
      fs.writeFileSync(configPath, JSON.stringify({
        active_profile: 'default',
        consensus,
        profiles: {
          default: {
            providers: { gateway: { base_url: 'https://example.test/v1', api_key: 'key' } },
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
    return readConfig(configPath);
  }

  it('clamps threshold_percent to the 90 percent minimum', () => {
    const result = writeConfig({ threshold_percent: 1 });
    expect(result.consensus.threshold_percent).toBe(90);
    expect(result.warnings).toContain('threshold_percent_clamped');
  });

  it('preserves threshold_percent above the minimum', () => {
    const result = writeConfig({ threshold_percent: 95 });
    expect(result.consensus.threshold_percent).toBe(95);
    expect(result.warnings).not.toContain('threshold_percent_clamped');
  });

  it('clamps max_review_rounds to five', () => {
    const result = writeConfig({ max_review_rounds: 999 });
    expect(result.consensus.max_review_rounds).toBe(5);
    expect(result.warnings).toContain('max_review_rounds_clamped');
  });

  it('preserves max_review_rounds within the allowed range', () => {
    const result = writeConfig({ max_review_rounds: 3 });
    expect(result.consensus.max_review_rounds).toBe(3);
    expect(result.warnings).not.toContain('max_review_rounds_clamped');
  });

  it('uses safe defaults for invalid consensus bounds', () => {
    const result = writeConfig({ threshold_percent: 'high', max_review_rounds: 0 });
    expect(result.consensus.threshold_percent).toBe(90);
    expect(result.consensus.max_review_rounds).toBe(1);
    expect(result.warnings).toEqual(expect.arrayContaining([
      'threshold_percent_clamped',
      'max_review_rounds_clamped',
    ]));
  });
});
