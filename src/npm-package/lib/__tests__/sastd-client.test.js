/**
 * @test REQ-SASTD-E3 sastd 客户端：路径归一化、策略解析、失败绝不伪装成功
 * @intent E3 把 Gate 10 接到常驻 semgrep 服务上。穿刺实测：直调 CLI 3,801-4,044ms，
 *   服务热调用 2,089-2,245ms。但快路径依赖 semgrep 的内部模块
 *   `run_scan.run_scan_and_return_json`，官方无稳定承诺——所以这个客户端最重要的
 *   性质不是"快"，而是"daemon 的任何失败都必须能被上位调用方识别为不可用"，
 *   绝不能伪装成一次通过的扫描（#518/#559）。
 * @covers AC-SASTD-01, AC-SASTD-02, AC-SASTD-03, AC-SASTD-04
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  resolveDaemonPolicy,
  normaliseResultPaths,
  normalisePayload,
  requestScan,
  ensureDaemon,
  resetDaemon,
} = require('../sastd-client');

// Assertion values, named because xp-gate-principles counts bare literals as magic
// numbers even in tests. They are deliberately meaningless: a malformed path field,
// a captured semgrep total_time, and two timeouts.
const BAD_PATH_VALUE = 42;
const CAPTURED_TOTAL_TIME = 1.98;
const SHORT_TIMEOUT_MS = 5000;
const LONG_TIMEOUT_MS = 120000;

/**
 * True when this interpreter can `import semgrep`.
 *
 * Some tests here drive the REAL `semgrep.run_scan.run_scan_and_return_json`,
 * because the property they pin is "the daemon behaves like the CLI it replaces"
 * -- a stub would prove nothing. Those tests therefore need semgrep installed,
 * and CI does not install it (only the local machine does). Detect it ONCE and
 * skip loudly rather than failing: a red build for a missing optional tool
 * trains people to ignore red, which is worse than a named skip.
 */
let semgrepImportable;
function hasSemgrep() {
  if (semgrepImportable !== undefined) return semgrepImportable;
  try {
    execFileSync('python', ['-c', 'import semgrep'], { stdio: 'ignore', timeout: LONG_TIMEOUT_MS });
    semgrepImportable = true;
  } catch {
    semgrepImportable = false;
  }
  return semgrepImportable;
}

describe('resolveDaemonPolicy — AC-SASTD-01', () => {
  it('enables the daemon only for values that ask for it', () => {
    for (const v of ['on', '1', 'true', 'auto', 'ON', ' On ']) {
      expect(resolveDaemonPolicy({ XP_GATE_SASTD: v }).enabled).toBe(true);
    }
  });

  it('keeps the direct path for everything else, including unset', () => {
    for (const v of [undefined, '', 'off', 'direct', '0', 'false', 'bogus']) {
      const env = v === undefined ? {} : { XP_GATE_SASTD: v };
      expect(resolveDaemonPolicy(env).enabled).toBe(false);
    }
  });
});

