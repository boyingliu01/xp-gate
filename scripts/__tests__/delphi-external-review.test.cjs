/**
 * @test REQ-429
 * @intent Pin the three silent failures in delphi-external-review: the 30000 ms
 *         timeout default was expressed twice, so changing one copy forked the
 *         behaviour; an api_key referencing an unset environment variable only
 *         WARNed and then sent the literal placeholder, so the run failed with
 *         "check .delphi-config.json" while the real fault was the environment;
 *         and provider-level fields were validated only for providers an expert
 *         happened to use, so a typo survived until runtime.
 * @covers AC-429-01, AC-429-02, AC-429-03, AC-429-04, AC-457-19, AC-457-20
 */
// vitest globals: true — no import needed
const path = require('path');
const fs = require('fs');
const os = require('os');
const { readMarkdown } = require('../lib/read-markdown.cjs');

// Helper to load the module fresh for each test
function loadModule() {
  // Clear require cache to get fresh module
  const modulePath = path.resolve(__dirname, '..', 'delphi-external-review.cjs');
  delete require.cache[modulePath];
  return require(modulePath);
}

// ── parseArgs ──────────────────────────────────────────────────────────
describe('parseArgs', () => {
  const { parseArgs } = loadModule();

  it('parses required arguments', () => {
    const result = parseArgs([
      '--expert', 'architecture',
      '--input-file', '/tmp/design.md',
      '--round', '1',
      '--config', '/path/to/.delphi-config.json',
    ]);
    expect(result.expert).toBe('architecture');
    expect(result.inputFile).toBe('/tmp/design.md');
    expect(result.round).toBe(1);
    expect(result.config).toBe('/path/to/.delphi-config.json');
    expect(result.mode).toBe('design');
  });

  it('parses optional arguments', () => {
    const result = parseArgs([
      '--expert', 'technical',
      '--input', 'short text',
      '--round', '2',
      '--config', '/path/config.json',
      '--mode', 'code-walkthrough',
      '--profile', 'alternative',
      '--other-experts-file', '/tmp/verdicts.json',
    ]);
    expect(result.expert).toBe('technical');
    expect(result.input).toBe('short text');
    expect(result.round).toBe(2);
    expect(result.mode).toBe('code-walkthrough');
    expect(result.profile).toBe('alternative');
    expect(result.otherExpertsFile).toBe('/tmp/verdicts.json');
  });

  it('accepts requirements mode for a per-expert invocation', () => {
    const result = parseArgs([
      '--expert', 'feasibility',
      '--input', 'requirements statement',
      '--round', '1',
      '--config', '/path/config.json',
      '--mode', 'requirements',
    ]);

    expect(result.mode).toBe('requirements');
  });

  it('exits with error when required args missing', () => {
    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => parseArgs(['--expert', 'architecture'])).toThrow('process.exit');
    expect(mockExit).toHaveBeenCalledWith(1);
    mockExit.mockRestore();
    mockError.mockRestore();
  });

  it('rejects invalid expert role', () => {
    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => parseArgs([
      '--expert', 'invalid-role',
      '--input-file', '/tmp/x.md',
      '--round', '1',
      '--config', '/tmp/c.json',
    ])).toThrow('process.exit');
    mockExit.mockRestore();
    mockError.mockRestore();
  });

  it('rejects when both --input and --input-file provided', () => {
    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => parseArgs([
      '--expert', 'architecture',
      '--input', 'text',
      '--input-file', '/tmp/x.md',
      '--round', '1',
      '--config', '/tmp/c.json',
    ])).toThrow('process.exit');
    mockExit.mockRestore();
    mockError.mockRestore();
  });
});

// ── readConfig ─────────────────────────────────────────────────────────

