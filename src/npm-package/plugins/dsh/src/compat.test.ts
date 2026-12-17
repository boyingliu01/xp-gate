import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluatePluginCompatibility } from "@deepseek-ai/dsh-app-boot"

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

// All five dsh* peers the manifest widens — credentials and skill were bumped
// alongside these three but never asserted, so two of five ranges could drift
// without any test going red (walkthrough MC-01/FC-04).
const DSH_PEERS = [
  "@deepseek-ai/dsh-credentials",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-shell",
  "@deepseek-ai/dsh-skill",
  "@deepseek-ai/dsh-tools",
] as const

interface PkgShape {
  peerDependencies?: Record<string, string>
  engines?: { dsh?: string }
}

function readPkg(): PkgShape {
  const path = join(PKG_ROOT, "package.json")
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PkgShape
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Minimal semver comparison for MAJOR.MINOR.PATCH[-PRERELEASE].
 *
 * Deliberately hand-rolled: the plugin ships zero runtime dependencies, and the
 * only thing this test needs is ordinal comparison of a handful of versions.
 * Adding `semver` as a devDependency would let the test pass while telling us
 * nothing about whether DSH's own resolver agrees — the assertion below pins
 * the *contract* (which versions we claim), and the scratch-install check in
 * AC-2 pins the *behaviour* (whether DSH accepts it).
 */
interface Parsed {
  major: number
  minor: number
  patch: number
  pre: string[]
}

function parse(v: string): Parsed {
  const [core, pre = ""] = v.split("-", 2)
  const [major, minor, patch] = core.split(".").map(Number)
  return { major, minor, patch, pre: pre === "" ? [] : pre.split(".") }
}

function cmpPre(a: string[], b: string[]): number {
  // An empty prerelease sorts AFTER any prerelease (1.0.0 > 1.0.0-rc.1).
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = Number(x)
    const ny = Number(y)
    // Number.isNaN on a non-numeric string means "this identifier is alphanumeric".
    const xIsAlpha = Number.isNaN(nx)
    const yIsAlpha = Number.isNaN(ny)
    if (!xIsAlpha && !yIsAlpha) {
      if (nx !== ny) return nx < ny ? -1 : 1
      continue
    }
    // semver: numeric identifiers always sort BELOW alphanumeric ones.
    if (xIsAlpha !== yIsAlpha) return xIsAlpha ? 1 : -1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function compare(a: string, b: string): number {
  const x = parse(a)
  const y = parse(b)
  if (x.major !== y.major) return x.major < y.major ? -1 : 1
  if (x.minor !== y.minor) return x.minor < y.minor ? -1 : 1
  if (x.patch !== y.patch) return x.patch < y.patch ? -1 : 1
  return cmpPre(x.pre, y.pre)
}

/**
 * Evaluate the range shapes this package may declare.
 *
 * `^` matters specifically because it was the original (broken) declaration:
 * under 0.x, `^0.1.1-rc.2` allows patch bumps only, so it silently excludes
 * every 0.2.x runtime. Modelling it here keeps that failure expressible as a
 * red assertion instead of a crash.
 */
function satisfiesRange(version: string, range: string): boolean {
  const trimmed = range.trim()

  const bounded = /^>=(\S+)\s+<(\S+)$/.exec(trimmed)
  if (bounded !== null) {
    return compare(version, bounded[1]) >= 0 && compare(version, bounded[2]) < 0
  }

  const caret = /^\^(\S+)$/.exec(trimmed)
  if (caret !== null) {
    const lower = caret[1]
    const { major, minor } = parse(lower)
    if (compare(version, lower) < 0) return false
    // npm caret semantics for 0.x pins the MINOR. Crucially, npm expands
    //   ^0.1.1-rc.2  =>  >=0.1.1-rc.2 <0.2.0-0
    // i.e. caret ALREADY carries the `-0` sentinel, so it excludes every 0.2.x
    // prerelease as well as 0.2.0 itself. That is precisely why the old
    // declaration broke on a 0.2.0-rc.2 runtime, and why a bounded range must
    // spell its upper bound as `<0.4.0-0` rather than `<0.4.0` — the same
    // sentinel idiom npm uses itself. (Both facts are pinned against the real
    // `semver` package by the oracle test.)
    const upper = `${major}.${minor + 1}.0-0`
    return compare(version, upper) < 0
  }

  throw new Error(`unsupported range shape: ${range}`)
}

describe("DSH peer compatibility (install gate)", () => {
  /**
   * @test REQ-DSH-022
   * @intent 用真实 semver 校准本文件手写的比较器，避免"测试自己的实现"式假绿。
   *         semver 是仓库根的开发依赖，仅在测试期作为 oracle 使用，
   *         不进入插件运行时依赖（插件 ships zero runtime deps）。
   * @covers AC-DSH-022-04
   */
  it("手写比较器与真实 semver 的判定一致（oracle 校准）", async () => {
    // Resolved through createRequire rather than a static import: `semver` is a
    // devDependency of the repo root, not of this plugin package, and this
    // package ships zero runtime deps. Keeping it dynamic means a missing
    // semver breaks only this oracle test, never the plugin's typecheck.
    const require_ = createRequire(import.meta.url)
    const semver = require_("semver") as {
      satisfies: (v: string, r: string, o?: { includePrerelease?: boolean }) => boolean
    }
    const opts = { includePrerelease: true }
    const versions = [
      "0.1.0",
      "0.1.1-rc.2",
      "0.1.2",
      "0.2.0-rc.1",
      "0.2.0-rc.2",
      "0.2.1",
      "0.2.9",
      "0.3.0-rc.1",
      "0.3.0",
      // The sentinel this suite now ships: `<0.4.0-0` must be calibrated
      // against real semver on the line it seals, prereleases included
      // (walkthrough MN-01: without these, only the hand-rolled comparator
      // ever saw 0.4.x).
      "0.4.0-rc.1",
      "0.4.0",
    ]
    const ranges = ["^0.1.1-rc.2", ">=0.2.0-rc.2 <0.3.0-0", ">=0.2.0-rc.2 <0.3.0", ">=0.2.0-rc.2 <0.4.0-0"]
    for (const range of ranges) {
      for (const version of versions) {
        expect(
          satisfiesRange(version, range),
          `oracle mismatch: ${version} vs ${range} (real semver says ${semver.satisfies(version, range, opts) ? "IN" : "out"})`,
        ).toBe(semver.satisfies(version, range, opts))
      }
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent 验证 peerDependencies 覆盖 DSH 实际运行时版本 0.2.0-rc.2：
   *         旧的 ^0.1.1-rc.2 在 0.x 语义下只放行 patch，导致 dsh plugin add
   *         被 evaluatePluginCompatibility 判定不兼容并回滚安装。
   * @covers AC-DSH-022-01
   */
  it("declares peer ranges that admit the DSH 0.2.x runtime", () => {
    const pkg = readPkg()
    const peers = pkg.peerDependencies ?? {}
    for (const name of DSH_PEERS) {
      const range = peers[name]
      expect(range, `${name} must declare a peer range`).toBeTypeOf("string")
      expect(
        satisfiesRange("0.2.0-rc.2", range as string),
        `${name} range ${range} must admit the running DSH 0.2.0-rc.2`,
      ).toBe(true)
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent DSH 0.3.0-rc.3（2026-12-16 发布）下本插件曾被启动兼容性检查禁用，
   *         根因是 peer 上界 `<0.3.0-0` 将整条 0.3 线拒之门外（#983）。
   *         本测试把"必须放行 0.3 线"钉为契约：alpha/rc 预发布与正式版都要过。
   * @covers AC-DSH-022-01
   */
  it("admits the whole 0.3.0 line, prereleases included", () => {
    const pkg = readPkg()
    const peers = pkg.peerDependencies ?? {}
    for (const name of DSH_PEERS) {
      const range = peers[name] as string
      expect(satisfiesRange("0.3.0-alpha.1", range), `${name}: 0.3.0-alpha.1 must be admitted by ${range}`).toBe(true)
      expect(satisfiesRange("0.3.0-rc.1", range), `${name}: 0.3.0-rc.1 must be admitted by ${range}`).toBe(true)
      expect(satisfiesRange("0.3.0-rc.3", range), `${name}: 0.3.0-rc.3 must be admitted by ${range}`).toBe(true)
      expect(satisfiesRange("0.3.0", range), `${name}: 0.3.0 must be admitted by ${range}`).toBe(true)
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent 验证下界保持为 DSH 0.2.x——0.2.1/0.2.9 这类后续 patch 仍可用，
   *         而 0.1.x 被排除（下界必须如实反映实测过的运行时）。
   *         本例是 AC-DSH-022-01 的「patch 放行面」契约本身，不可删；
   *         engines/peer 边界循环证明的是两份声明互不矛盾，与本例互补
   *         而非重复（走查 R3-N-03）。
   * @covers AC-DSH-022-01
   */
  it("admits later 0.2.x patches and rejects 0.1.x", () => {
    const pkg = readPkg()
    const peers = pkg.peerDependencies ?? {}
    for (const name of DSH_PEERS) {
      const range = peers[name] as string
      expect(satisfiesRange("0.2.1", range), `${name}: 0.2.1 must be admitted`).toBe(true)
      expect(satisfiesRange("0.2.9", range), `${name}: 0.2.9 must be admitted`).toBe(true)
      expect(satisfiesRange("0.1.1-rc.2", range), `${name}: 0.1.x must be rejected`).toBe(false)
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent 放宽上界不等于放弃上界：0.4 线仍是未适配的未来版本，必须封死。
   *         DSH 以 includePrerelease 语义比较，裸 `<0.4.0` 会把 0.4.0-rc.1
   *         放行（预发布排在正式版之前），因此必须使用 `<0.4.0-0` 哨兵——
   *         与 npm 自身的 caret 展开同构。这是边界值回归，不是风格偏好。
   * @covers AC-DSH-022-02
   */
  it("still excludes the whole 0.4.0 line, prereleases included", () => {
    const pkg = readPkg()
    const peers = pkg.peerDependencies ?? {}
    for (const name of DSH_PEERS) {
      const range = peers[name] as string
      expect(satisfiesRange("0.4.0-rc.1", range), `${name}: 0.4.0-rc.1 must be rejected by ${range}`).toBe(false)
      expect(satisfiesRange("0.4.0-0", range), `${name}: 0.4.0-0 must be rejected by ${range}`).toBe(false)
      expect(satisfiesRange("0.4.0", range), `${name}: 0.4.0 must be rejected by ${range}`).toBe(false)
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent 声明 engines.dsh（有它时 DSH 只看它、忽略全部 dsh* peer），
   *         把五个可能各自漂移的 peer 上界收敛为单一声明；范围必须与 peer
   *         在每个边界版本上判定一致（0.1.1-rc.2 / 0.2.0-rc.2 /
   *         0.3.0-rc.3 / 0.4.0-0），否则旧 DSH（只读 peer）与新 DSH
   *         （只读 engines）会得到相反判定。
   * @covers AC-DSH-022-03
   */
  it("declares an engines.dsh range that agrees with the peer bounds", () => {
    const pkg = readPkg()
    const range = pkg.engines?.dsh
    expect(range, "engines.dsh must be declared").toBeTypeOf("string")
    const declared = range as string
    expect(satisfiesRange("0.2.0-rc.2", declared), `engines.dsh ${declared} must admit 0.2.0-rc.2`).toBe(true)
    expect(satisfiesRange("0.3.0-rc.3", declared), `engines.dsh ${declared} must admit the running 0.3.0-rc.3`).toBe(true)
    expect(satisfiesRange("0.1.1-rc.2", declared), `engines.dsh ${declared} must reject 0.1.x`).toBe(false)
    expect(satisfiesRange("0.4.0-0", declared), `engines.dsh ${declared} must reject the 0.4.0 line`).toBe(false)
    // 声明之间不能互相矛盾：每个边界版本上 engines 与 peer 必须给出同一
    // 判定。边界集覆盖两侧的拒绝/放行拐点——任一侧单独改动（如只抬 peer
    // 下界或只松 engines 上界）都会在此失配（walkthrough FC-05：单点
    // 0.3.0-rc.3 断言测不出不对称修改）。
    const boundaryVersions = ["0.1.1-rc.2", "0.2.0-rc.2", "0.3.0-rc.3", "0.4.0-0"]
    const peers = pkg.peerDependencies ?? {}
    for (const name of DSH_PEERS) {
      const peerRange = peers[name] as string
      for (const version of boundaryVersions) {
        expect(
          satisfiesRange(version, peerRange),
          `${name} peer ${peerRange} and engines.dsh ${declared} disagree on ${version}`,
        ).toBe(satisfiesRange(version, declared))
      }
    }
  })

  /**
   * @test REQ-DSH-022
   * @intent 把「DSH 0.3 起以 engines.dsh 为准、忽略 dsh* peer」这一第三方
   *         内部行为从会话内的一次性实测升级为可执行契约（走查 R2-C5/M-01）：
   *         调用与启动时拒绝插件同一个实现（devDependency
   *         @deepseek-ai/dsh-app-boot），整清单判定之外再用两个合成清单
   *         分别钉住优先级的两个方向——engines 放行而 peer 收窄时必须放行、
   *         engines 拒绝而 peer 放宽时必须拒绝。任一方向的优先级反转或
   *         被改为 AND 语义都会在此变红。denial 分支同时断言 unmet 的理由
   *         就是 engines.dsh（走查 R4-FC-05），避免「因无关原因被拒」也绿。
   *         本 import 是 devDependency、仅测试期使用：发布的 dependencies
   *         保持为空（由 AC-DSH-018 钉住），与文件头「zero runtime
   *         dependencies」不冲突（R4-FC-03）。该 pin 随依赖升级一起走：
   *         bump @deepseek-ai/dsh-app-boot 会重新对新实现跑本用例，语义
   *         变化在此变红而不是静默迁移（R4-FC-04；语义实测于 0.3.0-rc.3）。
   * @covers AC-DSH-022-03
   */
  it("DSH's own compatibility checker decides with engines.dsh, not the peers", () => {
    const pkg = readPkg()
    expect(
      evaluatePluginCompatibility(pkg, {}, "0.3.0-rc.3"),
      "the real manifest must be accepted on the running 0.3 line",
    ).toBeUndefined()
    expect(
      evaluatePluginCompatibility(pkg, {}, "0.2.0-rc.2"),
      "the real manifest must be accepted on the supported lower bound",
    ).toBeUndefined()
    const deniedOnFour = evaluatePluginCompatibility(pkg, {}, "0.4.0-rc.1")
    expect(deniedOnFour, "the real manifest must be denied on the sealed 0.4 line").toBeDefined()
    expect(
      Object.keys(deniedOnFour?.requirements ?? {}),
      "the denial reason must be the engines.dsh bound, not an unrelated failure",
    ).toContain("engines.dsh")

    // engines admits while a peer is narrowed below the runtime -> allowed.
    const enginesAdmits = {
      ...pkg,
      peerDependencies: { ...pkg.peerDependencies, "@deepseek-ai/dsh-tools": ">=0.2.0-rc.2 <0.3.0-0" },
    }
    expect(
      evaluatePluginCompatibility(enginesAdmits, {}, "0.3.0-rc.3"),
      "a narrower peer must not overrule an engines.dsh that admits the runtime",
    ).toBeUndefined()

    // engines denies while every peer explicitly admits the runtime -> denied.
    // Both sides spelled out (R4-NC-04): a future edit narrowing the inherited
    // peers must not be able to make this assertion pass for the wrong reason.
    const enginesDenies = {
      ...pkg,
      engines: { dsh: ">=0.2.0-rc.2 <0.3.0-0" },
      peerDependencies: { ...pkg.peerDependencies, "@deepseek-ai/dsh-tools": ">=0.2.0-rc.2 <0.4.0-0" },
    }
    const deniedByEngines = evaluatePluginCompatibility(enginesDenies, {}, "0.3.0-rc.3")
    expect(deniedByEngines, "a wider peer set must not overrule an engines.dsh that seals the runtime").toBeDefined()
    expect(
      Object.keys(deniedByEngines?.requirements ?? {}),
      "the synthetic denial must be attributed to engines.dsh",
    ).toContain("engines.dsh")
  })
})