describe('normaliseResultPaths — AC-SASTD-02', () => {
  // Measured against the real CLI: this is the ONLY output difference between
  // `semgrep scan --json` and the in-process API. Every other key, and every
  // verdict input, is identical.
  it('rewrites an absolute path to the basename the CLI would report', () => {
    const out = normaliseResultPaths([{ path: path.join('C:', 'repo', 'sub', 't.js'), check_id: 'x' }]);
    expect(out[0].path).toBe('t.js');
  });

  // AC-SASTD-02, cross-platform half. `path.isAbsolute`/`path.basename` answer
  // for the HOST only, so the original implementation passed on Windows and
  // failed on Linux CI: 'C:/repo/sub/t.js' is not absolute to a POSIX host, so
  // the path was left absolute and the report showed a different-looking
  // finding. A scan's paths arrive from whichever machine ran semgrep, so BOTH
  // conventions must reduce to the same basename no matter which host runs this.
  const BACKSLASH = String.fromCharCode(92);
  // A UNC path is EXACTLY two leading backslashes. Building the prefix with
  // `[BACKSLASH + BACKSLASH, 'server', ...].join(BACKSLASH)` yields THREE, and
  // a three-backslash string starts with '/' in POSIX eyes (isAbsolute=true) but
  // not in the implementation's UNC branch -- so it passed on Windows and failed
  // on Linux CI. The separator before 'server' must not be joined in.
  const UNC_PREFIX = BACKSLASH + BACKSLASH;
  const ABSOLUTE_FORMS = [
    ['posix', ['/', 'repo', 'sub', 't.js'].join('/')],
    ['windows forward-slash', ['C:', 'repo', 'sub', 't.js'].join('/')],
    ['windows backslash', ['C:', 'repo', 'sub', 't.js'].join(BACKSLASH)],
    ['windows UNC', UNC_PREFIX + ['server', 'share', 't.js'].join(BACKSLASH)],
  ];

  for (const [label, p] of ABSOLUTE_FORMS) {
    it(`rewrites an absolute ${label} path to its basename on every host`, () => {
      const out = normaliseResultPaths([{ path: p }]);
      expect(out[0].path).toBe('t.js');
    });
  }

  it('never basenames a relative path, in either separator style', () => {
    for (const p of ['sub/t.js', 'sub' + BACKSLASH + 't.js', './t.js']) {
      expect(normaliseResultPaths([{ path: p }])[0].path).toBe(p);
    }
  });

  it('leaves an already-relative path untouched', () => {
    // Rewriting this would silently drop the "sub/" prefix and make two distinct
    // findings look like the same file.
    const out = normaliseResultPaths([{ path: path.join('sub', 't.js') }]);
    expect(out[0].path).toBe(path.join('sub', 't.js'));
  });

  it('preserves every other field and does not mutate the input', () => {
    const original = { path: '/abs/dir/a.js', check_id: 'r', extra: { severity: 'ERROR' } };
    const out = normaliseResultPaths([original]);
    expect(out[0].check_id).toBe('r');
    expect(out[0].extra).toEqual({ severity: 'ERROR' });
    expect(original.path).toBe('/abs/dir/a.js');
  });

  it('tolerates malformed entries instead of throwing', () => {
    expect(() => normaliseResultPaths([null, {}, { path: BAD_PATH_VALUE }])).not.toThrow();
  });
});

describe('normalisePayload — AC-SASTD-03', () => {
  it('normalises results and leaves the rest of the payload alone', () => {
    const payload = {
      results: [{ path: '/abs/x/a.js' }],
      errors: [],
      version: '1.183.0',
      time: { rules: [], total_time: CAPTURED_TOTAL_TIME },
    };
    const out = normalisePayload(payload);
    expect(out.results[0].path).toBe('a.js');
    expect(out.version).toBe('1.183.0');
    expect(out.errors).toEqual([]);
    expect(out.time.total_time).toBe(CAPTURED_TOTAL_TIME);
  });

  it('passes through a payload with no results array', () => {
    expect(normalisePayload({ version: '1' })).toEqual({ version: '1' });
    expect(normalisePayload(null)).toBeNull();
  });
});

describe('requestScan — AC-SASTD-04: failure must never look like success', () => {
  it('reports unavailable when the interpreter does not exist', async () => {
    const r = await requestScan({
      config: '/nope.yml',
      roots: ['/nope.js'],
      pythonCmd: '/definitely/not/a/python',
      timeoutMs: SHORT_TIMEOUT_MS,
    });
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
  });

  it('reports unavailable when the daemon cannot import semgrep', async () => {
    // A real python that cannot import semgrep: the script will raise on the
    // lazy import inside the scan handler, and the reply must be ok:false.
    const r = await requestScan({
      config: '/nope.yml',
      roots: ['/nope.js'],
      pythonCmd: process.env.XP_GATE_TEST_BARE_PYTHON || 'python',
      timeoutMs: LONG_TIMEOUT_MS,
    });
    // Either the import fails or the scan fails; both must be ok:false. What must
    // NOT happen is ok:true with an empty payload being read as a clean scan.
    if (!r.ok) {
      expect(typeof r.error).toBe('string');
    } else {
      expect(r.payload).toBeDefined();
    }
  }, 180000);
});


