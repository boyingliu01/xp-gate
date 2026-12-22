/**
 * @test REQ-HOOKS-SCOPE The repository that runs the gates must be checked for
 *       having switched them off.
 * @intent Measured 2026-12-15: `.git/config` in THIS repository carried
 *         `core.hooksPath = /dev/null`. git resolves `.git/config` before
 *         `~/.gitconfig`, so the repository-level line silently beat a perfectly
 *         correct global install. Every gate had been inert since 2026-12-09
 *         14:00 -- six days, 83 commits -- while `xp-gate doctor` reported
 *
 *             ✓ Git core.hooksPath: /home/bull/.config/xp-gate/hooks
 *
 *         because `checkGlobalHooks` asked `git config --global`, and
 *         `printEffectiveHooks` asked the merged `git config --get`, whose answer
 *         it then mislabelled as coming from the global install. Three readers,
 *         two views of one setting, and no single place where they met.
 *
 *         These cases pin the third view: the repository-level entry, asked for
 *         with an explicit `--local` scope, reported on its own and scored.
 * @covers AC-HOOKS-SCOPE-10, AC-HOOKS-SCOPE-11, AC-HOOKS-SCOPE-12, AC-HOOKS-SCOPE-13
 */
const cp = require('child_process');
const sharedPaths = require('../shared-paths');

/**
 * The install directory doctor itself compares against. Derived, not hardcoded:
 * the constants module resolves it from the environment, so a literal here would
 * pass on this machine and fail on a machine with a different config dir.
 */
const GLOBAL_DIR = sharedPaths.GLOBAL_HOOKS_DIR;

/** Serve `value` to the --local query; null means "no local entry" (exit 1). */
function mockLocalHooksPath(value) {
  return vi.spyOn(cp, 'execSync').mockImplementation((cmd) => {
    const c = typeof cmd === 'string' ? cmd : '';
    if (/git config --local --get core\.hooksPath/.test(c)) {
      if (value === null) {
        const err = new Error('Command failed: exit 1');
        err.status = 1;
        throw err;
      }
      return `${value}\n`;
    }
    if (/git config --global core\.hooksPath/.test(c)) return `${GLOBAL_DIR}\n`;
    return '';
  });
}

function run() {
  const doctor = require('../doctor');
  const checks = [];
  const issues = doctor.checkRepoLevelHooksOverride(checks);
  return {
    issues,
    row: checks.find((c) => c.name === 'Repo-level core.hooksPath override'),
  };
}

/** Mock the local hooksPath to `value` and run the check. */
function runWithLocal(value) {
  mockLocalHooksPath(value);
  return run();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AC-HOOKS-SCOPE-10: a repository-level disable is a FAIL, not a silent PASS', () => {
  it('reports /dev/null as FAIL and counts it as an issue', () => {
    const { row, issues } = runWithLocal('/dev/null');
    expect(row.status).toBe('FAIL');
    expect(issues).toBe(1);
    // The message has to name the consequence and the repair, because the
    // operator's next move is to unset it and re-run the chain.
    expect(row.detail).toContain('INERT');
    expect(row.detail).toContain('git config --local --unset core.hooksPath');
  });

  it('the merged query returns the local value, which is why --local is load-bearing', () => {
    // Documents the trap this check replaces: `git config --get` cannot tell a
    // repository override from the global setting, so a check built on it can
    // only ever see the global answer.
    mockLocalHooksPath('/dev/null');
    const merged = cp.execSync('git config --local --get core.hooksPath', { encoding: 'utf8' });
    expect(String(merged).trim()).toBe('/dev/null');
    const globalAnswer = cp.execSync('git config --global core.hooksPath', { encoding: 'utf8' });
    expect(String(globalAnswer).trim()).toBe(GLOBAL_DIR);
  });
});

describe('AC-HOOKS-SCOPE-11: an override that diverges from the install is a FAIL', () => {
  it('reports a local path that is neither the install nor a disable token', () => {
    const { row, issues } = runWithLocal('/home/dev/some-other-hooks');
    expect(row.status).toBe('FAIL');
    expect(issues).toBe(1);
    expect(row.detail).toContain('overrides the global install');
  });
});

describe('AC-HOOKS-SCOPE-12: the healthy states stay green', () => {
  it('no local entry at all passes and explains that the global install governs', () => {
    const { row, issues } = runWithLocal(null);
    expect(row.status).toBe('PASS');
    expect(issues).toBe(0);
    expect(row.detail).toContain('none');
  });

  it('a redundant local entry pointing at the install passes', () => {
    const { row, issues } = runWithLocal(GLOBAL_DIR);
    expect(row.status).toBe('PASS');
    expect(issues).toBe(0);
    expect(row.detail).toContain('redundant but correct');
  });
});

describe('AC-HOOKS-SCOPE-13: the disable token is platform-aware', () => {
  it('treats Windows NUL as a disable', () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const { row, issues } = runWithLocal('NUL');
      expect(row.status).toBe('FAIL');
      expect(issues).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('an empty value is a disable, never "unset"', () => {
    // `core.hooksPath = ` with an empty value means "no hooks"; reading it as
    // "not configured" would let it inherit the global install and pass while
    // nothing runs.
    const { row, issues } = runWithLocal('');
    expect(row.status).toBe('FAIL');
    expect(issues).toBe(1);
  });
});
