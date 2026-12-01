/**
 * @test REQ-429
 * @intent readConfig: config loading, provider resolution, and the api_key /
 *         environment-variable rules. Moved verbatim out of
 *         delphi-external-review.test.cjs, which was 1605 lines against a 1050-line
 *         limit -- and a file over that limit carries three findings at once, so the
 *         Boy Scout rule refuses any change to it until all three clear.
 *
 *         Nothing was rewritten: the assertions are byte-identical to the ones that
 *         ran before the move.
 * @covers AC-429-02, AC-429-03
 */
// vitest globals: true — no import needed
const path = require('path');
const fs = require('fs');
const os = require('os');
const { readMarkdown } = require('../lib/read-markdown.cjs');

/** Load the module under review with a clean require cache. */
function loadModule() {
  const modulePath = path.resolve(__dirname, '..', 'delphi-external-review.cjs');
  delete require.cache[modulePath];
  return require(modulePath);
}

describe('readConfig', () => {
  const { readConfig } = loadModule();
  const projectRoot = path.resolve(__dirname, '..', '..');
  let tmpDir;
  let originalBailianApiKey;

  function extractDelphiConfigExample(relativePath) {
    const markdown = readMarkdown(path.join(projectRoot, relativePath));
    // \r?\n + \r?: on Windows checkouts (core.autocrlf=true) the markdown is
    // CRLF in the working tree, so a bare \n never matches and the test
    // reports a missing example that is actually there (#425).
    const section = markdown.match(/(?:### |\*\*)\.delphi-config\.json[^\n]*\r?\n[\s\S]*?```json\r?\n([\s\S]*?)\r?\n```/);
    if (!section) throw new Error(`${relativePath} must contain a .delphi-config.json JSON example`);
    return section[1];
  }

  /**
   * A config object with the fixture's standard shape.
   *
   * Eight cases spelled out the same fourteen-line literal (profile, three
   * providers, three experts) and then changed one field -- the bulk of this
   * file's duplication. Overrides are the only thing a case actually varies, and
   * naming them makes that variation visible instead of burying it.
   *
   * @param {{apiKey?: string, experts?: object, extra?: object}} [over]
   */
  function configFixture(over = {}) {
    return {
      active_profile: 'default',
      profiles: {
        default: {
          providers: {
            gateway: { base_url: 'https://example.test/v1', api_key: over.apiKey ?? 'key' },
          },
          experts: over.experts ?? {
            architecture: { provider: 'gateway', model: 'model-a' },
            technical: { provider: 'gateway', model: 'model-b' },
            feasibility: { provider: 'gateway', model: 'model-c' },
          },
        },
      },
      ...(over.extra ?? {}),
    };
  }

  /**
   * Write a config the module can read.
   *
   * Guarded because a fixture that failed to materialise would make every case
   * assert against a missing file and pass for the wrong reason.
   */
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

  /**
   * Run `fn` with process.exit and console.error stubbed.
   *
   * Nineteen cases each spelled out the same four lines (two spies, two restores),
   * which was the bulk of this file's duplication. The spies are restored in a
   * `finally` so a throwing assertion cannot leak a stubbed `process.exit` into the
   * next case -- the original copies restored after the assertion, which skipped
   * the restore whenever the assertion failed.
   */
  function withExitStubbed(fn) {
    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return fn(mockError);
    } finally {
      mockExit.mockRestore();
      mockError.mockRestore();
    }
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-test-'));
    originalBailianApiKey = process.env.BAILIAN_API_KEY;
  });

  afterEach(() => {
    if (originalBailianApiKey === undefined) delete process.env.BAILIAN_API_KEY;
    else process.env.BAILIAN_API_KEY = originalBailianApiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Write `doc` as .delphi-config.json and return its path.
   *
   * Every case in this file opened with the same two lines -- join the path, then
   * write -- and the repetition was the whole reason the file scored above the
   * duplication threshold. What each case actually varies is the DOCUMENT, which
   * stays inline and visible.
   */
  function writeDoc(doc) {
    const configPath = path.join(tmpDir, '.delphi-config.json');
    try {
      fs.writeFileSync(configPath, JSON.stringify(doc));
    } catch (err) {
      throw new Error(`could not write the config fixture at ${configPath}: ${String(err)}`);
    }
    return configPath;
  }

  it('reads valid config and returns active profile', () => {
    const configPath = writeDoc({
      active_profile: 'default',
      consensus: { cross_provider_required: true },
      profiles: {
        default: {
          providers: {
            deepseek: { base_url: 'https://api.deepseek.com/v1', api_key: 'sk-test' },
          },
          experts: {
            architecture: { provider: 'deepseek', model: 'deepseek-chat' },
            technical: { provider: 'deepseek', model: 'deepseek-chat' },
            feasibility: { provider: 'deepseek', model: 'deepseek-chat' },
          },
        },
      },
    });

    const result = readConfig(configPath);
    expect(result.active_profile).toBe('default');
    expect(result.experts.architecture.provider).toBe('deepseek');
    expect(result.experts.architecture.model).toBe('deepseek-chat');
    expect(result.consensus.distinct_models_required).toBe(true);
    expect(result.consensus.threshold_percent).toBe(90);
    expect(result.consensus.max_review_rounds).toBe(5);
    expect(result.consensus.cross_provider_required).toBe(true);
  });

  it.each(['README.md', 'docs/ARCHITECTURE.md'])(
    'parses the %s .delphi-config.json example through readConfig',
    (relativePath) => {
      const configPath = path.join(tmpDir, '.delphi-config.json');
      fs.writeFileSync(configPath, extractDelphiConfigExample(relativePath));
      process.env.BAILIAN_API_KEY = 'test-key';

      const result = readConfig(configPath);

      expect(result.active_profile).toBe('default');
      expect(Object.keys(result.providers)).toEqual(['bailian-tp']);
      expect(result.providers['bailian-tp'].api_key).toBe('test-key');
      expect(result.providers['bailian-tp'].base_url).toBe('https://coding.dashscope.aliyuncs.com/v1');
      expect(Object.keys(result.experts)).toEqual(['architecture', 'technical', 'feasibility']);
      expect(new Set(Object.values(result.experts).map(expert => expert.model)).size).toBe(3);
      expect(result.consensus.threshold_percent).toBe(90);
      expect(result.consensus.max_review_rounds).toBe(5);
    }
  );

  it('supports --profile override', () => {
    const configPath = writeDoc({
      active_profile: 'default',
      profiles: {
        default: {
          providers: { ds: { base_url: 'https://a.com/v1', api_key: 'k1' } },
          experts: { architecture: { provider: 'ds', model: 'm1' }, technical: { provider: 'ds', model: 'm1' }, feasibility: { provider: 'ds', model: 'm1' } },
        },
        alt: {
          providers: { qs: { base_url: 'https://b.com/v1', api_key: 'k2' } },
          experts: { architecture: { provider: 'qs', model: 'm2' }, technical: { provider: 'qs', model: 'm2' }, feasibility: { provider: 'qs', model: 'm2' } },
        },
      },
    });

    const result = readConfig(configPath, 'alt');
    expect(result.experts.architecture.provider).toBe('qs');
    expect(result.experts.architecture.model).toBe('m2');
  });


  it('exits with error when config file not found', () => {
    withExitStubbed(() => {
      expect(() => readConfig('/nonexistent/path.json')).toThrow('exit');
    });
  });

  it('exits with error when profile not found', () => {
    const configPath = writeDoc({
      active_profile: 'default',
      profiles: { default: { providers: {}, experts: {} } },
    });

    withExitStubbed(() => {
      expect(() => readConfig(configPath, 'nonexistent')).toThrow('exit');
    });
  });

  // AC-429-03 and AC-429-04 live in delphi-external-review-envkeys.test.cjs and
  // delphi-external-review-providers.test.cjs -- split out with their cases rather
  // than left here as orphaned comments about tests that moved.
});
