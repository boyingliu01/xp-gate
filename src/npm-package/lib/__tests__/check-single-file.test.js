/**
 * @test REQ-653 `check --gates` 单文件自检必须真的跑起来，且 < 2 秒
 * @intent #653 要求提供一条"提交前自检"的快速路径，目标是让模型在写完代码后立刻
 *         自查，而不是等一轮完整 pre-commit（G-TEST/G-COVERAGE 单项就 32.5s）。
 *
 *         实现过程中挖出两个真 bug，它们都属于同一类：**工具没跑起来，却被报成
 *         "你的代码有问题"**。
 *
 *         1. `xp-gate check <file>` 把文件路径直接当成 spawnSync 的 `cwd`。cwd 必须是
 *            目录，指向文件时 spawnSync 返回裸 ENOENT，上层打印
 *            "G-CCN: failed to run npx tsx" 然后计作 FAIL。
 *         2. Windows 上曾用 `shell: true` 解析 npx.cmd，但 node 把 argv 拼成一整条
 *            未转义的命令行（DEP0190），路径里有反斜杠或空格就会变形；改调 npx.cmd
 *            本身又撞上 CVE-2024-27980 的 EINVAL 加固。
 *
 *         两个修复都要求"文件路径能跑通"，而不是"错误信息更好看"。所以断言打在
 *         真实的 passed 计数与退出码上。
 * @covers AC-653-04, AC-653-05
 *
 * #954: AC-653-05 是全仓库最容易翻红的断言之一——它量时间，而时间会被
 *       三件事污染：机器负载、`Date.now()` 的非单调性、以及失败采样被当成
 *       基线。前两件用比值缓解过（见下文），第三件和负基线没处理，实测在
 *       全量覆盖率运行下 2/2 失败（`2138ms / -868ms = -2.5x`），G-COVERAGE 因此
 *       阻断任何人的 push。现在改用 `performance.now()`、只采信成功样本、
 *       并在比值之前显式要求两个时长为正。
 */
'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const CLI = path.join(__dirname, '..', '..', 'bin', 'xp-gate.js');
const REPO = path.join(__dirname, '..', '..', '..', '..');

/**
 * Monotonic milliseconds, for every duration this file measures.
 *
 * `Date.now()` is NOT monotonic. An NTP step while the full suite runs made a
 * delta here negative (measured: -868ms), and `Math.min` then selected that
 * negative value as the FASTEST baseline, so the ratio went negative and the
 * assertion below -- which only accepts digits -- failed on a machine whose
 * `--version` was never slow. `performance.now()` counts from process start and
 * cannot go backwards, which is the property this measurement actually needs.
 */
function nowMs() {
  return performance.now();
}

function runCheck(relPath) {
  const started = nowMs();
  let stdout = '';
  let status = 0;
  try {
    stdout = execFileSync(process.execPath, [CLI, 'check', relPath, '--gates', 'principles'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 120000,
    });
  } catch (err) {
    stdout = `${err.stdout || ''}${err.stderr || ''}`;
    status = err.status || 1;
  }
  return { stdout, status, elapsed: Math.round(nowMs() - started) };
}

/**
 * 量一次「同一 CLI 做最少的事」要多久——只解析参数并打印版本，不跑任何 gate。
 * 用作 AC-653-05 的相对基线：Node 启动 + bin 模块加载 + 依赖解析的固有成本，
 * 这部分与机器负载同步伸缩，减掉它才能量出 check 自己的开销。
 *
 * 取三次的最小值：最小值受负载尖峰影响最小，比平均值稳定得多。
 */
/** Run the CLI once and discard its output; throws when it fails. */
function defaultRunner(args) {
  execFileSync(process.execPath, [CLI, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120000,
    stdio: 'pipe',
  });
}

/**
 * Fastest of three runs, in whole milliseconds.
 *
 * A sample competes for the minimum only when it COMPLETED and its duration is
 * positive. Both conditions were missing before #954: the `Math.min` sat outside
 * the try/catch, so a crashed run's duration competed anyway, and `Date.now()`
 * could step backwards and hand in a negative one.
 *
 * `runner` and `clock` are injectable so the two discard rules can be tested
 * without crashing a real process or waiting for a clock step (see the #954
 * cases below). Production callers pass neither.
 *
 * @param {string[]} args CLI arguments
 * @param {{runner?: (argv: string[]) => void, clock?: () => number}} [deps]
 * @returns {number} rounded milliseconds
 */
function measure(args, { runner = defaultRunner, clock = nowMs } = {}) {
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const started = clock();
    let ok = false;
    try {
      runner(args);
      ok = true;
    } catch {
      // --version 不该失败；真失败时这一次不计入，别把错误吞成 0ms。
    }
    const duration = clock() - started;
    // `>= 0` rather than `> 0`: a coarse clock may legitimately report a
    // sub-tick run, and discarding that sample would be discarding a real
    // measurement. Negative is still refused -- with a monotonic clock it cannot
    // happen, but the seam accepts any clock and a backwards step measures
    // nothing.
    if (ok && duration >= 0) best = Math.min(best, duration);
  }
  if (!Number.isFinite(best) || best <= 0) {
    // Fail as "could not measure", never as "the feature is slow". A zero
    // baseline is refused here rather than returned, because `elapsed / 0` is
    // Infinity, which would FAIL the `< 12x` assertion with a message that reads
    // like the feature got slow; and returning Infinity from an earlier draft
    // would have PASSED it, which is worse.
    throw new Error(
      `could not measure the CLI baseline for \`${args.join(' ')}\`: no run produced a usable duration`
    );
  }
  // Round once, after the minimum: rounding each sample first would let a true
  // 10.4ms beat a true 10.6ms on the rounding, not on the speed.
  return Math.round(best);
}