// ── validateDistinctModels ─────────────────────────────────────────────
describe('validateDistinctModels', () => {
  const { validateDistinctModels } = loadModule();

  const validProvider = { base_url: 'https://example.test/v1', api_key: 'safe-key' };

  it('passes when one provider serves three distinct models', () => {
    const experts = {
      architecture: { provider: 'bailian-tp', model: 'qwen3.7-max' },
      technical: { provider: 'bailian-tp', model: 'deepseek-v4-pro' },
      feasibility: { provider: 'bailian-tp', model: 'glm-5.2' },
    };
    expect(validateDistinctModels(experts, { 'bailian-tp': validProvider })).toEqual({ valid: true });
  });

  it('validates every expert provider before selected expert execution', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'architecture-provider', model: 'model-a' },
      technical: { provider: 'technical-provider', model: 'model-b' },
      feasibility: { provider: 'feasibility-provider', model: 'model-c' },
    }, {
      'architecture-provider': validProvider,
      'feasibility-provider': validProvider,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/technical/i);
    expect(result.reason).toMatch(/provider/i);
  });

  it.each([
    ['missing provider name', undefined, { gateway: validProvider }, /architecture.*provider/i],
    ['blank provider name', '   ', { gateway: validProvider }, /architecture.*provider/i],
    ['non-object provider config', 'gateway', { gateway: 'SECRET_NON_OBJECT' }, /architecture.*provider/i],
    ['missing base_url', 'gateway', { gateway: { api_key: 'SECRET_MISSING_URL' } }, /architecture.*base_url/i],
    ['blank base_url', 'gateway', { gateway: { base_url: '   ', api_key: 'SECRET_BLANK_URL' } }, /architecture.*base_url/i],
    ['missing api_key', 'gateway', { gateway: { base_url: 'https://example.test/v1' } }, /architecture.*api_key/i],
    ['blank api_key', 'gateway', { gateway: { base_url: 'https://example.test/v1', api_key: '   ' } }, /architecture.*api_key/i],
  ])('rejects %s without exposing provider values', (_caseName, provider, providers, reasonPattern) => {
    const result = validateDistinctModels({
      architecture: { provider, model: 'model-a' },
      technical: { provider: 'valid-provider', model: 'model-b' },
      feasibility: { provider: 'valid-provider', model: 'model-c' },
    }, {
      ...providers,
      'valid-provider': validProvider,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(reasonPattern);
    expect(result.reason).not.toMatch(/SECRET_/);
    expect(result.reason).not.toContain('https://example.test/v1');
  });

  it('fails when different providers use the same model', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'qwen-provider', model: 'shared-model' },
      technical: { provider: 'deepseek-provider', model: ' shared-model ' },
      feasibility: { provider: 'glm-provider', model: 'other-model' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('duplicate');
    expect(result.reason).not.toContain('API key');
  });

  it('fails when a role has a missing model', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'p', model: 'm1' },
      technical: { provider: 'p' },
      feasibility: { provider: 'p', model: 'm3' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('technical');
  });

  it('fails when a model is blank after trimming', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'p', model: 'm1' },
      technical: { provider: 'p', model: '   ' },
      feasibility: { provider: 'p', model: 'm3' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('technical');
  });

  it('rejects local fallback labels because they do not execute models', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'local', model: 'local-a' },
      technical: { provider: 'local', model: 'local-b' },
      feasibility: { provider: 'local', model: 'local-c' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/architecture|callable provider/i);
  });

  it('does not restore provider blocking when the legacy option is present', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'same-provider', model: 'model-a' },
      technical: { provider: 'same-provider', model: 'model-b' },
      feasibility: { provider: 'same-provider', model: 'model-c' },
    }, { 'same-provider': validProvider }, { cross_provider_required: true });
    expect(result.valid).toBe(true);
    expect(result.warning).toBe('cross_provider_required_ignored');
  });

  it('requires all three expert roles', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'p', model: 'm1' },
      technical: { provider: 'p', model: 'm2' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('feasibility');
  });

  it('rejects a non-enumerable required expert role', () => {
    const experts = {
      technical: { provider: 'p', model: 'm2' },
      feasibility: { provider: 'p', model: 'm3' },
    };
    Object.defineProperty(experts, 'architecture', {
      value: { provider: 'p', model: 'm1' },
      enumerable: false,
    });

    const result = validateDistinctModels(experts, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/architecture|enumerable/i);
  });

  it('rejects unsupported extra expert roles', () => {
    const result = validateDistinctModels({
      architecture: { provider: 'p', model: 'm1' },
      technical: { provider: 'p', model: 'm2' },
      feasibility: { provider: 'p', model: 'm3' },
      security: { provider: 'p', model: 'm4' },
    }, {});
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/unsupported|extra/i);
    expect(result.reason).toContain('security');
  });
});