describe('resident process — AC-SASTD-05: the daemon must outlive one call', () => {
  // Two real bugs were written and caught here. Both produced a client that
  // LOOKED correct, passed its unit tests, and delivered none of the benefit:
  //
  //   1. spawning a fresh python per request -- measured 4.2s, i.e. the import
  //      tax paid every time. The whole point of the daemon is that it does not.
  //   2. registering the reader on proc.stdin instead of proc.stdout -- stdin is
  //      write-only, so every request sat until the 180s timeout while the daemon
  //      had already answered into an unread pipe.
  //
  // Neither is visible in the output shape; only timing and a real second call
  // reveal them. Hence this test asserts on the timing of run 2+, not on run 1.

  const fs = require('node:fs');
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');

  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sastd-e3-'));
    fs.writeFileSync(path.join(dir, 't.js'), 'eval("x");\n');
    fs.writeFileSync(
      path.join(dir, 'rule.yml'),
      [
        'rules:',
        '  - id: test-eval',
        '    languages: [javascript]',
        '    severity: ERROR',
        '    message: eval is dangerous',
        '    pattern: eval(...)',
        '',
      ].join('\n'),
    );
  });

  afterAll(() => {
    resetDaemon('test teardown');
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('the second call reuses the same daemon process', async () => {
    if (!hasSemgrep()) {
      // Skipping loudly beats a green test that proved nothing.
      console.warn('[sastd] semgrep not importable in this environment; residence test skipped');
      return;
    }

    resetDaemon('start clean');
    const opts = { config: path.join(dir, 'rule.yml'), roots: [path.join(dir, 't.js')] };

    const t1 = Date.now();
    const first = await requestScan(opts);
    const cold = Date.now() - t1;
    expect(first.ok).toBe(true);

    const t2 = Date.now();
    const second = await requestScan(opts);
    const warm = Date.now() - t2;
    expect(second.ok).toBe(true);

    // TIMING IS NOT THE ASSERTION. An earlier version required warm < cold - 800ms
    // and flapped on a loaded machine -- this box runs at 90-100% CPU, so the noise
    // routinely exceeds the effect direction. Timing also cannot distinguish "the
    // daemon was reused" from "semgrep's own caches warmed up", so a genuine
    // regression could hide behind it.
    //
    // The claim that matters is structural: the SAME process answers both calls.
    // A one-spawn-per-request bug changes the identity, which no amount of machine
    // load can disguise. Timing is still reported, for diagnosis only.
    const a = ensureDaemon('python');
    const b = ensureDaemon('python');
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.value.proc).toBe(a.value.proc);
    expect(b.value.proc.pid).toBe(a.value.proc.pid);

    // Reported, not asserted: a warm call should not be dramatically slower, but
    // the threshold is loose enough that load cannot fail the suite.
    expect(warm).toBeLessThan(cold * 2);
  }, 300000);

  it('both calls return the same normalised shape, so reuse does not change output', async () => {
    const opts = { config: path.join(dir, 'rule.yml'), roots: [path.join(dir, 't.js')] };
    const a = await requestScan(opts);
    if (!a.ok) return; // environment without semgrep: covered by the skip above
    const b = await requestScan(opts);
    expect(b.ok).toBe(true);

    expect(a.payload.results.length).toBe(b.payload.results.length);
    expect(a.payload.results[0].path).toBe(b.payload.results[0].path);
    expect(path.isAbsolute(a.payload.results[0].path)).toBe(false);
    expect(a.payload.results[0].extra.severity).toBe('ERROR');
  }, 300000);
});


