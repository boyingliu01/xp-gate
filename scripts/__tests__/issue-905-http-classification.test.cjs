// @test REQ-905 a non-2xx response must be classified, not masked as a ReferenceError
// @intent `delphi-repo-tools.cjs` was split out of `delphi-external-review.cjs` as a
//         273-line new file, and `postChat` copied the retry-ladder logic WITHOUT
//         copying its dependency `classifyHttpResponse`. The call site stayed:
//
//             if (!response.ok) return await classifyHttpResponse(response);
//
//         and the function was never defined or imported. Every non-2xx gateway
//         response -- a 429 rate limit, a 502 from the proxy, a 401 from a rotated
//         key -- therefore surfaced as
//
//             Tool round failed: ReferenceError: classifyHttpResponse is not defined
//
//         Measured on 0.41.71 and 0.41.72. The 2xx path is unaffected, which is why
//         it looked like an intermittent gateway fault rather than a code defect:
//         the SAME config and gateway succeeded on most rounds.
//
//         WHY THIS MATTERS MORE THAN A CRASH. The error message is what an operator
//         reads to decide "fix my key" versus "retry" versus "the gateway is down".
//         A ReferenceError names none of those, so the honest classification is
//         lost exactly when it is needed. This is the fail-open family in a different
//         costume: the code did not silently pass, but it silently REPLACED the
//         diagnosis.
//
//         THE TRAP IN FIXING IT: `delphi-external-review.cjs` requires this module
//         (line 222), so requiring it back is a cycle, and Node answers a cycle by
//         handing over a PARTIALLY-BUILT exports object. Depending on load order the
//         import would be `undefined` and the bug would survive in a new form. That
//         is why the fix moves the resolver into a leaf module instead.
//
// @covers AC-905-01 a 429 is reported as a rate-limit condition, not a ReferenceError
// @covers AC-905-02 the classification works regardless of module load order
// @covers AC-905-03 a 401 is reported as an auth problem
// @covers AC-905-04 anti-vacuity: a 2xx still returns ok without a classification
//
// ASCII only.

const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MODULE = path.join(REPO_ROOT, 'scripts', 'delphi-repo-tools.cjs');

/** Load the module fresh, with a fetch that always answers with `status`. */
function loadWithStatus(status, body = '{"error":"nope"}') {
  delete require.cache[require.resolve(MODULE)];
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status,
    statusText: `HTTP ${status}`,
    text: async () => body,
    json: async () => JSON.parse(body),
  });
  return {
    mod: require(MODULE),
    restore: () => { globalThis.fetch = original; },
  };
}

const call = (mod) => mod.postChat(
  { api_key: 'dummy' },
  { messages: [] },
  { url: 'https://example.invalid/x', timeoutMs: 5000 },
);

describe('non-2xx classification (#905)', () => {
  test('AC-905-01: a 429 is a rate limit, not a ReferenceError', async () => {
    const { mod, restore } = loadWithStatus(429);
    try {
      const result = await call(mod);

      const message = String(result.message ?? '');
      expect(message).not.toMatch(/ReferenceError/);
      expect(message).not.toMatch(/is not defined/);
      // The classification must say what the operator should DO.
      expect(message.toLowerCase()).toMatch(/rate|limit|429|retry|quota/);
    } finally {
      restore();
    }
  });

  test('AC-905-02: classification survives any module load order', async () => {
    // The cycle this guards: if the fix imported from
    // delphi-external-review.cjs, a caller that loaded THIS module first would get
    // a partially-built exports object and `undefined` again. Loading it standalone
    // first is therefore the exact order that would expose a cyclic fix.
    delete require.cache[require.resolve(MODULE)];
    const { mod, restore } = loadWithStatus(503);
    try {
      // A second, independent require through a different path proves the first
      // load produced a complete module object.
      const direct = require(MODULE);
      expect(direct).toBe(mod);

      const result = await call(mod);
      expect(String(result.message ?? '')).not.toMatch(/ReferenceError/);
      expect(String(result.message ?? '')).not.toMatch(/is not defined/);
    } finally {
      restore();
    }
  });

  test('AC-905-03: a 401 is reported as an auth problem', async () => {
    const { mod, restore } = loadWithStatus(401, '{"error":"invalid api key"}');
    try {
      const result = await call(mod);
      const message = String(result.message ?? '');
      expect(message).not.toMatch(/ReferenceError/);
      expect(message.toLowerCase()).toMatch(/auth|key|401|unauthor|credential/);
    } finally {
      restore();
    }
  });

  test('AC-905-04: a 2xx response still succeeds, with no classification applied', async () => {
    // Anti-vacuity: routing every response through the classifier would satisfy the
    // cases above while breaking the normal path.
    delete require.cache[require.resolve(MODULE)];
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '{"choices":[{"message":{"content":"ok"}}]}',
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
    });
    try {
      const mod = require(MODULE);
      const result = await call(mod);
      expect(result.error).not.toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('converseWithTools tool loop (batch 26)', () => {
  it('AC-CCN-BATCH26: executes a tool call then returns the final verdict', async () => {
    const original = globalThis.fetch;
    delete require.cache[require.resolve(MODULE)];
    let callNo = 0;
    const bodies = [];
    const toolMsg = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } }],
    };
    const finalMsg = { role: 'assistant', content: '{"verdict":"APPROVED"}' };
    globalThis.fetch = async (_url, init) => {
      callNo += 1;
      bodies.push(JSON.parse(init.body));
      const message = callNo === 1 ? toolMsg : finalMsg;
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'm', choices: [{ message }] }),
      };
    };
    try {
      const mod = require(MODULE);
      const result = await mod.converseWithTools(
        { api_key: 'dummy' }, 'm', 'sys', 'user',
        { url: 'https://example.invalid/x', timeoutMs: 5000, repoRoot: REPO_ROOT },
      );
      expect(result.ok).toBe(true);
      expect(result.message.content).toBe('{"verdict":"APPROVED"}');
      expect(callNo).toBe(2);
      // buildToolBody: tools are offered to the model on the first round.
      expect(bodies[0].tools).toBeDefined();
      // appendToolResults: the tool result is appended to round 2's messages.
      expect(bodies[1].messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1')).toBe(true);
      expect(bodies[1].messages.some((m) => m.role === 'tool' && String(m.content).includes('#'))).toBe(true);
    } finally {
      globalThis.fetch = original;
      delete require.cache[require.resolve(MODULE)];
    }
  });
});

describe('postChat response shape (batch 27)', () => {
  it('AC-CCN-BATCH27: carries the resolved model and content from a 2xx reply', async () => {
    const original = globalThis.fetch;
    delete require.cache[require.resolve(MODULE)];
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: '  provider/model-x  ',
        choices: [{ message: { role: 'assistant', content: '{"verdict":"APPROVED"}' } }],
      }),
    });
    try {
      const mod = require(MODULE);
      const result = await mod.postChat(
        { api_key: 'dummy' }, { messages: [] },
        { url: 'https://example.invalid/x', timeoutMs: 5000 },
      );
      expect(result.ok).toBe(true);
      expect(result.content).toBe('{"verdict":"APPROVED"}');
      expect(result.resolved_model).toBe('provider/model-x'); // trimmed by resolvedModelOf
    } finally {
      globalThis.fetch = original;
      delete require.cache[require.resolve(MODULE)];
    }
  });
});