// ── extractJsonFromResponse ────────────────────────────────────────────
describe('extractJsonFromResponse', () => {
  const { extractJsonFromResponse } = loadModule();

  it('Layer 1: parses clean JSON', () => {
    const input = '{"verdict":"APPROVED","confidence":9}';
    const result = extractJsonFromResponse(input);
    expect(result.verdict).toBe('APPROVED');
    expect(result.confidence).toBe(9);
  });

  it('Layer 2: strips markdown code block', () => {
    const input = '```json\n{"verdict":"APPROVED","confidence":8}\n```';
    const result = extractJsonFromResponse(input);
    expect(result.verdict).toBe('APPROVED');
  });

  it('Layer 3: extracts JSON from surrounding text', () => {
    const input = 'Here is my review:\n{"verdict":"REQUEST_CHANGES","confidence":7}\nDone.';
    const result = extractJsonFromResponse(input);
    expect(result.verdict).toBe('REQUEST_CHANGES');
  });

  it('Layer 4: returns parse_error when nothing works', () => {
    const input = 'This is just plain text with no JSON at all';
    const result = extractJsonFromResponse(input);
    expect(result.parse_error).toBe(true);
    expect(result.raw_content).toBe(input);
  });

  it('handles nested JSON objects', () => {
    const input = '{"verdict":"APPROVED","consensus_report":{"agreed_items":["a","b"],"consensus_ratio":0.95}}';
    const result = extractJsonFromResponse(input);
    expect(result.consensus_report.consensus_ratio).toBe(0.95);
  });

  it('handles JSON with special characters', () => {
    const input = '{"verdict":"APPROVED","summary":"支持中文和\\"引号\\""}';
    const result = extractJsonFromResponse(input);
    expect(result.verdict).toBe('APPROVED');
  });
});

// ── buildSystemPrompt ──────────────────────────────────────────────────
describe('buildSystemPrompt', () => {
  const { buildSystemPrompt } = loadModule();

  it('returns architecture prompt for architecture role', () => {
    const prompt = buildSystemPrompt('architecture');
    expect(prompt).toContain('架构');
    expect(prompt.length).toBeGreaterThan(50);
  });

  it('returns technical prompt for technical role', () => {
    const prompt = buildSystemPrompt('technical');
    expect(prompt).toContain('实现');
  });

  it('returns feasibility prompt for feasibility role', () => {
    const prompt = buildSystemPrompt('feasibility');
    expect(prompt).toContain('可行性');
  });

  it('selects a requirements focus without replacing the expert role lens', () => {
    const designPrompt = buildSystemPrompt('architecture', 'design');
    const requirementsPrompt = buildSystemPrompt('architecture', 'requirements');
    const technicalRequirementsPrompt = buildSystemPrompt('technical', 'requirements');

    expect(requirementsPrompt).not.toBe(designPrompt);
    expect(technicalRequirementsPrompt).not.toBe(requirementsPrompt);
  });
});

// ── buildUserPrompt ────────────────────────────────────────────────────
describe('buildUserPrompt', () => {
  const { buildUserPrompt } = loadModule();

  it('builds Round 1 prompt without other experts', () => {
    const result = buildUserPrompt('Design content here', null, 1);
    expect(result).toContain('Design content here');
    expect(result).not.toContain('其他专家');
  });

  it('builds Round 2+ prompt with other experts context', () => {
    const otherExperts = JSON.stringify({
      round: 1,
      verdicts: [
        { expert_id: 'B', verdict: 'APPROVED', confidence: 8 },
      ],
    });
    const result = buildUserPrompt('Design content', otherExperts, 2);
    expect(result).toContain('其他专家');
    expect(result).toContain('APPROVED');
    expect(result).toContain('Round 2');
  });
});

// ── resolveInputContent ────────────────────────────────────────────────
describe('resolveInputContent', () => {
  const { resolveInputContent } = loadModule();
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-input-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads content from --input-file', () => {
    const filePath = path.join(tmpDir, 'design.md');
    fs.writeFileSync(filePath, '# Design Doc\nSome content here');
    const result = resolveInputContent({ inputFile: filePath });
    expect(result).toBe('# Design Doc\nSome content here');
  });

  it('uses --input text directly', () => {
    const result = resolveInputContent({ input: 'Short review text' });
    expect(result).toBe('Short review text');
  });

  it('exits with error when input file not found', () => {
    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => resolveInputContent({ inputFile: '/nonexistent/file.md' })).toThrow('exit');
    mockExit.mockRestore();
    mockError.mockRestore();
  });
});

// ── Provider calls and provenance ──────────────────────────────────────

// ── checkNodeVersion ───────────────────────────────────────────────────
describe('checkNodeVersion', () => {
  const { checkNodeVersion } = loadModule();

  it('returns true for Node >= 18', () => {
    const major = parseInt(process.versions.node.split('.')[0]);
    if (major >= 18) {
      expect(checkNodeVersion()).toBe(true);
    }
  });
});

