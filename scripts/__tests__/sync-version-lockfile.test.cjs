/**
 * @test REQ-732
 * @intent package-lock.json must track VERSION like every other manifest, so a
 *   version bump cannot silently leave the lockfile advertising an older version.
 * @covers AC-717-29
 */
'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SYNC = path.join(ROOT, 'scripts', 'sync-version.cjs');

/**
 * Run the sync script inside a throwaway copy of the files it rewrites.
 * The real script writes into ROOT; running it there during tests would
 * mutate the working tree, so the tree is mirrored into a temp home first.
 */
/** npm's current lockfile major; the fixtures are written in this format. */
const LOCKFILE_VERSION = 3;
/** A version that is deliberately NOT a string, to exercise the refuse-to-guess path. */
const NON_STRING_VERSION = 42;
/** Generous ceiling: `npm install --package-lock-only` is slow on a cold cache. */
const NPM_INSTALL_TIMEOUT_MS = 120000;

function runSyncInTempTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-syncver-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });

    const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();

    // A lockfile pinned to a DIFFERENT version than VERSION is the exact drift
    // #741 reported: npm rewrites it on the next install, so it resurfaces as an
    // unexplained diff instead of failing anything.
    const staleLock = {
      name: 'xp-gate',
      version: '0.22.0.0',
      lockfileVersion: LOCKFILE_VERSION,
      requires: true,
      packages: {
        '': { name: 'xp-gate', version: '0.22.0.0', license: 'MIT' },
      },
    };
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify(staleLock, null, 2) + '\n');
    fs.writeFileSync(path.join(tmp, 'VERSION'), version + '\n');
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ name: 'xp-gate', version: '0.22.0.0' }, null, 2) + '\n',
    );

    // The script resolves ROOT_DIR from its own location, so copying it into the
    // temp tree makes it operate there without needing an env override.
    fs.copyFileSync(SYNC, path.join(tmp, 'scripts', 'sync-version.cjs'));

    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, [path.join(tmp, 'scripts', 'sync-version.cjs')], {
      cwd: tmp,
      stdio: 'pipe',
    });

    const written = JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8'));
    return { written, version };
  } finally {
    // `finally` rather than a trailing rmSync: an assertion or a failed spawn
    // above would otherwise leave the directory behind on every CI run.
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('sync-version / package-lock.json', () => {
  it('rewrites the lockfile top-level version', () => {
    const { written, version } = runSyncInTempTree();
    expect(written.version).toBe(version);
  });

  it('rewrites the duplicated packages[""] version in the lockfile', () => {
    // npm stores the root manifest's version twice; updating only one leaves the
    // pair disagreeing and the drift returns on the next `npm install`.
    const { written, version } = runSyncInTempTree();
    expect(written.packages[''].version).toBe(version);
  });

  it('is not left at the pre-bump value', () => {
    const { written } = runSyncInTempTree();
    expect(written.version).not.toBe('0.22.0.0');
    expect(written.packages[''].version).not.toBe('0.22.0.0');
  });

  it('the real repo lockfile agrees with VERSION', () => {
    // The end state this bug produced, asserted against the actual tree rather
    // than a fixture: a lockfile disagreeing with VERSION means the publish is
    // shipping metadata that contradicts itself.
    const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    // Compared as an object so a failure names WHICH copy drifted. Two separate
    // assertions would report "expected 0.36.0.0 to be 0.22.0.0" with no hint
    // that it is the top-level field rather than packages[""] that disagrees.
    const observed = { topLevel: lock.version, 'packages[""]': lock.packages[''].version };
    expect(observed).toStrictEqual({ topLevel: version, 'packages[""]': version });
  });

  /**
   * #742 item 2: a lockfile whose root entry cannot carry a version must not be
   * skipped in silence.
   *
   * `syncLockfileRootVersion` assigns only when `packages[""].version` is a
   * string. For an old-format (`lockfileVersion: 1`) or partially broken lockfile that
   * condition simply fails, the second version位 keeps its stale value, and the run
   * reports success -- which is the same silent-drift family #741 fixed for the normal
   * case.
   */
  it('warns instead of silently skipping a lockfile with no string root version', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-syncver-warn-'));
    try {
      fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
      const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();

      // lockfileVersion present, packages[""] present, but the version is NOT a string:
      // exactly the shape the guard rejects.
      const odd = {
        name: 'xp-gate',
        version: version,
        lockfileVersion: LOCKFILE_VERSION,
        packages: { '': { name: 'xp-gate', version: NON_STRING_VERSION } },
      };
      fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify(odd, null, 2) + '\n');
      fs.writeFileSync(path.join(tmp, 'VERSION'), version + '\n');
      fs.writeFileSync(
        path.join(tmp, 'package.json'),
        JSON.stringify({ name: 'xp-gate', version: '0.22.0.0' }, null, 2) + '\n',
      );
      fs.copyFileSync(SYNC, path.join(tmp, 'scripts', 'sync-version.cjs'));

      const result = spawnSync(process.execPath, [path.join(tmp, 'scripts', 'sync-version.cjs')], {
        cwd: tmp,
        encoding: 'utf8',
      });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(output).toMatch(/packages|root version|lockfile/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /**
   * #742 item 3: a STANDING sentinel for the npm behaviour this whole file relies on.
   *
   * `sync-version` writes a four-segment version such as `0.36.0.0`, which is not semver.
   * That is only safe because `npm install` does not normalise it -- verified once, in a
   * review, and never again since. npm behaviour is not an interface contract, so the
   * assumption is turned into an assertion that runs every time.
   *
   * If npm starts rewriting it, this fails instead of the drift reappearing as an
   * unexplained diff after somebody's next install.
   */
  it('npm --package-lock-only does not normalise a four-segment version', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-syncver-npmnorm-'));
    try {
      const FOUR_SEGMENT = '0.36.0.0';
      fs.writeFileSync(
        path.join(tmp, 'package.json'),
        JSON.stringify({ name: 'xp-gate-norm-probe', version: FOUR_SEGMENT }, null, 2) + '\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'package-lock.json'),
        JSON.stringify(
          {
            name: 'xp-gate-norm-probe',
            version: FOUR_SEGMENT,
            lockfileVersion: LOCKFILE_VERSION,
            requires: true,
            packages: { '': { name: 'xp-gate-norm-probe', version: FOUR_SEGMENT } },
          },
          null,
          2,
        ) + '\n',
      );

      // `--offline` keeps the sentinel hermetic: no fixture in this repository should
      // depend on a registry being reachable.
      const result = spawnSync('npm', ['install', '--package-lock-only', '--offline'], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: NPM_INSTALL_TIMEOUT_MS,
        shell: process.platform === 'win32',
      });
      // A machine without npm cannot answer the question; skipping is honest, failing is
      // not. `ENOENT` is the only case that reaches here.
      if (result.error && result.error.code === 'ENOENT') return;

      const lock = JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8'));
      expect(lock.version, 'npm rewrote the top-level version; sync-version can no longer '
        + 'assume four-segment versions survive an install (#742)').toBe(FOUR_SEGMENT);
      expect(lock.packages[''].version, 'npm rewrote the root package version (#742)')
        .toBe(FOUR_SEGMENT);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