describe('check --gates 单文件自检 (#653)', () => {
  it('AC-653-04: 传文件路径时 gate 真的执行，而不是报 spawn 失败', () => {
    const target = 'src/npm-package/lib/doctor-brief.js';
    expect(fs.existsSync(path.join(REPO, target))).toBe(true);
    const { stdout } = runCheck(target);
    // The pre-fix symptom was exactly this string followed by a FAIL verdict.
    expect(stdout).not.toMatch(/failed to run npx tsx/);
    expect(stdout).not.toMatch(/ENOENT|EINVAL/);
    expect(stdout).toMatch(/principles/i);
  });

  it('AC-653-05: 单文件自检的增量开销远小于一次完整 pre-commit', () => {
    // #653 的价值主张：提交前自检要快过等一轮完整 pre-commit（几分钟）。
    // "快路径"如果慢就不叫快路径。
    //
    // 但这里不能用绝对墙钟阈值。原实现写 `elapsed < 2000`，实测同一台机器：
    //   裸跑 `node bin/xp-gate.js check ...` 654–822ms（远快于阈值）
    //   在 vitest 里跑同一命令           2191–2352ms（偶尔超阈值）
    // 它测的是「机器此刻有多空」，不是「这个功能够不够快」——并行跑测试时翻红、
    // 空闲时变绿，红绿与功能无关（#722）。一个随负载漂移的断言，既不能证明快，
    // 也不能证明慢。
    //
    // 改成相对判定：先用 `--version` 量出「同一 CLI、同一 Node 启动、同一份模块
    // 加载」的固有成本，再看 check 是它的几倍。两者对机器快慢同步伸缩，比值因此
    // 稳定。实测：
    //   空闲    check 852ms  / base 172ms = 4.95x
    //   重负载  check 2563ms / base 445ms = 5.76x   （4 个 CPU 密集进程并行）
    // 比值只涨 16%，而绝对时间涨 3 倍——所以比值才是与负载无关的那个量。
    //
    // 门槛取 12x：它意味着 check 花的时间不超过「启动 CLI 本身」的一打倍——
    // 一次完整 pre-commit 是分钟级，12x 启动成本仍是亚秒到一秒级，离「慢」很远；
    // 同时留足余量，不会因为机器一时抖动就翻红。
    const baseline = measure(['--version']);
    const { elapsed } = runCheck('src/npm-package/lib/doctor-brief.js');
    const ratio = elapsed / baseline;

    // Named before the ratio is judged: a non-positive duration is a broken
    // measurement, and reporting it as "the check is slow" sends the reader to
    // the wrong file.
    expect(baseline, 'CLI baseline duration must be positive').toBeGreaterThan(0);
    expect(elapsed, 'check duration must be positive').toBeGreaterThan(0);

    expect(ratio).toBeLessThan(12);
    // 翻红时把三个数字一起打出来，能立刻分辨是「基线被拖慢」还是「check 真变慢」。
    expect(
      `${elapsed}ms / ${baseline}ms = ${ratio.toFixed(1)}x`,
    ).toMatch(/^\d+ms \/ \d+ms = [\d.]+x$/);
  });

  it('#954: a failed sample never becomes the baseline', () => {
    // The pre-fix helper minimised a crashed run's duration, so the fastest
    // failure looked like the cheapest possible Node start.
    let call = 0;
    const clock = () => {
      call += 1;
      // Sample 1 fails after 5ms (the value that used to win, wrongly).
      // Samples 2 and 3 succeed: 40ms then 20ms.
      return [0, 5, 10, 50, 60, 80][call - 1];
    };
    let run = 0;
    const runner = () => {
      run += 1;
      if (run === 1) throw new Error('simulated crash');
    };

    expect(measure(['--version'], { runner, clock })).toBe(20);
  });

  it('#954: a zero baseline is refused instead of divided by', () => {
    // A clock that never advances yields a baseline of 0. `elapsed / 0` is
    // Infinity: loud, but it reads as "the feature is slow" when the truth is
    // "nothing was measured". The pre-fix helper returned Infinity here, which
    // made the ratio 0 and PASSED the `< 12x` assertion outright.
    const clock = () => 0;

    expect(() => measure(['--version'], { runner: () => {}, clock })).toThrow(/could not measure/);
  });

  it('#954: throws rather than reporting an unmeasurable baseline', () => {
    // Returning Infinity here would make the ratio 0 and silently pass the
    // `< 12x` assertion — the false-green this guard exists to prevent.
    const clock = () => 0;
    const runner = () => {
      throw new Error('simulated crash');
    };

    expect(() => measure(['--version'], { runner, clock })).toThrow(/could not measure/);
  });
});