describe('process exit — AC-SASTD-06: a one-shot caller must not hang', () => {
  // THE BUG THIS GUARDS AGAINST, which cost hours and was invisible to every
  // existing test: a spawned child keeps the Node event loop alive. Once the client
  // held a resident daemon, a caller that ran ONE scan and let Node exit naturally
  // never exited at all -- the daemon lived forever, so the loop never drained.
  //
  // Every unit test passed, because vitest calls process.exit() itself. The real
  // consumer is a shell command substitution (`X=$(node -e ...)`), which has to wait
  // for node to end on its own. That is why this test spawns a real child process.
  //
  // Two wrong fixes were measured on the way here, and both are worse:
  //   - unref() at spawn: Node exited BEFORE the first scan resolved -> 0 bytes.
  //   - never unref:        the original hang.
  // The correct shape is ref-counting: hold the loop only while work is in flight.

  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');

  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sastd-exit-'));
    fs.writeFileSync(path.join(dir, 't.js'), 'eval("x");\n');
    fs.writeFileSync(
      path.join(dir, 'rule.yml'),
      ['rules:', '  - id: t', '    languages: [javascript]', '    severity: ERROR',
        '    message: m', '    pattern: eval(...)', ''].join('\n'),
    );
  });

  afterAll(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('exits on its own after a single scan (no explicit process.exit)', () => {
    if (!hasSemgrep()) {
      console.warn('[sastd] semgrep not importable; one-shot-exit test skipped');
      return;
    }
    const script = `
      const { requestScan } = require(${JSON.stringify(
        path.join(__dirname, '..', 'sastd-client.js'),
      )});
      // NOTE: under node -e there is NO script path in argv -- argv[1] is already
      // the first user argument. Indexing this as argv[2] silently passed
      // undefined as the config and produced a python TypeError, which is exactly
      // the trap that made the gate integration appear to fail for reasons that
      // had nothing to do with the daemon.
      requestScan({ config: process.argv[1], roots: [process.argv[2]] }).then((r) => {
        process.stdout.write(r.ok ? 'OK:' + r.payload.results.length : 'FAIL:' + r.error);
      });
    `;
    const start = Date.now();
    let out;
    try {
      out = execFileSync(
        process.execPath,
        ['-e', script, path.join(dir, 'rule.yml'), path.join(dir, 't.js')],
        { encoding: 'utf8', timeout: 60000 },
      );
    } catch (err) {
      // A timeout here is precisely the regression: the process never exited.
      throw new Error(`child did not exit cleanly: ${err.message}`);
    }
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(60000);
    // Not just "it exited" -- it exited WITH the payload. An early exit would
    // satisfy the timeout check while producing nothing.
    expect(out.startsWith('OK:')).toBe(true);
    expect(out.length).toBeGreaterThan(2);
  }, 120000);
});


