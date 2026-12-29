/**
 * @test REQ-495 xp-gate doctor sees the gate modules that actually execute
 * @intent doctor 对全局目录只做存在性检查（checkAdapters），drift 检查只看
 *         pre-commit/pre-push/post-merge + lib/；而 pre-commit 把 GATE_DIR 解析到
 *         ~/.config/xp-gate/adapters（`if [ -f "$ADAPTER_DIR/gate-12-file-hygiene.sh" ]`），
 *         门禁模块全部在那里执行。于是本仓库里 gate-4/gate-8/typescript.sh 与机器
 *         副本三份互异，doctor 却报全绿，#493 那类仓库侧修复在本地根本不会被执行
 *         （#495）。更糟的是任何单向同步都会销毁另一侧的机器独有加固，所以判定
 *         必须给出"双向发散"这一态并拒绝静默覆盖。
 * @covers AC-495-01, AC-495-02, AC-495-03, AC-495-04, AC-495-05, AC-495-06
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Build a repo + global-install pair. `spec` names each module's repo copy and
 * installed copy; null means "not present on that side".
 */
/** Create the repo/installed directory shell every drift fixture starts from. */
function makeDriftDirs() {
  try {
    const root = mkdtempSync(join(tmpdir(), 'xp-gate-drift-'));
    const repoHooks = join(root, 'githooks');
    const installedHooks = join(root, 'hooks');
    const installedAdapters = join(root, 'adapters');
    mkdirSync(join(repoHooks, 'adapters'), { recursive: true });
    mkdirSync(installedHooks, { recursive: true });
    mkdirSync(installedAdapters, { recursive: true });
    return { root, repoHooks, installedHooks, installedAdapters };
  } catch (err) {
    throw new Error(`cannot build module drift fixture dirs: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function fixture(spec, options = {}) {
  const { root, repoHooks, installedHooks, installedAdapters } = makeDriftDirs();

  const write = (file, text) => {
    try {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, text);
    } catch (err) {
      throw new Error(`cannot write fixture ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  };

  for (const [name, sides] of Object.entries(spec)) {
    if (sides.repo !== null) {
      // gate-*/adapter-common.sh live at the githooks root; language adapters
      // live under githooks/adapters/ -- the same split the installer uses.
      const rootLevel = name.startsWith('gate-') || name === 'adapter-common.sh' || name.startsWith('lib/');
      write(join(repoHooks, rootLevel ? name : join('adapters', name)), sides.repo);
    }
    if (sides.installed !== null) {
      write(join(installedAdapters, sides.nested ? join('adapters', name) : name), sides.installed);
    }
    if (sides.repoMtime) utimesSync(join(repoHooks, name), sides.repoMtime, sides.repoMtime);
  }

  // A canonical hook source is what makes the drift surface apply at all.
  write(join(repoHooks, 'pre-commit'), '#!/bin/bash\necho repo\n');
  write(join(installedHooks, 'pre-commit'), '#!/bin/bash\necho repo\n');

  // Resolution anchors. Which tier OWNS the anchor decides which tier executes:
  // precedence is project-first (AC-495-23), so writing adapter-common.sh into
  // the repo tree would make the repo tier run and these global-vs-repo drift
  // comparisons would have no executed counterpart to describe.
  //
  // The default here is therefore the GLOBAL-anchored world: a repo that carries
  // faithful copies in githooks/ but has not taken the tier over. Consumers that
  // never run `xp-gate init` are in exactly this shape, and it is what the drift
  // surface is for. Tests that want the project tier to win pass
  // { projectTakesOver: true }.
  const ANCHOR = '#!/bin/bash\nanchor\n';
  const projectOwnsAnchor = options.projectTakesOver === true;
  for (const anchor of ['adapter-common.sh', 'gate-12-file-hygiene.sh']) {
    if (spec[anchor]) continue;
    if (projectOwnsAnchor) write(join(repoHooks, anchor), ANCHOR);
    write(join(installedAdapters, anchor), ANCHOR);
  }

  return { repoHooks, installedHooks, installedAdapters, root, write };
}

function drift(ctx) {
  const { diagnoseModuleDrift } = require('../doctor');
  expect(typeof diagnoseModuleDrift).toBe('function');
  return diagnoseModuleDrift(ctx);
}

/**
 * Name every tier the hook can resolve into, so a test can never end up
 * comparing against this machine's real `~/.config/xp-gate` (#495 Round 3).
 */
function ctxFor(f, extra = {}) {
  return {
    repoRoot: f.root,
    repoHooks: f.repoHooks,
    installedAdapters: f.installedAdapters,
    scriptDir: f.installedHooks,
    ...extra,
  };
}

function checkOf(result, needle) {
  const hit = result.checks.find((c) => c.name.includes(needle));
  expect(hit, `no check named like ${needle} in ${JSON.stringify(result.checks)}`).toBeDefined();
  return hit;
}

describe('doctor module drift (#495)', () => {
  it('AC-495-01: a stale executed gate module is reported, not waved through on presence', () => {
    const f = fixture({
      'gate-registry.sh': { repo: '#!/bin/bash\n# repo version\n', installed: '#!/bin/bash\n# installed version\n' },
    });
    const result = drift(ctxFor(f));
    expect(result.issues).toBeGreaterThanOrEqual(1);
    expect(checkOf(result, 'gate-registry.sh').status).toBe('FAIL');
  });

  it('AC-495-02: language adapters are compared through the hook\'s own lookup order', () => {
    // Flat installed copy wins at runtime, so the repo's nested source is the
    // right counterpart for it.
    const flat = fixture({
      'typescript.sh': { repo: 'run_tests() { echo repo; }\n', installed: 'run_tests() { echo stale; }\n' },
    });
    const flatResult = drift(ctxFor(flat));
    expect(checkOf(flatResult, 'typescript.sh').status).toBe('FAIL');

    // When the flat copy is absent the hook falls back to adapters/<name>.sh,
    // and that nested file is the one that executes -- it must be checked too.
    const nested = fixture({
      'python.sh': { repo: 'run_tests() { echo repo; }\n', installed: 'run_tests() { echo stale; }\n', nested: true },
    });
    expect(checkOf(drift(ctxFor(nested)), 'python.sh').status).toBe('FAIL');
  });

  it('AC-495-03: equal content passes and a module missing on either side stays silent', () => {
    const same = 'run_tests() { echo same; }\n';
    const f = fixture({
      'python.sh': { repo: same, installed: same },
      'gate-12-file-hygiene.sh': { repo: '#!/bin/bash\nv1\n', installed: '#!/bin/bash\nv1\n' },
      // Repo-only and install-only modules have no counterpart to compare with.
      'go.sh': { repo: 'echo repo only\n', installed: null },
      'swift.sh': { repo: null, installed: 'echo installed only\n' },
    });
    const result = drift(ctxFor(f));
    expect(result.issues).toBe(0);
    expect(checkOf(result, 'python.sh').status).toBe('PASS');
    expect(result.checks.filter((c) => c.name.includes('go.sh'))).toHaveLength(0);
    expect(result.checks.filter((c) => c.name.includes('swift.sh'))).toHaveLength(0);

    // A consumer project has no githooks/ at all -- the whole surface must stay
    // completely quiet there, exactly like the hook drift check does.
    const absent = drift(ctxFor(f, { repoHooks: join(f.root, 'nope') }));
    expect(absent.checks).toHaveLength(0);
    expect(absent.issues).toBe(0);
  });

  it('AC-495-04: bidirectional divergence is a distinct verdict from one-way staleness', () => {
    // Installed carries lines the repo lacks (the machine-only detect-secrets
    // hardening) AND the repo carries lines the install lacks (#449 verdict).
    const f = fixture({
      'gate-registry.sh': {
        repo: '#!/bin/bash\nrepo_has_report_artifact_verdict\n',
        installed: '#!/bin/bash\ninstalled_has_detect_secrets_fallback\n',
      },
      'gate-13-compiler-strictness.sh': { repo: '#!/bin/bash\nline_a\nline_b\n', installed: '#!/bin/bash\nline_a\n' },
    });
    const result = drift(ctxFor(f));

    const diverged = checkOf(result, 'gate-registry.sh');
    expect(diverged.status).toBe('FAIL');
    expect(diverged.detail).toMatch(/both sides|diverged/i);

    // One-way staleness must NOT be described as divergence, or the guard fires
    // on every routine upgrade and the real case stops standing out.
    const stale = checkOf(result, 'gate-13-compiler-strictness.sh');
    expect(stale.status).toBe('FAIL');
    expect(stale.detail).not.toMatch(/both sides|diverged/i);
  });

  it('AC-495-05: sync copies stale modules and refuses to overwrite diverged ones', () => {
    const { syncModulesFromRepo } = require('../doctor');
    expect(typeof syncModulesFromRepo).toBe('function');

    const f = fixture({
      'gate-registry.sh': {
        repo: '#!/bin/bash\nrepo_has_report_artifact_verdict\n',
        installed: '#!/bin/bash\ninstalled_has_detect_secrets_fallback\n',
      },
      'gate-13-compiler-strictness.sh': { repo: '#!/bin/bash\nline_a\nline_b\n', installed: '#!/bin/bash\nline_a\n' },
    });

    const first = syncModulesFromRepo(ctxFor(f));
    expect(first.synced).toContain('gate-13-compiler-strictness.sh');
    expect(readFileSync(join(f.installedAdapters, 'gate-13-compiler-strictness.sh'), 'utf8')).toContain('line_b');
    // The guard is the point: the machine-only hardening survives untouched.
    expect(first.refused.map((r) => r.name)).toContain('gate-registry.sh');
    expect(readFileSync(join(f.installedAdapters, 'gate-registry.sh'), 'utf8')).toContain('detect_secrets');

    // An explicit decision still wins, because the developer may have judged the
    // repo copy to be the correct one.
    const forced = syncModulesFromRepo(ctxFor(f, { force: true }));
    expect(forced.synced).toContain('gate-registry.sh');
    expect(readFileSync(join(f.installedAdapters, 'gate-registry.sh'), 'utf8')).toContain('report_artifact_verdict');
    expect(existsSync(join(f.installedAdapters, 'gate-registry.sh'))).toBe(true);
  });

  it('AC-495-06: anti-vacuity -- the surface is wired into the report and the repair', () => {
    const source = readFileSync(join(__dirname, '..', 'doctor.js'), 'utf8');

    // Detection must run in the real diagnosis, not only in the exported helper.
    expect(/diagnoseModuleDrift\(/.test(source)).toBe(true);
    expect(/diagnoseModuleDrift\(\)/.test(source)).toBe(true);
    // Repair must be reachable from the doctor command surface.
    expect(/syncModulesFromRepo\(/.test(source)).toBe(true);
    // The developer has to be able to see WHICH directory executes (#495's
    // "print the resolved GATE_DIR/ADAPTER_DIR" requirement).
    expect(source).toMatch(/printEffectiveModules|Effective (hooks|modules)/);
    // The presence-only verdict that hid this is gone for gate scripts.
    expect(source).not.toMatch(/status: 'PASS', detail: `\$\{EXPECTED_GATE_SCRIPTS\.length\} gate script\(s\)`/);
  });
});
