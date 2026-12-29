/**
 * @test REQ-GATE-RUNNER-JSCPD-RUN
 * @intent `runJscpd`（gate-runner.js 未覆盖的 75 条连续语句，全仓库最大单块）负责
 *         真正把 jscpd 跑起来。它的价值不在"调用工具"，而在**三层回退链**：
 *
 *           1. 找到 jscpd 的真实入口   -> node <entry>
 *           2. PATH 上直接有 jscpd     -> jscpd.cmd / jscpd
 *           3. 全局安装但不在 PATH     -> npx --no-install
 *
 *         每一层都是为一个实测过的失败形态存在（详见函数内注释：Windows 上
 *         `npx` ENOENT 却把装好的工具报成缺失）。
 *
 *         更关键的是它把输出 CAPTURE 下来再回放，而不是 `stdio: 'inherit'`：
 *         门禁要读 jscpd 说了什么才能区分"扫干净了"和"什么也没扫"（#855）。
 *
 * @covers AC-GATE-RUNNER-JSCPD-RUN-01
 * @covers AC-GATE-RUNNER-JSCPD-RUN-02
 */

'use strict';

const { runJscpd, runGate, buildJscpdArgs, GATE_NOT_RUN } = require('../gate-runner.js');

function captureWrites(run) {
  const out = [];
  const ow = process.stdout.write;
  const ew = process.stderr.write;
  process.stdout.write = (s) => { out.push(s); return true; };
  process.stderr.write = (s) => { out.push(s); return true; };
  try { return { result: run(), out }; } finally {
    process.stdout.write = ow;
    process.stderr.write = ew;
  }
}

describe('runJscpd', () => {
  it('replays jscpd output to stderr in check --all --json mode (pure JSON stdout)', () => {
    const out = [];
    const err = [];
    const ow = process.stdout.write;
    const ew = process.stderr.write;
    const prev = process.env.XP_GATE_JSON_OUT;
    process.stdout.write = (s) => { out.push(String(s)); return true; };
    process.stderr.write = (s) => { err.push(String(s)); return true; };
    process.env.XP_GATE_JSON_OUT = '1';
    try {
      const result = runJscpd(['.run'], undefined, {
        findEntry: () => '/pkg/jscpd/bin/jscpd',
        spawn: () => ({ status: 0, stdout: 'No duplicates found.\n', stderr: '' }),
      });
      expect(result).toBe('clean');
    } finally {
      process.stdout.write = ow;
      process.stderr.write = ew;
      if (prev === undefined) delete process.env.XP_GATE_JSON_OUT;
      else process.env.XP_GATE_JSON_OUT = prev;
    }
    expect(out.join('')).toBe('');
    expect(err.join('')).toContain('No duplicates found.');
  });


  it('uses the resolved entry through node when one is found', () => {
    const calls = [];
    const { result } = captureWrites(() => runJscpd(['.run'], undefined, {
      findEntry: () => '/pkg/jscpd/bin/jscpd',
      spawn: (cmd, args) => {
        calls.push([cmd, args]);
        return { status: 0, stdout: 'Found 0 clones\n| Total: | 5 |', stderr: '' };
      },
    }));
    expect(result).toBe('clean');
    // argv goes to node untouched: no shell parses the ignore pattern's `|`.
    expect(calls[0][0]).toBe(process.execPath);
    expect(calls[0][1][0]).toBe('/pkg/jscpd/bin/jscpd');
  });

  it('falls back to a PATH lookup when no entry is found', () => {
    const calls = [];
    const { result } = captureWrites(() => runJscpd([], undefined, {
      findEntry: () => undefined,
      spawn: (cmd) => {
        calls.push(cmd);
        return { status: 0, stdout: 'Found 1 clone', stderr: '' };
      },
    }));
    expect(result).toBe('duplicates');
    expect(calls[0]).toMatch(/jscpd/);
  });

  it('tries the next attempt when one fails', () => {
    const tried = [];
    const { result } = captureWrites(() => runJscpd([], undefined, {
      findEntry: () => undefined,
      spawn: (cmd) => {
        tried.push(cmd);
        if (tried.length === 1) return { status: 1, stdout: '', stderr: 'boom' };
        return { status: 0, stdout: 'Found 0 clones\n| Total: | 3 |', stderr: '' };
      },
    }));
    // A first attempt failing is the normal case for the npx fallback.
    expect(tried.length).toBeGreaterThan(1);
    expect(result).toBe('clean');
  });

  it('replays captured output so the operator still sees it', () => {
    const { out } = captureWrites(() => runJscpd([], undefined, {
      findEntry: () => '/e',
      spawn: () => ({ status: 0, stdout: 'the jscpd report', stderr: '' }),
    }));
    // Capture-then-replay: the verdict needs the text, the operator needs it too.
    expect(out.join('')).toContain('the jscpd report');
  });

  it('throws when every attempt fails', () => {
    expect(() => captureWrites(() => runJscpd([], undefined, {
      findEntry: () => undefined,
      spawn: () => ({ status: 1, stdout: '', stderr: 'always fails' }),
    }))).toThrow(/jscpd/);
  });

  it('treats a spawn error as a failed attempt rather than a verdict', () => {
    let n = 0;
    const { result } = captureWrites(() => runJscpd([], undefined, {
      findEntry: () => undefined,
      spawn: () => {
        n += 1;
        if (n === 1) return { status: null, error: new Error('ENOENT') };
        return { status: 0, stdout: 'Found 2 clones', stderr: '' };
      },
    }));
    // "Could not launch" is not "found nothing" -- otherwise a missing binary
    // reads as a clean scan.
    expect(result).toBe('duplicates');
  });
});