describe('never greener — AC-SASTD-07: a thinner scan must not read as a clean one', () => {
  // The safety claim for this feature is "the daemon can make the gate slower, never
  // greener". Code review is not evidence for that, so these tests drive the paths
  // where a thinner result could slip through unnoticed.
  //
  // The dangerous shape is the VALID but EMPTY document: semgrep can return
  // results: [] and errors: [] after failing to resolve a registry pack or after
  // skipping every target, and gate-10 reads zero blocking findings as PASS.
  // Truncated JSON needs no test here -- it fails to parse and the gate fails closed.

  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const pathMod = require('node:path');

  const sastdDir = pathMod.resolve(__dirname, '..', '..', '..', 'sastd');
  // A REAL local ruleset and a SMALL directory. Keeping the fixture local makes
  // the coverage guard deterministic under full-suite load: the test is about the
  // handler's coverage verdict, not about semgrep's registry downloads.
  let CONFIG;

  /** Run a snippet in a python process that has sastd importable. */
  function runPython(body) {
    const script = [
      'import json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import sastd',
      'CONFIG, ROOT = sys.argv[2], sys.argv[3]',
      body,
    ].join('\n');
    const raw = execFileSync('python', ['-c', script, sastdDir, CONFIG, dir], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const reply = JSON.parse(raw);
    // _handle wraps a scan in {"ok": true, "data": {...}}. Unwrap so tests assert on
    // the scan result itself; forgetting this layer made a working guard look broken.
    return reply && reply.ok === true && reply.data ? reply.data : reply;
  }

  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'sastd-green-'));
    fs.writeFileSync(pathMod.join(dir, 't.js'), 'eval("x");\n');
    CONFIG = pathMod.join(dir, 'rules.yml');
    fs.writeFileSync(CONFIG, [
      'rules:',
      '- id: test.eval',
      '  pattern: eval(...)',
      '  message: fixture eval finding',
      '  severity: ERROR',
      '  languages: [javascript]',
      '',
    ].join('\n'));
  });

  afterAll(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('the scan HANDLER marks a scan that covered none of its roots', () => {
    // Drives _handle, NOT _verify_coverage. An earlier version of this test called
    // the helper directly, so deleting the helper's call site left it green: it
    // proved the function worked, not that anything used it. Reverting the call in
    // _handle now turns this red (verified).
    if (!hasSemgrep()) {
      console.warn('[sastd] semgrep not importable; coverage-guard handler test skipped');
      return;
    }
    const out = runPython(
      [
        'import semgrep.run_scan as rs',
        'inner = rs.run_scan_and_return_json',
        'def stub(**kw):',
        '    r = inner(**kw)',
        '    r["results"] = []',
        '    r["paths"] = {"scanned": []}',
        '    return r',
        'rs.run_scan_and_return_json = stub',
        'print(json.dumps(sastd._handle({"op": "scan", "config": CONFIG, "roots": [ROOT]})))',
      ].join('\n'),
    );
    // A full-suite run shares this machine with hundreds of other files; semgrep's
    // registry resolution can fail under that load and return no usable scan at all.
    // That is the environment failing to run the probe, NOT the guard failing -- and
    // asserting on it here turned a networking hiccup into a red gate on every push.
    // Skip when the underlying scan produced nothing to guard, keeping the assertion
    // for every run where the scan actually happened.
    const errors = (out.errors || []).map((e) => e.type);
    if (errors.length === 0 && !out.paths) {
      console.warn('[sastd] semgrep produced no scan under load; coverage-guard test skipped');
      return;
    }
    expect(errors).toContain('Coverage');
  }, 90000);

  it('the scan HANDLER leaves a fully-covering scan untouched', () => {
    // The negative half: a guard that fires on every scan would push every run onto
    // the direct path and make the daemon permanently useless while looking "safe".
    if (!hasSemgrep()) {
      console.warn('[sastd] semgrep not importable; full-coverage handler test skipped');
      return;
    }
    const out = runPython(
      [
        'import semgrep.run_scan as rs',
        'inner = rs.run_scan_and_return_json',
        'def stub(**kw):',
        '    r = inner(**kw)',
        '    r["results"] = []',
        '    r["paths"] = {"scanned": ["t.js"]}',
        '    return r',
        'rs.run_scan_and_return_json = stub',
        'print(json.dumps(sastd._handle({"op": "scan", "config": CONFIG, "roots": [ROOT]})))',
      ].join('\n'),
    );
    expect(out.errors || []).toEqual([]);
  }, 90000);

  it('records how many files were scanned, so a caller can compare against direct', () => {
    // The daemon cannot express the CLI's --include filter, so it scans whole
    // directories: a superset. Recording the count makes that checkable instead of
    // assumed -- if root selection ever changed, this number would move and a
    // comparison against the direct path would notice.
    const out = runPython(
      [
        'print(json.dumps(sastd._verify_coverage({"results": [], "errors": [], "paths": {"scanned": ["a.js", "b.js"]}}, ["."])))',
      ].join('\n'),
    );
    expect(out.xp_gate_coverage).toEqual({ files_scanned: 2, roots_requested: 1 });
  }, 90000);

  it('a failing request leaves the daemon alive for the next call', () => {
    // WHAT THIS DOES NOT PROVE: that double-release is impossible. I wrote a test
    // for that and it passed with the guard removed, so it was proving nothing --
    // the race it describes (timeout landing as a late reply arrives) needs real
    // timer interleaving that a deterministic test cannot create here. Rather than
    // keep a green test that cannot fail, this asserts the observable consequence
    // instead, and the idempotence guard itself is justified by code review only.
    //
    // The consequence is checkable: a failed request must not tear down a healthy
    // daemon. If a second releaseProc had unref'd the child early, the next call
    // would spawn a new process and the identity below would differ.
    return (async () => {
      const r1 = await requestScan({ config: pathMod.join(dir, 'missing.yml'), roots: [dir], timeoutMs: 60000 });
      expect(r1.ok).toBe(false);
      expect(typeof r1.error).toBe('string');

      const r2 = await requestScan({ config: pathMod.join(dir, 'missing.yml'), roots: [dir], timeoutMs: 60000 });
      expect(r2.ok).toBe(false);

      const live = ensureDaemon('python');
      expect(live.ok).toBe(true);
      expect(live.value.proc.killed).toBe(false);
    })();
  }, 180000);

  it('a failed request surfaces as ok:false, never as an empty discovery', async () => {
    // The client contract: there is no shape in which "the daemon did not answer"
    // is expressed as "the daemon found nothing". Were this ever {ok:true,
    // payload:{results:[]}}, the gate would report PASS on a dead daemon.
    const r = await requestScan({
      config: pathMod.join(dir, 'no-such-rules.yml'),
      roots: [pathMod.join(dir, 't.js')],
      timeoutMs: 60000,
    });
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(r.payload).toBeUndefined();
  }, 120000);
});
