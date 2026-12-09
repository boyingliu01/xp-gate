import { describe, it, expect } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

interface PkgShape {
  main?: string
  files?: string[]
  scripts?: { prepack?: string }
  publishConfig?: { access?: string }
  dsh?: { bundle?: { patch?: string } }
}

function readPkg(): PkgShape {
  const path = join(PKG_ROOT, "package.json")
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PkgShape
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

describe("packaging contract", () => {
  /**
   * @test REQ-DSH-001
   * @intent 验证 package.json 声明 dsh.bundle.patch 且 cordis.patch.yml 插入 id=tool-xp-gate + 包名
   * @covers AC-DSH-001-01, AC-DSH-019
   */
  it("declares dsh.bundle.patch and a cordis patch entry", () => {
    expect(readPkg().dsh?.bundle?.patch).toBe("./cordis.patch.yml")
    const patch = readFileSync(join(PKG_ROOT, "cordis.patch.yml"), "utf8")
    expect(patch).toContain("id: tool-xp-gate")
    expect(patch).toContain("@boyingliu01/dsh-plugin-xp-gate")
  })

  /**
   * @test REQ-DSH-010
   * @intent 验证打包契约：main/exports 指向 lib/index.js，files 白名单，prepack 构建，publishConfig.access=public
   * @covers AC-DSH-010-01
   */
  it("satisfies the npm packaging contract", () => {
    const pkg = readPkg()
    expect(pkg.main).toBe("./lib/index.js")
    expect(pkg.files).toContain("lib/")
    expect(pkg.files).toContain("cordis.patch.yml")
    expect(pkg.files).toContain("skills/")
    expect(pkg.scripts?.prepack).toContain("npm run build")
    expect(pkg.publishConfig?.access).toBe("public")
  })

  /**
   * @test REQ-DSH-008
   * @intent 验证 TDD 契约：所有测试文件携带 @test/@intent/@covers 注解，覆盖三工具 + fallback + 取消/超时 + shq 转义
   * @covers AC-DSH-008-01
   */
  it("every test file carries @test/@intent/@covers annotations", () => {
    const files = [
      "command.test.ts",
      "gate-runner.test.ts",
      "index.test.ts",
      "skills.test.ts",
      "dialect.test.ts",
      "delphi.test.ts",
      "delphi-config.test.ts",
      "delphi-run.test.ts",
      "compat.test.ts",
    ]
    for (const f of files) {
      const content = readFileSync(join(PKG_ROOT, "src", f), "utf8")
      expect(content, `${f}: @test`).toMatch(/@test\s+REQ-\S+/)
      expect(content, `${f}: @intent`).toMatch(/@intent\s+/)
      expect(content, `${f}: @covers`).toMatch(/@covers\s+AC-\S+/)
    }
  })

  /**
   * @test REQ-DSH-016
   * @intent 验证多模型交叉评审已在 DSH 中固化：插件注册 delphi-review 工具，
   *         且实现强制三条 Delphi 不变量（3 位专家、模型两两不同、90% 阈值）。
   * @covers AC-DSH-016-01
   */
  it("registers the delphi-review tool and enforces Delphi invariants", () => {
    const entry = readFileSync(join(PKG_ROOT, "src", "index.ts"), "utf8")
    expect(entry).toContain('name: "delphi-review"')
    expect(entry).toContain("loadDelphiConfig")
    expect(entry).toContain("runReview")

    // The invariants must live in code, not only in prose.
    const core = readFileSync(join(PKG_ROOT, "src", "delphi.ts"), "utf8")
    expect(core).toMatch(/REQUIRED_EXPERTS\s*=\s*3/)
    // #927: the 90% bar has ONE definition, in delphi-defaults.ts. It used to be
    // written out in delphi.ts, delphi-run.ts and delphi-settings.ts with three
    // separate comments; changing one left the other two telling the operator a
    // threshold the runner does not use. The invariant is now checked as a
    // SINGLE SOURCE, which is the property that actually protects it -- asserting
    // "the literal 90 appears in delphi.ts" would be satisfied again the moment
    // someone copied it back.
    const defaults = readFileSync(join(PKG_ROOT, "src", "delphi-defaults.ts"), "utf8")
    expect(defaults).toMatch(/DEFAULT_THRESHOLD_PERCENT\s*=\s*90/)
    expect(core).not.toMatch(/DEFAULT_THRESHOLD_PERCENT\s*=\s*90/)
    expect(core).toMatch(/distinct/)
    // A report with no explicit verdict must not be counted toward consensus.
    expect(core).toContain("INVALID_NO_VERDICT")
  })

  /**
   * @test REQ-DSH-019 prepack scripts keep stdout clean for `npm pack --json`
   * @intent 发布流水线用 `npm pack --dry-run --json | jq ...` 量 tarball 大小。
   *         `prepack` 里任何一句 console.log 都会混进那个 JSON 流，jq 报
   *         "Invalid numeric literal" 并以 exit 5 结束——0.32.2 的 dsh 插件正是
   *         因此没发出去，而 create-release 依赖三个 publish job，于是 tag 与
   *         release 一起被跳过。日志一律走 stderr。
   * @covers AC-DSH-019-01
   */
  it("prepack-time scripts log to stderr, never stdout", () => {
    const scriptsDir = join(PKG_ROOT, "scripts")
    const files = readdirSync(scriptsDir).filter((f) => f.endsWith(".cjs"))
    expect(files.length, "no prepack scripts found").toBeGreaterThan(0)

    for (const f of files) {
      const source = readFileSync(join(scriptsDir, f), "utf8")
      // Strip comments so an explanatory "console.log" in prose does not fail it.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
      expect(code, `${f} writes to stdout and would corrupt npm pack --json`).not.toMatch(
        /console\.log\s*\(/,
      )
    }
  })
})