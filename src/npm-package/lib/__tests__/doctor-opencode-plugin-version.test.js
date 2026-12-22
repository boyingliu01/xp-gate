/**
 * @test REQ-896 doctor must compare the OpenCode plugin against ITS OWN latest,
 *       never against the xp-gate CLI version
 * @intent #896: `diagnoseOpenCodePlugin` warned whenever the plugin version
 *         differed from the CLI version, on the stated assumption that "they
 *         should match". They are independent packages published from the same
 *         repo but NOT released in lockstep: `@boyingliu01/opencode-plugin`
 *         declares no dependency on `@boyingliu01/xp-gate` at all, so matching
 *         versions was a coincidence that expired at 0.41.0.
 *
 *         The consequence was a WARN that could never clear on a fully current
 *         install, advising `npm update` — a command that re-resolves to the
 *         version already installed. A check whose remediation is a no-op trains
 *         people to ignore the check, which is the exact "not checked looks like
 *         passed" family this repository keeps producing.
 *
 *         The comparison is now version-vs-its-own-latest, and an unreachable
 *         registry is its own state — never a PASS, never a WARN.
 *
 *         Every case below injects both the install location and the registry
 *         answer, so the suite never touches the network: the pre-commit chain
 *         must not wait on npm, and a test that does is flaky by construction.
 *
 * @covers AC-896-01 a plugin on its own latest PASSes even when the CLI differs
 * @covers AC-896-02 a plugin BEHIND its own latest WARNs, naming both versions
 * @covers AC-896-03 a failed registry lookup is reported as unverified, not PASS
 * @covers AC-896-04 no installed plugin -> SKIP (nothing to compare)
 * @covers AC-896-05 version comparison is numeric, not lexicographic (0.41.9 < 0.41.10)
 * @covers AC-896-06 an unreadable manifest is a WARN, not a silent skip
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { diagnoseOpenCodePlugin } = require('../doctor.js');

describe('doctor: OpenCode plugin version (#896)', () => {
  let home;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-oc-plugin-'));
  });

  afterEach(() => {
    if (home && fs.existsSync(home)) fs.rmSync(home, { recursive: true, force: true });
  });

  /** Install a plugin manifest at the path doctor inspects. */
  function installPlugin(version) {
    try {
      const dir = path.join(home, '.config', 'opencode', 'node_modules', '@boyingliu01', 'opencode-plugin');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@boyingliu01/opencode-plugin', version }));
    } catch (err) {
      throw new Error(`cannot install the opencode plugin fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  /** A registry stub that records what it was asked and answers with `latest`. */
  function registry(latest) {
    const calls = [];
    const fetchRemote = vi.fn((pkgName) => {
      calls.push(pkgName);
      return Promise.resolve(latest === Error ? Promise.reject(new Error('ETIMEDOUT')) : { latest, publishedAt: '' });
    });
    return { fetchRemote, calls };
  }

  /** @returns {Promise<{issues:number, checks:Array<{name:string,status:string,detail:string}>}>} */
  async function run(fetchRemote) {
    const checks = [];
    const issues = await diagnoseOpenCodePlugin(checks, { homeDir: home, fetchRemote });
    return { issues, checks };
  }

  test('AC-896-01: a plugin on its own latest is clean even when the CLI version differs', async () => {
    installPlugin('0.41.52');
    const { fetchRemote, calls } = registry('0.41.52');

    const { issues, checks } = await run(fetchRemote);

    expect(issues).toBe(0);
    expect(checks.some((c) => c.status === 'WARN')).toBe(false);
    expect(checks).toContainEqual({ name: 'OpenCode plugin version', status: 'PASS', detail: '0.41.52' });
    // It compared against the PLUGIN's own package, not the CLI's version.
    expect(calls).toEqual(['@boyingliu01/opencode-plugin']);
  });

  test('AC-896-02: a plugin behind its own latest WARNs with both versions and a working command', async () => {
    installPlugin('0.41.40');
    const { fetchRemote } = registry('0.41.52');

    const { issues, checks } = await run(fetchRemote);

    expect(issues).toBe(1);
    const warn = checks.find((c) => c.status === 'WARN');
    expect(warn).toBeDefined();
    expect(warn.detail).toContain('0.41.40');
    expect(warn.detail).toContain('0.41.52');
    expect(warn.detail).toContain('@boyingliu01/opencode-plugin');
  });

  test('AC-896-03: a failed lookup is its own state, never PASS and never a silent warning', async () => {
    installPlugin('0.41.52');
    const checks = [];

    // null = registry unreachable / timed out.
    const issues = await diagnoseOpenCodePlugin(checks, { homeDir: home, fetchRemote: () => Promise.resolve(null) });

    // The version row still reports what is INSTALLED...
    expect(checks.find((c) => c.name === 'OpenCode plugin version')?.detail).toBe('0.41.52');
    // ...and the comparison says it did not happen, in its own row.
    const unverified = checks.find((c) => c.name === 'OpenCode plugin version freshness');
    expect(unverified, 'a lookup that produced no answer must be recorded, not dropped').toBeDefined();
    expect(unverified.status).not.toBe('PASS');
    expect(unverified.status).not.toBe('WARN');
    expect(unverified.detail).toMatch(/not (completed|verified|checked)/i);
    // Not an issue either: nothing is known to be outdated, so it must not demand action.
    expect(issues).toBe(0);
  });

  test('AC-896-03b: a lookup that THROWS is handled like a failed lookup', async () => {
    installPlugin('0.41.52');
    const { fetchRemote } = registry(Error);

    const { issues, checks } = await run(fetchRemote);

    expect(issues).toBe(0);
    expect(checks.some((c) => c.name === 'OpenCode plugin version freshness' && c.status === 'SKIP')).toBe(true);
  });

  test('AC-896-04: no installed plugin is a SKIP, with nothing to compare against', async () => {
    const { fetchRemote, calls } = registry('0.41.52');

    const { issues, checks } = await run(fetchRemote);

    expect(issues).toBe(0);
    expect(checks).toEqual([{ name: 'OpenCode plugin', status: 'SKIP', detail: 'Not installed in OpenCode config' }]);
    // Nothing to compare, so nothing was asked of the registry.
    expect(calls).toEqual([]);
  });

  test('AC-896-05: comparison is numeric field-by-field, not string ordering', async () => {
    // "0.41.9" > "0.41.10" lexicographically, so a naive string compare would
    // call a current install outdated the moment the patch level hits two digits.
    installPlugin('0.41.10');
    const { fetchRemote } = registry('0.41.9');

    const { issues } = await run(fetchRemote);

    expect(issues).toBe(0);
  });

  test('AC-896-06: an unreadable manifest is a WARN, not a silent skip', async () => {
    const dir = path.join(home, '.config', 'opencode', 'node_modules', '@boyingliu01', 'opencode-plugin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{ not json');
    const { fetchRemote } = registry('0.41.52');

    const { issues, checks } = await run(fetchRemote);

    expect(issues).toBe(1);
    expect(checks[0].status).toBe('WARN');
    expect(checks[0].detail).toMatch(/no readable version/);
  });
});
