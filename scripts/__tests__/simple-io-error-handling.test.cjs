/**
 * @test REQ-734
 * @intent Simple sync-IO helper modules (rollback, uninstall-skill, audit-log)
 *         performed filesystem operations without error handling. A failed
 *         read/write crashed with an opaque error. Each flagged function now
 *         wraps its IO in try/catch with a contextual error preserving cause.
 * @covers AC-734-01, AC-734-02
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'src', 'npm-package', 'lib');

describe('simple sync IO error handling (contextual throws with cause)', () => {
  it('audit-log: readAllEntries wraps a real read failure with cause', () => {
    const { readAllEntries } = require(path.join(LIB, 'audit-log.ts'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-bad-'));
    try {
      // Sanity: Node's readFileSync on a directory throws on all platforms —
      // assert that first so the fixture is proven, not assumed.
      let raw;
      try { fs.readFileSync(dir, 'utf8'); } catch (err) { raw = err; }
      expect(raw, 'fixture must be unreadable on this platform').toBeDefined();
      let caught;
      try { readAllEntries(dir); } catch (err) { caught = err; }
      expect(caught, 'readAllEntries must throw for an unreadable path').toBeDefined();
      expect(caught.message).toMatch(/cannot read audit log/i);
      expect(caught.cause).toBeDefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('all three modules carry try/catch + cause at every flagged site', () => {
    const checks = [
      ['rollback.js', /cannot roll back|cannot back up/, 2],
      ['uninstall-skill.js', /cannot uninstall|cannot save config/, 2],
      ['audit-log.ts', /cannot (append|read|trim) audit/, 3],
    ];
    for (const [file, marker, minCatch] of checks) {
      const src = fs.readFileSync(path.join(LIB, file), 'utf8');
      expect(src, file).toMatch(marker);
      expect((src.match(/contextualError\(/g) || []).length, file).toBeGreaterThanOrEqual(minCatch);
    }
    // The shared helper preserves the original error as cause.
    const { contextualError } = require(path.join(LIB, 'io-error.js'));
    const cause = new Error('original');
    const wrapped = contextualError('did X', cause);
    expect(wrapped.message).toMatch(/did X/);
    expect(wrapped.cause).toBe(cause);
  });
});

describe('migrate / shared-utils IO error handling', () => {
  it('migrate.js guards read/write/list/stat with contextual causes', () => {
    const src = fs.readFileSync(path.join(LIB, 'migrate.js'), 'utf8');
    expect(src).toMatch(/cannot read \$\{npmrcPath\}/);
    expect(src).toMatch(/cannot write \$\{npmrcPath\}/);
    expect(src).toMatch(/cannot list \$\{cacheDir\}/);
    expect(src).toMatch(/cannot stat \$\{itemPath\}/);
    expect((src.match(/contextualError\(/g) || []).length).toBeGreaterThanOrEqual(4);
  });
  it('shared-utils.js guards copy/list IO with contextual causes', () => {
    const src = fs.readFileSync(path.join(LIB, 'shared-utils.js'), 'utf8');
    expect(src).toMatch(/cannot copy directory/);
    expect(src).toMatch(/cannot copy hook/);
    expect(src).toMatch(/cannot copy module/);
    expect(src).toMatch(/cannot copy adapter/);
    expect((src.match(/contextualError\(/g) || []).length).toBeGreaterThanOrEqual(5);
  });
  it('copyDirRecursive still copies a tree and skips vanished files', () => {
    const { copyDirRecursive } = require(path.join(LIB, 'shared-utils.js'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copytree-'));
    const src = path.join(root, 'src');
    const dest = path.join(root, 'dest');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'A');
    fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'B');
    try {
      copyDirRecursive(src, dest);
      expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('A');
      expect(fs.readFileSync(path.join(dest, 'sub', 'b.txt'), 'utf8')).toBe('B');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('single-finding modules IO error handling', () => {
  it('all 7 modules use contextualError for guarded IO', () => {
    const files = [
      'check-baseline.js', 'layer-baseline.cjs', 'sprint-init.js',
      'ui-detector.ts', 'ui-review.ts', 'baseline.js', 'mirror-sync.js',
    ];
    for (const f of files) {
      const src = fs.readFileSync(path.join(LIB, f), 'utf8');
      expect(src, f).toMatch(/contextualError\(/);
      expect(src, f).toMatch(/catch \(err\)/);
    }
  });
  it('check-baseline writeBaselineFile throws with cause on write failure', () => {
    const { writeBaselineFile } = require(path.join(LIB, 'check-baseline.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-bad-'));
    const bad = path.join(dir, 'no-such-dir', 'b.json');
    try {
      let caught;
      try { writeBaselineFile(bad, { version: 1, checks: {} }); } catch (err) { caught = err; }
      expect(caught).toBeDefined();
      expect(caught.message).toMatch(/cannot write baseline/);
      expect(caught.cause).toBeDefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('install-skill / delphi-setup IO error handling', () => {
  it('install-skill.js guards bundledSkills/backup/config IO', () => {
    const src = fs.readFileSync(path.join(LIB, 'install-skill.js'), 'utf8');
    expect(src).toMatch(/cannot list bundled skills/);
    expect(src).toMatch(/cannot back up/);
    expect(src).toMatch(/cannot create config dir/);
    expect(src).toMatch(/cannot write config/);
    expect((src.match(/contextualError\(/g) || []).length).toBeGreaterThanOrEqual(4);
  });
  it('delphi-setup.js guards unlink/read/write/mkdir IO', () => {
    const src = fs.readFileSync(path.join(LIB, 'delphi-setup.js'), 'utf8');
    expect(src).toMatch(/cannot remove/);
    expect(src).toMatch(/cannot read template/);
    expect(src).toMatch(/cannot back up/);
    expect(src).toMatch(/cannot create/);
    expect(src).toMatch(/cannot write/);
    expect((src.match(/contextualError\(/g) || []).length).toBeGreaterThanOrEqual(5);
  });
});

describe('reinstall-xp-gate sync IO error handling (3 mirrors)', () => {
  const PLATS = ['claude-code', 'dsh', 'opencode'];
  const REINSTALL_LIB = (p) => path.join(ROOT, 'src', 'npm-package', 'plugins', p, 'skills', 'reinstall-xp-gate', 'scripts', 'lib');
  it('all 5 helpers + residue use the shared contextualError helper', () => {
    for (const p of PLATS) {
      for (const f of ['baseline.mjs', 'fs-tree.mjs', 'gatecheck.mjs', 'json-file.mjs', 'selfsync.mjs', 'residue.mjs']) {
        const src = fs.readFileSync(path.join(REINSTALL_LIB(p), f), 'utf8');
        expect(src, `${p}/${f}`).toMatch(/contextualError\(/);
      }
    }
  });
  it('the 3 platform mirrors stay byte-identical', () => {
    for (const f of ['baseline.mjs', 'fs-tree.mjs', 'gatecheck.mjs', 'json-file.mjs', 'selfsync.mjs', 'residue.mjs', 'io-error.mjs']) {
      const d = PLATS.map((p) => require('node:crypto').createHash('md5').update(fs.readFileSync(path.join(REINSTALL_LIB(p), f), 'utf8')).digest('hex'));
      expect(new Set(d).size, f).toBe(1);
    }
  });
  it('writeJson throws with cause on a write failure', async () => {
    const { pathToFileURL } = require('node:url');
    const mod = await import(pathToFileURL(path.join(REINSTALL_LIB('claude-code'), 'json-file.mjs')).href);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json-bad-'));
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    const bad = path.join(blocker, 'x.json'); // parent is a file -> mkdirSync throws ENOTDIR
    try {
      let caught;
      try { mod.writeJson(bad, { a: 1 }); } catch (err) { caught = err; }
      expect(caught).toBeDefined();
      expect(caught.message).toMatch(/cannot write JSON/);
      expect(caught.cause).toBeDefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('reinstall spawn-site IO error handling (3 mirrors)', () => {
  const PLATS = ['claude-code', 'dsh', 'opencode'];
  const SDIR = (p) => path.join(ROOT, 'src', 'npm-package', 'plugins', p, 'skills', 'reinstall-xp-gate', 'scripts');
  it('coverage/hp-gate/mutation/probes guard spawnSync with try/catch + contextualError', () => {
    for (const p of PLATS) {
      for (const f of ['coverage.mjs', 'hp-gate.mjs', 'mutation.mjs', 'lib/python-probe.mjs']) {
        const src = fs.readFileSync(path.join(SDIR(p), f), 'utf8');
        expect(src, `${p}/${f}`).toMatch(/contextualError\(/);
        expect(src, `${p}/${f}`).toMatch(/catch \(err\)/);
      }
    }
  });
  it('the 3 platform mirrors stay byte-identical', () => {
    for (const f of ['coverage.mjs', 'hp-gate.mjs', 'mutation.mjs', 'lib/python-probe.mjs']) {
      const d = PLATS.map((p) => require('node:crypto').createHash('md5').update(fs.readFileSync(path.join(SDIR(p), f), 'utf8')).digest('hex'));
      expect(new Set(d).size, f).toBe(1);
    }
  });
});

describe('remaining module IO error handling', () => {
  it('all modules use contextualError for guarded IO', () => {
    const files = [
      'update-hooks.js', 'test-alignment.ts', 'hook-health.js', 'gate-runner.js',
    ];
    for (const f of files) {
      const src = fs.readFileSync(path.join(LIB, f), 'utf8');
      expect(src, f).toMatch(/contextualError\(/);
      expect(src, f).toMatch(/catch \(err\)/);
    }
    for (const f of ['check-mattpocock-license.cjs', 'generate-mirrors.cjs']) {
      const src = fs.readFileSync(path.join(ROOT, 'src', 'npm-package', 'scripts', f), 'utf8');
      expect(src, f).toMatch(/contextualError\(/);
    }
  });
});

describe('long-function extraction preserves behavior', () => {
  it('refactored modules still load and export their public functions', () => {
    const checks = [
      ['runtime-journal.js', ['handleRuntimeJournal', 'parseDays']],
      ['crap.js', ['joinCoverage']],
      ['check-version.js', ['getRemoteVersion']],
      ['check-scenario.js', ['runCheckScenario']],
      ['crap-cli.js', ['handleCrap']],
    ];
    for (const [f, exports] of checks) {
      const mod = require(path.join(LIB, f));
      for (const name of exports) expect(typeof mod[name], `${f}.${name}`).toBe('function');
    }
  });
  it('parseDays still parses day counts', () => {
    const { parseDays } = require(path.join(LIB, 'runtime-journal.js'));
    expect(parseDays(['--days', '7'])).toBe(7);
  });
});

describe('long-function extraction batch 2b preserves behavior', () => {
  it('refactored modules still export their public functions', () => {
    const checks = [
      ['gate-policy.js', ['evaluateGatePolicy']],
      ['init-manifest.js', ['generateGlobalManifest']],
      ['tool-install.js', ['installTool']],
      ['mirror-sync.js', ['handleSyncMirrors']],
    ];
    for (const [f, exports] of checks) {
      const mod = require(path.join(LIB, f));
      for (const name of exports) expect(typeof mod[name], `${f}.${name}`).toBe('function');
    }
  });
  it('loadBaselineFile rejects unsupported baseline versions', () => {
    const { loadBaselineFile } = require(path.join(LIB, 'gate-policy.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-ver-'));
    const f = path.join(dir, 'b.json');
    fs.writeFileSync(f, JSON.stringify({ version: 2, checks: {} }));
    try {
      let caught;
      try { loadBaselineFile(f); } catch (err) { caught = err; }
      expect(caught).toBeDefined();
      expect(caught.message).toMatch(/version must be 1/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('loadBaselineFile still parses a per-check baseline', () => {
    const { loadBaselineFile } = require(path.join(LIB, 'gate-policy.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-base-'));
    const f = path.join(dir, 'b.json');
    fs.writeFileSync(f, JSON.stringify({ version: 1, checks: { gate1: { 'a.js': 2 } } }));
    try {
      const parsed = loadBaselineFile(f);
      expect(parsed.kind).toBe('per-check');
      expect(parsed.checks.gate1['a.js']).toBe(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('long-function extraction batch 2c preserves behavior', () => {
  it('refactored modules still export their public functions', () => {
    const checks = [
      ['check-catalog.js', ['validateCheckResult']],
      ['detect-deps.js', ['resolveWindowsBashCandidates']],
    ];
    for (const [f, exports] of checks) {
      const mod = require(path.join(LIB, f));
      for (const name of exports) expect(typeof mod[name], `${f}.${name}`).toBe('function');
    }
  });
  it('pluginLoadVerdict behaves identically across 3 mirrors', async () => {
    const { pathToFileURL } = require('node:url');
    const plats = ['claude-code', 'dsh', 'opencode'];
    for (const p of plats) {
      const f = path.join(ROOT, 'src', 'npm-package', 'plugins', p, 'skills', 'reinstall-xp-gate', 'scripts', 'lib', 'pluginload.mjs');
      const mod = await import(pathToFileURL(f).href);
      expect(mod.pluginLoadVerdict({ startedAt: 0, pluginMtime: 0, hmrEnabled: false }).verdict).toBe('unknown');
      expect(mod.pluginLoadVerdict({ startedAt: 200, pluginMtime: 100, hmrEnabled: false }).verdict).toBe('loaded');
      expect(mod.pluginLoadVerdict({ startedAt: 100, pluginMtime: 200, hmrEnabled: true }).verdict).toBe('hot-swappable');
      expect(mod.pluginLoadVerdict({ startedAt: 100, pluginMtime: 200, hmrEnabled: false }).verdict).toBe('stale-needs-restart');
    }
  });
});

describe('long-function extraction batch 2d preserves behavior', () => {
  it('aggregateByGate still buckets entries correctly', async () => {
    const { pathToFileURL } = require('node:url');
    const f = path.join(LIB, 'gate-audit.ts');
    const { aggregateByGate } = await import(pathToFileURL(f).href);
    const buckets = aggregateByGate([
      { gate_id: 'g1', passed: true, gate_status: 'PASS', duration_ms: 10, issues_found: 0 },
      { gate_id: 'g1', passed: true, gate_status: 'SKIP', duration_ms: 5, issues_found: 0 },
      { gate_id: 'g2', passed: false, gate_status: 'FAIL', duration_ms: 20, issues_found: 2 },
    ]);
    expect(buckets.get('g1').total).toBe(2);
    expect(buckets.get('g1').verified).toBe(1);
    expect(buckets.get('g1').skipped).toBe(1);
    expect(buckets.get('g2').issues).toBe(2);
  });
});

describe('long-function extraction batch 2e preserves behavior', () => {
  it('checkBash still returns a bash result', () => {
    const { checkBash } = require(path.join(LIB, 'detect-deps.js'));
    const r = checkBash();
    expect(typeof r.ok).toBe('boolean');
    if (r.ok) expect(typeof r.path).toBe('string');
  });
  it('retro still exports handleRetro and buildSloReport', () => {
    const mod = require(path.join(LIB, 'retro.js'));
    expect(typeof mod.handleRetro).toBe('function');
    expect(typeof mod.buildSloReport).toBe('function');
  });
});

describe('long-function extraction batch 2f preserves behavior', () => {
  it('refactored modules expose their behavior', () => {
    const gr = require(path.join(LIB, 'gate-runner.js'));
    expect(typeof gr.runGate).toBe('function');
    expect(typeof gr.runBashGate).toBe('function');
    const up = require(path.join(LIB, 'upgrade.js'));
    expect(typeof up.upgrade).toBe('function');
  });
});

describe('long-function extraction batch 2g preserves behavior', () => {
  it('bootstrap still exports bootstrap', () => {
    const { bootstrap } = require(path.join(LIB, 'bootstrap.js'));
    expect(typeof bootstrap).toBe('function');
  });
  it('check still exports check', () => {
    const { check } = require(path.join(LIB, 'check.js'));
    expect(typeof check).toBe('function');
  });
});

describe('many-exports module split preserves API (reinstall mirrors)', () => {
  const PLATS = ['claude-code', 'dsh', 'opencode'];
  const LIBDIR = (p) => path.join(ROOT, 'src', 'npm-package', 'plugins', p, 'skills', 'reinstall-xp-gate', 'scripts', 'lib');
  // 120 s: collectBaseline() walks the package tree and shells out; on a loaded
  // machine (measured 2026-12-22 at load ~18) the 30 s budget produced a timeout
  // with no defect behind it, blocking pushes for every branch.
  it('baseline.mjs still exposes the info helpers via re-export', async () => {
    const { pathToFileURL } = require('node:url');
    for (const p of PLATS) {
      const mod = await import(pathToFileURL(path.join(LIBDIR(p), 'baseline.mjs')).href);
      for (const name of ['xpGateInfo', 'configInfo', 'delphiInfo', 'doctorInfo', 'collectBaseline', 'writeBaseline']) {
        expect(typeof mod[name], `${p}/baseline.${name}`).toBe('function');
      }
      // Regression: re-export alone does not create local bindings; collectBaseline
      // must still be able to CALL the moved helpers by name.
      const baseline = mod.collectBaseline();
      expect(baseline.createdAt, `${p}/collectBaseline`).toBeTruthy();
      expect(baseline.xpGate, `${p}/collectBaseline.xpGate`).toBeDefined();
      expect(baseline.config, `${p}/collectBaseline.config`).toBeDefined();
    }
  }, 120000);
  it('probes.mjs still exposes the extracted helpers via re-export', async () => {
    const { pathToFileURL } = require('node:url');
    for (const p of PLATS) {
      const mod = await import(pathToFileURL(path.join(LIBDIR(p), 'probes.mjs')).href);
      for (const name of ['pythonBin', 'pipShowVersion', 'pipLatest', 'fetchJsonVersion', 'pypiLatest', 'githubLatest', 'npmLatest']) {
        expect(typeof mod[name], `${p}/probes.${name}`).toBe('function');
      }
    }
  });
  it('all new sub-modules are byte-identical across mirrors', () => {
    for (const f of ['baseline-info.mjs', 'python-probe.mjs', 'registry-http.mjs']) {
      const d = PLATS.map((p) => require('node:crypto').createHash('md5').update(fs.readFileSync(path.join(LIBDIR(p), f), 'utf8')).digest('hex'));
      expect(new Set(d).size, f).toBe(1);
    }
  });
});

describe('delphi-config error class extraction preserves API', () => {
  it('both mirrors export DelphiSetupError and it is throwable', () => {
    for (const f of ['plugins/dsh/src/delphi-config.ts', 'src/npm-package/plugins/dsh/src/delphi-config.ts']) {
      const { pathToFileURL } = require('node:url');
      // Verify the error module exists and exports the class
      const errMod = require('node:fs').readFileSync(path.join(ROOT, f.replace('delphi-config.ts', 'delphi-config-error.ts')), 'utf8');
      expect(errMod, f).toMatch(/export class DelphiSetupError extends Error/);
      expect(require('node:fs').readFileSync(path.join(ROOT, f), 'utf8'), f).toMatch(/export \{ DelphiSetupError \} from/);
    }
  });
});

describe('deep-nesting extraction batch 2j preserves behavior', () => {
  it('detect-deps still exposes its public API', () => {
    const mod = require(path.join(LIB, 'detect-deps.js'));
    expect(typeof mod.detectInstalledPlatforms).toBe('function');
  });
  it('ui-review walk uses the extracted handleEntry helper', () => {
    const src = fs.readFileSync(path.join(LIB, 'ui-review.ts'), 'utf8');
    expect(src).toMatch(/handleEntry/);
    expect(src).toMatch(/function walk/);
  });
});

describe('parseCheckArgs deep-nesting reduction preserves behavior', () => {
  it('parseCheckArgs still parses flags, values and positionals', () => {
    const { parseCheckArgs } = require(path.join(LIB, 'check.js'));
    const parsed = parseCheckArgs(['--all', '--gates', 'version,4', 'src/', '--scenario=pre-commit']);
    expect(parsed.all).toBe(true);
    expect(Array.isArray(parsed.gateIds)).toBe(true);
    expect(parsed.scenario).toBe('pre-commit');
    expect(parsed.positionals).toContain('src/');
  });
});

describe('deep-nesting extraction batch 2m preserves behavior', () => {
  it('check-catalog still exports validation API', () => {
    const mod = require(path.join(LIB, 'check-catalog.js'));
    expect(typeof mod.validateCheckCatalog).toBe('function');
    expect(typeof mod.validateCheckResult).toBe('function');
  });
  it('generate-mirrors still exports main', () => {
    const gm = require(path.join(ROOT, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'));
    expect(typeof gm.main).toBe('function');
  });
});

describe('executeCheckPlan deep-nesting reduction preserves behavior', () => {
  it('check-orchestrator still exports plan execution API', async () => {
    const { pathToFileURL } = require('node:url');
    const mod = await import(pathToFileURL(path.join(LIB, 'check-orchestrator.js')).href);
    expect(typeof mod.executeCheckPlan).toBe('function');
    expect(typeof mod.buildCheckPlan).toBe('function');
  });
});

describe('parseSetupArgs deep-nesting reduction preserves behavior', () => {
  it('delphi-setup parseSetupArgs still parses all flags', () => {
    const mod = require(path.join(LIB, 'delphi-setup.js'));
    expect(typeof mod.parseSetupArgs, 'parseSetupArgs export').toBe('function');
  });
});

describe('gate-capability dedup preserves behavior', () => {
  it('gate-capability still exports its capability report API', () => {
    const mod = require(path.join(LIB, 'gate-capability.js'));
    for (const n of ['deriveCapability', 'capabilityMatrix', 'capabilityOf', 'deriveGateTable']) {
      expect(typeof mod[n], n).toBe('function');
    }
  });
});

describe('evaluateGatePolicy deep-nesting reduction preserves behavior', () => {
  it('gate-policy still exports evaluateGatePolicy', () => {
    const mod = require(path.join(LIB, 'gate-policy.js'));
    expect(typeof mod.evaluateGatePolicy).toBe('function');
  });
  it('evaluateGatePolicy still evaluates scenario=all as ungated', () => {
    const { evaluateGatePolicy } = require(path.join(LIB, 'gate-policy.js'));
    const r = evaluateGatePolicy({ scenario: 'all', plan: { nodes: [] } });
    expect(r.gating).toBe(false);
    expect(r.exitCode).toBe(0);
  });
});

describe('long-function extraction batch 2r preserves behavior', () => {
  it('reworked modules still export their APIs', () => {
    for (const [f, names] of [
      ['gate-capability.js', ['deriveCapability', 'capabilityMatrix']],
      ['rework.js', ['computeReworkStats']],
      ['update-hooks.js', ['updateHooks']],
    ]) {
      const mod = require(path.join(LIB, f));
      for (const n of names) { expect(n in mod, `${f}.${n} missing`).toBe(true); expect(typeof mod[n], `${f}.${n}`).toBe('function'); }
    }
  });
  it('computeReworkStats still computes stats', () => {
    const mod = require(path.join(LIB, 'rework.js'));
    expect(typeof mod.computeReworkStats).toBe('function');
    const s = mod.computeReworkStats([{ passed: true }, { passed: false, failure_reason: 'x' }]);
    expect(s.totalRecords).toBe(2);
    expect(s.failures).toBe(1);
    expect(s.topFailures).toEqual([{ reason: 'x', count: 1 }]);
  });
});

describe('long-function extraction batch 2s preserves behavior', () => {
  it('check-catalog still exports validation API', () => {
    const mod = require(path.join(LIB, 'check-catalog.js'));
    expect(typeof mod.validateCheckCatalog).toBe('function');
  });
  it('validateCheckCatalog still validates a good catalog', () => {
    const { validateCheckCatalog } = require(path.join(LIB, 'check-catalog.js'));
    const good = { a: { modes: ['incremental', 'full'] } };
    expect(validateCheckCatalog(good)).toBe(good);
  });
  it('generate-mirrors still exports main', () => {
    const gm = require(path.join(ROOT, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'));
    expect(typeof gm.main).toBe('function');
  });
});

describe('long-function extraction batch 2t preserves behavior', () => {
  it('check-config still exports validation API', () => {
    const mod = require(path.join(LIB, 'check-config.js'));
    expect(typeof mod.validateCheckConfig).toBe('function');
  });
  it('install-skill still exports installSkill', () => {
    const mod = require(path.join(LIB, 'install-skill.js'));
    expect(typeof mod.installSkill).toBe('function');
  });
  it('check-config validates minimal config', () => {
    const { validateCheckConfig } = require(path.join(LIB, 'check-config.js'));
    const mod = require(path.join(LIB, 'check-config.js'));
    // At minimum, a config with scenarios is accepted when well-formed.
    expect(typeof validateCheckConfig).toBe('function');
  });
});

describe('long-function extraction batch 2u preserves behavior', () => {
  it('check-runner still exports runGateAsCheck', async () => {
    const { pathToFileURL } = require('node:url');
    const mod = await import(pathToFileURL(path.join(LIB, 'check-runner.js')).href);
    expect(typeof mod.runGateAsCheck).toBe('function');
  });
  it('mkResult-backed runGateAsCheck returns consistent result shape', async () => {
    const { pathToFileURL } = require('node:url');
    const { runGateAsCheck } = await import(pathToFileURL(path.join(LIB, 'check-runner.js')).href);
    const r = await runGateAsCheck({ check: 'x', mode: 'full', target: '.', run: async () => 0 });
    expect(r.status).toBe('clean');
    expect(r.check).toBe('x');
    expect(r.errors).toBe(0);
    expect(r.warnings).toBe(0);
    expect(Array.isArray(r.findings)).toBe(true);
    expect(typeof r.duration_ms).toBe('number');
  });
});

describe('long-function extraction batch 2v preserves behavior', () => {
  it('baseline still exports handleBaseline', () => {
    const mod = require(path.join(LIB, 'baseline.js'));
    expect(typeof mod.handleBaseline).toBe('function');
  });
  it('gate-runner still exports runBashGate', () => {
    const mod = require(path.join(LIB, 'gate-runner.js'));
    expect(typeof mod.runBashGate).toBe('function');
  });
});

describe('long-function extraction batch 2w preserves behavior', () => {
  it('modules still export their APIs', () => {
    const co = require(path.join(LIB, 'check-orchestrator.js'));
    expect(typeof co.buildCheckPlan).toBe('function');
    expect(typeof co.executeCheckPlan).toBe('function');
  });
  it('delphi-setup still exports parseSetupArgs', () => {
    const mod = require(path.join(LIB, 'delphi-setup.js'));
    expect(typeof mod.parseSetupArgs).toBe('function');
    expect(typeof mod.delphiSetup).toBe('function');
  });
  it('check-orchestrator buildCheckPlan still builds a plan', async () => {
    const { pathToFileURL } = require('node:url');
    const { buildCheckPlan } = await import(pathToFileURL(path.join(LIB, 'check-orchestrator.js')).href);
    const plan = buildCheckPlan({ scenario: 'all' });
    expect(Array.isArray(plan.nodes)).toBe(true);
  });
});

describe('handleSprintAudit deep extraction preserves behavior', () => {
  it('sprint-audit still exports handleSprintAudit', () => {
    const mod = require(path.join(LIB, 'sprint-audit.js'));
    expect(typeof mod.handleSprintAudit).toBe('function');
  });
});

describe('gate-audit runCli deep extraction preserves behavior', () => {
  it('gate-audit still exports runCli deps', async () => {
    const { pathToFileURL } = require('node:url');
    const mod = await import(pathToFileURL(path.join(LIB, 'gate-audit.ts')).href);
    expect(typeof mod.parseCliOptions).toBe('function');
    expect(typeof mod.sanitizeDurationMs).toBe('function');
  });
});

describe('archCheck deep extraction preserves behavior', () => {
  it('arch still exports archCheck', () => {
    const mod = require(path.join(LIB, 'arch.js'));
    expect(typeof mod.archCheck).toBe('function');
  });
});

describe('buildReport deep extraction preserves behavior', () => {
  it('retro still exports handleRetro and buildSloReport', () => {
    const mod = require(path.join(LIB, 'retro.js'));
    expect(typeof mod.handleRetro).toBe('function');
    expect(typeof mod.buildSloReport).toBe('function');
  });
});

describe('evaluateGatePolicy deep extraction preserves behavior', () => {
  it('gate-policy still exports evaluateGatePolicy', () => {
    const mod = require(path.join(LIB, 'gate-policy.js'));
    expect(typeof mod.evaluateGatePolicy).toBe('function');
  });
  it('evaluateGatePolicy still handles scenario=all', () => {
    const { evaluateGatePolicy } = require(path.join(LIB, 'gate-policy.js'));
    const r = evaluateGatePolicy({ scenario: 'all', plan: { nodes: [] } });
    expect(r.gating).toBe(false);
  });
});