describe('resolveGateImplementation', () => {
  const { resolveGateImplementation } = require('../gate-runner.js');

  const none = { findVariant: () => null, findEntry: () => null, findScript: () => null };

  it('prefers a project-declared variant over everything else', () => {
    // githooks/gates/ is the project's opt-in; the built-in must yield to it.
    const impl = resolveGateImplementation('gate-3', '/proj', {
      findVariant: () => '/proj/githooks/gates/gate-3.sh',
      findEntry: () => '/pkg/gate-3.ts',
      findScript: () => '/fallback/gate-3.sh',
    });
    expect(impl).toEqual({ kind: 'variant', script: '/proj/githooks/gates/gate-3.sh' });
  });

  it('falls back to the built-in module when no variant is declared', () => {
    const impl = resolveGateImplementation('gate-3', '/proj', {
      ...none,
      findEntry: () => '/pkg/gate-3.ts',
      findScript: () => '/fallback/gate-3.sh',
    });
    expect(impl).toEqual({ kind: 'module', entry: '/pkg/gate-3.ts' });
  });

  it('falls back to the bash script when no module entry exists', () => {
    const impl = resolveGateImplementation('gate-3', '/proj', {
      ...none,
      findScript: () => '/fallback/gate-3.sh',
    });
    expect(impl).toEqual({ kind: 'fallback', script: '/fallback/gate-3.sh' });
  });

  it('reports "none" when nothing resolves', () => {
    // #618: this used to fall through to `return 0`, so the --all summary counted
    // a gate that ran nothing as passed.
    expect(resolveGateImplementation('gate-3', '/proj', none)).toEqual({ kind: 'none' });
  });

  it('strips the gate- prefix before looking for a script', () => {
    let asked = null;
    resolveGateImplementation('gate-13', '/proj', {
      ...none,
      findScript: (name) => { asked = name; return null; },
    });
    // The script is named `13-compiler-strictness.sh`, not `gate-13-...`.
    expect(asked).toBe('13');
  });
});

describe('gate-2 incremental scope', () => {
  it('passes the change-set files to jscpd instead of scanning the whole tree', () => {
    const args = buildJscpdArgs({ targetPath: undefined, files: ['src/a.ts', 'src/b.ts'] });
    expect(args[0]).toBe('src/a.ts');
    expect(args[1]).toBe('src/b.ts');
    expect(args).not.toContain('.');
  });

  it('returns GATE_NOT_RUN when there are no changed files in diff scope', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate2-diff-empty-'));
    try {
      const code = await runGate('2', dir, {});
      expect(code).toBe(GATE_NOT_RUN);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips a docs-only diff with reason docs_only_change', async () => {
    const { execFileSync } = require('node:child_process');
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const { runGate, getGateSkipDetail, GATE_NOT_RUN } = require('../gate-runner.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate2-docs-only-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'README.md'), '# docs\n');
      execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
      const code = await runGate('2', dir, { scope: 'diff' });
      expect(code).toBe(GATE_NOT_RUN);
      expect(getGateSkipDetail('2')).toBe('docs_only_change');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