// ── Timeout configuration ──────────────────────────────────────────────
describe('timeout configuration', () => {
  describe('parseArgs --timeout-ms', () => {
    it('parses a valid --timeout-ms into args.timeoutMs', () => {
      const { parseArgs } = loadModule();
      const result = parseArgs([
        '--expert', 'architecture',
        '--round', '1',
        '--config', 'c.json',
        '--input', 'x',
        '--timeout-ms', '120000',
      ]);
      expect(result.timeoutMs).toBe(120000);
    });

    it('leaves args.timeoutMs undefined when --timeout-ms is absent', () => {
      const { parseArgs } = loadModule();
      const result = parseArgs([
        '--expert', 'architecture',
        '--round', '1',
        '--config', 'c.json',
        '--input', 'x',
      ]);
      expect(result.timeoutMs).toBeUndefined();
    });

    it.each(['abc', '999', '600001', '12.5', '0', '-5'])(
      'rejects invalid --timeout-ms value %s',
      (value) => {
        const { parseArgs } = loadModule();
        const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit'); });
        const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => parseArgs([
          '--expert', 'architecture',
          '--round', '1',
          '--config', 'c.json',
          '--input', 'x',
          '--timeout-ms', value,
        ])).toThrow('process.exit');
        expect(mockExit).toHaveBeenCalledWith(1);
        expect(mockError).toHaveBeenCalledWith('[delphi-review] ERROR: --timeout-ms must be an integer between 1000 and 600000.');
        mockExit.mockRestore();
        mockError.mockRestore();
      },
    );

    it.each([1000, 600000])(
      'accepts the exactly-legal --timeout-ms boundary %s',
      (value) => {
        // The validator uses >=/<=; a future >/< would reject the only two legal
        // extremes and every existing case would still pass (#429).
        const { parseArgs } = loadModule();
        const result = parseArgs([
          '--expert', 'architecture',
          '--round', '1',
          '--config', 'c.json',
          '--input', 'x',
          '--timeout-ms', String(value),
        ]);
        expect(result.timeoutMs).toBe(value);
      },
    );
  });

  describe('validateDistinctModels provider timeout_ms', () => {
    const experts = {
      architecture: { provider: 'gateway', model: 'model-a' },
      technical: { provider: 'gateway', model: 'model-b' },
      feasibility: { provider: 'gateway', model: 'model-c' },
    };

    it('accepts a provider timeout_ms within range', () => {
      const { validateDistinctModels } = loadModule();
      const providers = {
        gateway: { base_url: 'https://example.test/v1', api_key: 'key', timeout_ms: 180000 },
      };
      expect(validateDistinctModels(experts, providers).valid).toBe(true);
    });

    it.each([1000, 600000])(
      'accepts the exactly-legal provider timeout_ms boundary %s',
      (value) => {
        const { validateDistinctModels } = loadModule();
        const providers = {
          gateway: { base_url: 'https://example.test/v1', api_key: 'key', timeout_ms: value },
        };
        expect(validateDistinctModels(experts, providers).valid).toBe(true);
      },
    );

    it('rejects a provider timeout_ms below the minimum, naming provider and timeout_ms', () => {
      const { validateDistinctModels } = loadModule();
      const providers = {
        gateway: { base_url: 'https://example.test/v1', api_key: 'key', timeout_ms: 100 },
      };
      const result = validateDistinctModels(experts, providers);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('timeout_ms');
      expect(result.reason).toContain('gateway');
    });

    it.each([
      ['non-integer', 12.5],
      ['above maximum', 600001],
      ['string value', '180000'],
    ])('rejects provider timeout_ms that is %s', (_name, value) => {
      const { validateDistinctModels } = loadModule();
      const providers = {
        gateway: { base_url: 'https://example.test/v1', api_key: 'key', timeout_ms: value },
      };
      const result = validateDistinctModels(experts, providers);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('timeout_ms');
    });
  });

  describe('resolveTimeoutMs', () => {
    it('prefers CLI --timeout-ms over provider timeout_ms', () => {
      const { resolveTimeoutMs } = loadModule();
      expect(resolveTimeoutMs({ timeoutMs: 120000 }, { timeout_ms: 180000 })).toBe(120000);
    });

    it('falls back to provider timeout_ms when CLI value is absent', () => {
      const { resolveTimeoutMs } = loadModule();
      expect(resolveTimeoutMs({}, { timeout_ms: 180000 })).toBe(180000);
    });

    it('defaults to 30000 when neither source provides a value', () => {
      const { resolveTimeoutMs } = loadModule();
      expect(resolveTimeoutMs({}, {})).toBe(30000);
      expect(resolveTimeoutMs(undefined, undefined)).toBe(30000);
    });
  });

  // AC-429-01/02 -- the default existed twice (DEFAULT_TIMEOUT_MS and a literal
  // in callModelAPI) and the CLI/provider validators had no test at their legal
  // extremes.
  describe('timeout default single source (#429)', () => {
    const runnerPath = path.resolve(__dirname, '..', 'delphi-external-review.cjs');

    it('routes the API-call fallback through the shared constant', () => {
      const source = fs.readFileSync(runnerPath, 'utf8');
      expect(source).toMatch(/const DEFAULT_TIMEOUT_MS = 30000;/);
      expect(source).toContain('options.timeoutMs ?? DEFAULT_TIMEOUT_MS');
      expect(source).not.toMatch(/timeoutMs \?\? 30000/);
    });

    it('reports the same default through resolveTimeoutMs', () => {
      const { resolveTimeoutMs, DEFAULT_TIMEOUT_MS } = loadModule();
      expect(resolveTimeoutMs({}, {})).toBe(DEFAULT_TIMEOUT_MS);
    });
  });

  // AC-457-19/20 (walkthrough FC-16) -- the request-size ceiling measured the
  // hard way: 40 KB of prompt answered, 50 KB made the gateway seat die without
  // a usable error. A limit that lives only in a plan document is a limit that
  // gets re-discovered by the next crash, so it is enforced here instead.
  describe('prompt budget', () => {
    it('AC-457-19: defaults to the measured-safe ceiling', () => {
      const { resolvePromptBudgetBytes, DEFAULT_PROMPT_BUDGET_BYTES } = loadModule();
      expect(DEFAULT_PROMPT_BUDGET_BYTES).toBe(40000);
      expect(resolvePromptBudgetBytes({})).toBe(40000);
      expect(resolvePromptBudgetBytes(undefined)).toBe(40000);
    });

    it('AC-457-19: a seat may raise its own ceiling, junk values do not disable it', () => {
      const { resolvePromptBudgetBytes } = loadModule();
      expect(resolvePromptBudgetBytes({ max_prompt_bytes: 65536 })).toBe(65536);
      // A non-positive or non-finite value would turn the guard off by typo.
      expect(resolvePromptBudgetBytes({ max_prompt_bytes: 0 })).toBe(40000);
      expect(resolvePromptBudgetBytes({ max_prompt_bytes: -1 })).toBe(40000);
      expect(resolvePromptBudgetBytes({ max_prompt_bytes: 'lots' })).toBe(40000);
    });

    // Round 2 (technical MN-02): a value that is *set* but cannot be honoured is
    // the one configuration mistake that produced no signal at all -- the operator
    // raises a seat's ceiling, the run still refuses, and nothing says the ceiling
    // was never applied. An absent key is not a mistake, so it stays silent.
    it('AC-457-19: a present but invalid override warns instead of falling back silently', () => {
      const { resolvePromptBudgetBytes } = loadModule();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(resolvePromptBudgetBytes({ max_prompt_bytes: 0 })).toBe(40000);
        expect(resolvePromptBudgetBytes({ max_prompt_bytes: 'lots' })).toBe(40000);
        const warned = errors.mock.calls.filter((call) => /max_prompt_bytes/.test(String(call[0])));
        expect(warned).toHaveLength(2);
        expect(String(warned[0][0])).toMatch(/WARNING/);

        errors.mockClear();
        expect(resolvePromptBudgetBytes({})).toBe(40000);
        expect(resolvePromptBudgetBytes({ max_prompt_bytes: 65536 })).toBe(65536);
        expect(errors.mock.calls.filter((call) => /max_prompt_bytes/.test(String(call[0])))).toHaveLength(0);
      } finally {
        errors.mockRestore();
      }
    });

    it('AC-457-19: measures UTF-8 bytes of the whole request, not characters', () => {
      const { checkPromptBudget } = loadModule();
      // The review content is Chinese prose; a length-in-code-units check would
      // report a prompt that is ~3x larger than the gateway sees.
      const cjk = '评审内容'.repeat(10);
      const budget = checkPromptBudget({ systemPrompt: '', userPrompt: cjk, maxBytes: 100 });
      expect(budget.bytes).toBe(Buffer.byteLength(cjk, 'utf8'));
      expect(budget.bytes).toBeGreaterThan(cjk.length);
      expect(budget.ok).toBe(false);
    });

    it('AC-457-19: budgets the system and user prompt together, not the review content alone', () => {
      const { checkPromptBudget } = loadModule();
      const within = checkPromptBudget({ systemPrompt: 's', userPrompt: 'u', maxBytes: 100 });
      expect(within.ok).toBe(true);
      const over = checkPromptBudget({ systemPrompt: 'x'.repeat(60), userPrompt: 'y'.repeat(60), maxBytes: 100 });
      expect(over.ok).toBe(false);
      expect(over.bytes).toBe(120);
      expect(over.maxBytes).toBe(100);
    });

    it('AC-457-20: the refusal names what to do, because a bare size error is not actionable', () => {
      const { describePromptBudgetFailure } = loadModule();
      const message = describePromptBudgetFailure({ bytes: 51200, maxBytes: 40000, expert: 'architecture' });
      expect(message).toContain('architecture');
      expect(message).toContain('51200');
      expect(message).toContain('40000');
      expect(message).toMatch(/narrow/i);
      expect(message).toMatch(/max_prompt_bytes/);
    });
  });

  // #481 — the prompt ceiling is a property of the seat × model route, not of
  // the runner. The R1-R4 sprint review measured g-glm-5.3-flash dropping
  // 32-39 KB requests six times with "Network error." while the same gateway
  // served 36 KB to a differently-routed seat: a systematic ceiling reported as
  // a transient fault. These contracts make the ceiling calibratable per seat
  // and force oversized-drop failures to be classified, not misreported.
  describe('seat prompt calibration (#481)', () => {
    describe('resolveSeatCalibration', () => {
      it('an absent record is not a mistake and stays silent', () => {
        const { resolveSeatCalibration } = loadModule();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          expect(resolveSeatCalibration({})).toEqual({ calibration: null });
          expect(resolveSeatCalibration(undefined)).toEqual({ calibration: null });
          expect(errors.mock.calls).toHaveLength(0);
        } finally {
          errors.mockRestore();
        }
      });

      it('a valid record parses with the measured bounds intact', () => {
        const { resolveSeatCalibration } = loadModule();
        const { calibration } = resolveSeatCalibration({
          prompt_calibration: {
            measured_at: '2026-10-05',
            model_id: 'g-glm-5.3-flash',
            gateway: 'whalecloud',
            last_pass_bytes: 26624,
            last_fail_bytes: 36897,
          },
        });
        expect(calibration).toEqual({
          measured_at: '2026-10-05',
          model_id: 'g-glm-5.3-flash',
          gateway: 'whalecloud',
          last_pass_bytes: 26624,
          last_fail_bytes: 36897,
        });
      });

      it('a record without a fail bound is legal (the ceiling may still be unbounded above)', () => {
        const { resolveSeatCalibration } = loadModule();
        const { calibration, warning } = resolveSeatCalibration({
          prompt_calibration: { measured_at: '2026-10-05', last_pass_bytes: 36864 },
        });
        expect(warning).toBeUndefined();
        expect(calibration).toEqual({
          measured_at: '2026-10-05',
          last_pass_bytes: 36864,
          last_fail_bytes: undefined,
          model_id: undefined,
          gateway: undefined,
        });
      });

      it('a malformed record warns and is ignored, never trusted', () => {
        const { resolveSeatCalibration } = loadModule();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          for (const bad of [
            '2026-10-05',
            {},
            { measured_at: '', last_pass_bytes: 100 },
            { measured_at: '2026-10-05' },
            { measured_at: '2026-10-05', last_pass_bytes: 0 },
            { measured_at: '2026-10-05', last_pass_bytes: -5 },
            { measured_at: '2026-10-05', last_pass_bytes: 'lots' },
            { measured_at: '2026-10-05', last_pass_bytes: 100, last_fail_bytes: 50 },
          ]) {
            const outcome = resolveSeatCalibration({ prompt_calibration: bad });
            expect(outcome.calibration).toBeNull();
            expect(outcome.warning).toMatch(/prompt_calibration/);
          }
          const warned = errors.mock.calls.filter((call) => /prompt_calibration/.test(String(call[0])));
          expect(warned.length).toBe(8);
        } finally {
          errors.mockRestore();
        }
      });
    });

    describe('classifySeatFailure', () => {
      const calibration = { measured_at: '2026-10-05', last_pass_bytes: 26624, last_fail_bytes: 36897 };

      it('a pre-response drop above the calibrated passing size is SIZE_EXCEEDED, not a network fault', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, message: 'Network error.' },
          promptBytes: 32081,
          calibration,
        });
        expect(classified.error_type).toBe('SIZE_EXCEEDED');
        expect(classified.retryable).toBe(false);
        expect(classified.bytes).toBe(32081);
        expect(classified.calibrated_pass_bytes).toBe(26624);
        expect(classified.message).toMatch(/SIZE_EXCEEDED|calibrated/i);
        expect(classified.message).toContain('32081');
        expect(classified.message).toContain('26624');
      });

      it('the exact calibrated passing size is not classified as oversized (strictly above)', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, message: 'Network error.' },
          promptBytes: 26624,
          calibration,
        });
        expect(classified.error_type).toBe('network_error');
      });

      it('a drop below the calibrated passing size stays an ordinary network error', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, message: 'Network error.' },
          promptBytes: 8000,
          calibration,
        });
        expect(classified.error_type).toBe('network_error');
      });

      it('without calibration there is no evidence to reclassify on', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, message: 'Network error.' },
          promptBytes: 32081,
          calibration: null,
        });
        expect(classified.error_type).toBe('network_error');
      });

      // R1 FC-01: the classification keys on the structured error_kind, not on
      // the human message — a future rewording of 'Network error.' must not
      // silently disable the size-ceiling classification.
      it('a structured error_kind pre_response_drop classifies even with a different message', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, error_kind: 'pre_response_drop', message: 'Gateway reset the connection.' },
          promptBytes: 32081,
          calibration,
        });
        expect(classified.error_type).toBe('SIZE_EXCEEDED');
        expect(classified.bytes).toBe(32081);
      });

      // R1 FC-05: an uncalibrated seat dying on a full-budget payload is how
      // #481 started — keep the class honest but point at the protocol.
      it('an uncalibrated drop at the default budget keeps network_error but hints at calibration', () => {
        const { classifySeatFailure, DEFAULT_PROMPT_BUDGET_BYTES } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, error_kind: 'pre_response_drop', message: 'Network error.' },
          promptBytes: DEFAULT_PROMPT_BUDGET_BYTES,
          calibration: null,
        });
        expect(classified.error_type).toBe('network_error');
        expect(classified.message).toMatch(/calibrat/i);
      });

      it('a retryable failure is never classified as a size ceiling (a retry can still succeed)', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, retryable: true, message: 'Server error (500).' },
          promptBytes: 32081,
          calibration,
        });
        expect(classified.error_type).toBe('retryable_error');
      });

      it('a non-network failure (auth) keeps its own class', () => {
        const { classifySeatFailure } = loadModule();
        const classified = classifySeatFailure({
          result: { error: true, message: 'Authentication failed (401). Check API key in .delphi-config.json.' },
          promptBytes: 32081,
          calibration,
        });
        expect(classified.error_type).toBe('network_error');
        expect(classified.message).toMatch(/Authentication/);
      });

      it('a successful call passes through untouched', () => {
        const { classifySeatFailure } = loadModule();
        const result = { success: true, content: '{}', resolved_model: 'm' };
        expect(classifySeatFailure({ result, promptBytes: 32081, calibration })).toBe(result);
      });
    });
  });

  // #414 REQ-5 — g-qwen3.8-flash occasionally returns prose or malformed JSON
  // (measured in the 2026-09-17 Qoder walkthrough). One tightened retry with an
  // explicit JSON schema restatement recovers those; a blind retry with the
  // same prompt does not. Exactly one: a model that cannot echo the schema
  // after being shown it will not improve on a third attempt.
  describe('schema retry (#414 REQ-5)', () => {
    const provider = { base_url: 'https://example.test/v1', api_key: 'key' };

    it('retries exactly once with a schema-restating system prompt when the first response is unparseable', async () => {
      vi.useFakeTimers();
      const { callExpertWithSchemaRetry } = loadModule();
      const calls = [];
      const callFn = async (_provider, model, systemPrompt, userPrompt, retries, _timeout, tag) => {
        calls.push({ model, systemPrompt, userPrompt, retries, tag });
        if (calls.length === 1) {
          return { success: true, content: 'I cannot produce JSON for this.', resolved_model: 'm-a' };
        }
        return {
          success: true,
          content: '{"verdict":"APPROVED","confidence":7,"critical_issues":[],"major_concerns":[],"minor_concerns":[],"summary":"ok"}',
          resolved_model: 'm-a',
        };
      };

      try {
        const outcome = await callExpertWithSchemaRetry({
          provider, model: 'm-a', systemPrompt: 'BASE', userPrompt: 'REVIEW', timeoutMs: 5000, callFn,
        });
        expect(calls).toHaveLength(2);
        expect(calls[1].systemPrompt).toContain('BASE');
        expect(calls[1].systemPrompt).toMatch(/json/i);
        expect(calls[1].systemPrompt.length).toBeGreaterThan('BASE'.length);
        // R2 MN-R2-06: the schema path adds exactly one model round with the
        // transport loop disabled — a comment alone could not lock this down
        // if the callWithRetry loop semantics ever change.
        expect(calls[1].retries).toBe(0);
        expect(calls[1].tag).toBe('schema-retry:1');
        expect(outcome.retry).toBe(1);
        expect(outcome.verdict.verdict).toBe('APPROVED');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a first-try valid verdict makes no second call', async () => {
      const { callExpertWithSchemaRetry } = loadModule();
      const calls = [];
      const outcome = await callExpertWithSchemaRetry({
        provider, model: 'm-a', systemPrompt: 'BASE', userPrompt: 'REVIEW', timeoutMs: 5000,
        callFn: async (...args) => {
          calls.push(args);
          return {
            success: true,
            content: '{"verdict":"REQUEST_CHANGES","confidence":6,"critical_issues":["x"],"major_concerns":[],"minor_concerns":[],"summary":"s"}',
            resolved_model: 'm-a',
          };
        },
      });
      expect(calls).toHaveLength(1);
      expect(outcome.retry).toBeUndefined();
      expect(outcome.verdict.verdict).toBe('REQUEST_CHANGES');
    });

    it('a second unparseable response is reported as an expert error, not faked into consensus', async () => {
      vi.useFakeTimers();
      const { callExpertWithSchemaRetry } = loadModule();
      try {
        const outcome = await callExpertWithSchemaRetry({
          provider, model: 'm-a', systemPrompt: 'BASE', userPrompt: 'REVIEW', timeoutMs: 5000,
          callFn: async () => ({ success: true, content: 'still prose', resolved_model: 'm-a' }),
        });
        expect(outcome.error).toBe(true);
        expect(outcome.message).toMatch(/verdict|parse/i);
      } finally {
        vi.useRealTimers();
      }
    });


    it('AC-CCN-BATCH33: resolved_model falls back when the retry omits a string', async () => {
      vi.useFakeTimers();
      const { callExpertWithSchemaRetry } = loadModule();
      try {
        let n = 0;
        const outcome = await callExpertWithSchemaRetry({
          provider, model: 'm-a', systemPrompt: 'BASE', userPrompt: 'REVIEW', timeoutMs: 5000,
          callFn: async () => {
            n += 1;
            // First attempt has a string resolved_model; retry has a non-string.
            return { success: true, content: 'prose', resolved_model: n === 1 ? 'first-model' : 42 };
          },
        });
        expect(outcome.error).toBe(true);
        expect(outcome.resolved_model).toBe('first-model');
      } finally {
        vi.useRealTimers();
      }
    });
    it('an API failure is not retried through the schema path (retryable errors already have their own loop)', async () => {
      const { callExpertWithSchemaRetry } = loadModule();
      const calls = [];
      const outcome = await callExpertWithSchemaRetry({
        provider, model: 'm-a', systemPrompt: 'BASE', userPrompt: 'REVIEW', timeoutMs: 5000,
        callFn: async (...args) => {
          calls.push(args);
          return { error: true, retryable: false, message: 'Authentication failed (401).' };
        },
      });
      expect(calls).toHaveLength(1);
      expect(outcome.error).toBe(true);
      expect(outcome.message).toMatch(/Authentication/);
    });
  });

  describe('callWithRetry timeout passthrough', () => {    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('passes the resolved timeout to callModelAPI and hints at the raise option', async () => {
      vi.useFakeTimers();
      const { callWithRetry } = loadModule();
      vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })));

      const promise = callWithRetry(
        { base_url: 'https://example.test/v1', api_key: 'key' },
        'model-a',
        'system',
        'user',
        0,
        1000,
      );
      await vi.advanceTimersByTimeAsync(30000);
      const result = await promise;

      expect(result.error).toBe(true);
      expect(result.message).toContain('timed out (1000ms)');
      expect(result.message).toContain('Raise --timeout-ms');
    });
  });
});
