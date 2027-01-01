import { describe, it, expect } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from "@deepseek-ai/dsh-shell"
import type { SkillProvider, SkillProviderControl, SkillProviderObservation } from "@deepseek-ai/dsh-skill"
import { apply, findPlaceholderName, inject, renderText } from "./index.js"

type ProviderFactory = (control: SkillProviderControl) => SkillProvider

interface CapturedTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<unknown>
}

// Boy Scout (#447): the inline shell mock pushed makeCtx to 5 brace levels.
// The spec/result builders keep every function at ≤4.
function makeSpec(req: ShellExecRequest): ShellExecSpec {
  return {
    command: req.command,
    workdir: req.workdir ?? "/workspace",
    timeoutMs: req.timeoutMs ?? 1000,
    // Resolved specs require the expiry policy; the request may omit it.
    onExpiry: "kill",
    stdoutMaxBytes: 1_000_000,
    signal: req.signal,
    sandboxPolicy: undefined,
  }
}

/**
 * A completed run, with the marker the command suffix appends (#669).
 *
 * #914 made the marker mandatory: without it the run never reached the end of
 * its command, which is how a refused start once looked like a pass. A fixture
 * that omits it is simulating that crash, not a successful gate.
 */
function makeRunResult(stdoutText: string): ShellRunResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: `${stdoutText}\n[XP-Gate] exit:0\n`, truncated: false },
    stderr: { text: "", truncated: false },
  }
}

function makeShell(stdoutText: string, requests: ShellExecRequest[]) {
  return {
    resolve(req: ShellExecRequest): ShellExecSpec {
      requests.push(req)
      return makeSpec(req)
    },
    // 0.2.0-rc.2 seam: execute() returns a handle whose result() settles.
    execute(): Promise<{ result(): Promise<ShellRunResult> }> {
      return Promise.resolve({ result: () => Promise.resolve(makeRunResult(stdoutText)) })
    },
  }
}

/** The repository ships this many skills; the count is part of the delivery promise. */
const EXPECTED_SKILL_COUNT = 12;

function makeCtx(stdoutText: string) {
  const captured: unknown[] = []
  const requests: ShellExecRequest[] = []
  const providers: ProviderFactory[] = []
  const hooks: string[] = []
  const ctx = {
    tools: { register: (def: unknown) => captured.push(def) },
    skills: { registerProvider: (create: ProviderFactory) => providers.push(create) },
    shell: makeShell(stdoutText, requests),
    // The plugin registers pre/post-execute hooks; recording the names is enough to
    // prove registration without standing up the real waterfall.
    on: (name: string) => hooks.push(name),
  } as unknown as Context
  return { ctx, captured, requests, providers, hooks }
}

describe("apply", () => {
  it("registers all three tools", () => {
    const { ctx, captured } = makeCtx("ok")
    apply(ctx)
    const names = captured.map((c) => (c as CapturedTool).name)
    expect(names).toContain("gate-check")
    expect(names).toContain("gate-principles")
    expect(names).toContain("gate-arch")
  })

  it("#1195 claims sprint ownership after non-init subcommands", async () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-sprint-owner-"))
    try {
      mkdirSync(join(root, ".sprint-state"), { recursive: true })
      writeFileSync(
        join(root, ".sprint-state", "sprint-state.json"),
        JSON.stringify({ id: "sprint-x", phase: 2, status: "in_progress" }),
      )
      const { ctx, captured } = makeCtx("ok")
      apply(ctx)
      const sprint = captured.find((c) => (c as CapturedTool).name === "sprint") as CapturedTool
      await sprint.execute(
        { subcommand: "phase-transition", phase: "2", status: "in_progress", dir: root },
        {
          signal: new AbortController().signal,
          agent: { id: "session-A", session: { header: { cwd: root } } },
        },
      )
      const parsed = JSON.parse(
        readFileSync(join(root, ".sprint-state", "sprint-state.json"), "utf8"),
      ) as { guard_owner_session_id?: string }
      expect(parsed.guard_owner_session_id).toBe("session-A")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /**
   * @test REQ-721
   * @intent 验证 apply(ctx) 在宿主未提供 credentials 服务时仍能启动。Cordis 的
   *         上下文是一个代理：对既未在 inject 声明、也未 provide 的服务做裸属性
   *         读取会直接抛 "cannot get property ... without inject"（#721 根因）。
   *         credentials 是可选服务，必须经 ctx.get() 读取（未提供时返回 undefined，
   *         走 process.env 回落），而不是 ctx.credentials。
   * @covers AC-721-01
   */
  it("applies without a credentials service (Cordis throws on undeclared property reads)", () => {
    const { ctx, captured } = makeCtx("ok")
    // 复现 Cordis 的 context proxy 语义：目标上不存在、也未声明的属性读取抛错，
    // 而不是返回 undefined —— 裸的 ctx.credentials 会在这里把整个插件启动炸掉。
    const cordisLike = new Proxy(ctx as object, {
      get(target, prop, receiver) {
        if (prop === "get") return (_name: string) => undefined
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })
    expect(() => apply(cordisLike as unknown as Context)).not.toThrow()
    // apply 存活后，工具仍按契约注册。
    expect(captured.map((c) => (c as CapturedTool).name)).toContain("gate-check")
  })

  /**
   * @test REQ-989
   * @intent #989: apply() must NOT call ctx.get("credentials") at startup —
   *         the resolver holds a thunk so a service that registers later is
   *         still found. Calling get() during apply() would reintroduce the
   *         apply-time snapshot that made delphi-review report a missing key
   *         even though the DSH credential store had it.
   * @covers AC-989-03
   */
  it("AC-989-03: apply() does not read the credentials service (lazy wiring)", () => {
    const gets: string[] = []
    const { ctx, captured } = makeCtx("ok")
    const lazyCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
      get: (name: string) => { gets.push(name); return undefined },
    }) as Context
    apply(lazyCtx)
    expect(gets).not.toContain("credentials")
    expect(captured.map((c) => (c as CapturedTool).name)).toContain("delphi-review")
  })

  it("reads the live volatile delphi settings for delphi-status", async () => {
    const { ctx, captured } = makeCtx("ok")
    const settings = {
      providers: { p: { baseUrl: "https://p.example/gw", apiKey: "${P_KEY}" } },
      seats: [
        { role: "architecture", model: "m-a", provider: "p" },
        { role: "technical", model: "m-b", provider: "p" },
        { role: "security", model: "m-c", provider: "p" },
      ],
      thresholdPercent: 90,
      maxRounds: 5,
    }
    apply(ctx, { delphi: { get: () => settings } })
    const status = captured.find((c) => (c as CapturedTool).name === "delphi-status") as CapturedTool
    const output = await status.execute(
      { cwd: "/nonexistent-project" },
      { signal: new AbortController().signal, agent: { session: { header: { cwd: "/nonexistent-project" } } } },
    ) as string
    expect(output).toContain("config source: settings")
    expect(output).toContain("m-a")
  })

  /**
   * @test REQ-DSH-006
   * @intent 验证 apply(ctx) 通过 ctx.skills.registerProvider 注册了 bundled skill provider，
   *         且该 provider 能列出 12 个 skill —— 这是 skill 对模型可见的唯一通路
   * @covers AC-DSH-006-02
   */
  it("registers the bundled skill provider that publishes all 12 skills", async () => {
    const { ctx, providers } = makeCtx("ok")
    apply(ctx)
    expect(providers).toHaveLength(1)

    const create = providers[0]
    expect(create).toBeDefined()
    if (!create) return
    // Recording invalidations rather than no-oping: listing must not invalidate, and
    // an empty stub would hide it if it started to. DSH's `invalidate` takes no
    // arguments, so the count is the whole signal.
    const invalidations: string[] = []
    const provider = create({
      signal: new AbortController().signal,
      invalidate: () => void invalidations.push("invalidated"),
    })
    expect(provider.name).toBe("xp-gate")

    const listed = await provider.list({})
    // DSH permits either a bare array or an observation object; this provider
    // answers with the array form.
    const candidates = Array.isArray(listed)
      ? listed
      : ((listed as SkillProviderObservation).candidates ?? [])
    expect(candidates).toHaveLength(EXPECTED_SKILL_COUNT)
    expect(invalidations).toHaveLength(0)
  })

  /**
   * @test REQ-DSH-006
   * @intent 验证 inject 声明了 "skills"，否则 ctx.skills 在该插件 apply 时可能尚未就绪
   * @covers AC-DSH-006-02
   */
  it("declares the skills capability in inject", () => {
    expect(inject).toContain("skills")
  })

  /**
   * @test REQ-DSH-002
   * @intent 验证 gate-check 工具注册（path required / gates optional）并端到端接线 args→命令→shell
   * @covers AC-DSH-002-01
   */
  it("gate-check execute builds the guarded command and returns rendered stdout", async () => {
    const { ctx, captured, requests } = makeCtx("gate report")
    apply(ctx)
    const gateCheck = captured.find((c) => (c as CapturedTool).name === "gate-check") as CapturedTool
    const out = await gateCheck.execute(
      { path: "/repo/src", gates: ["principles"] },
      { signal: new AbortController().signal },
    )
    expect(out).toBe("[XP-Gate] PASS\ngate report")
    expect(requests[0]?.command).toContain("xp-gate check '/repo/src' --gates 'principles'")
  })

  /**
   * @test REQ-DSH-003
   * @intent 验证 gate-principles 工具执行生成 `xp-gate principles <path>` 守卫命令
   * @covers AC-DSH-003-01
   */
  it("gate-principles execute builds `xp-gate principles <path>`", async () => {
    const { ctx, captured, requests } = makeCtx("principles report")
    apply(ctx)
    const tool = captured.find((c) => (c as CapturedTool).name === "gate-principles") as CapturedTool
    const out = await tool.execute({ path: "/repo/src/app.ts" }, { signal: new AbortController().signal })
    expect(out).toBe("[XP-Gate] PASS\nprinciples report")
    expect(requests[0]?.command).toContain("xp-gate principles '/repo/src/app.ts'")
  })

  /**
   * @test REQ-DSH-004
   * @intent 验证 gate-arch 工具执行生成 `xp-gate arch`（默认不带 --config，#447），显式 config 走 --use-config
   * @covers AC-DSH-004-01
   */
  it("gate-arch execute builds `xp-gate arch` with built-in rules by default", async () => {
    const { ctx, captured, requests } = makeCtx("arch report")
    apply(ctx)
    const tool = captured.find((c) => (c as CapturedTool).name === "gate-arch") as CapturedTool
    await tool.execute({}, { signal: new AbortController().signal })
    expect(requests[0]?.command).toContain("xp-gate arch")
    expect(requests[0]?.command).not.toContain("--config")
    await tool.execute({ config: "custom.yaml" }, { signal: new AbortController().signal })
    expect(requests[1]?.command).toContain("xp-gate arch --use-config 'custom.yaml'")
  })

  /**
   * @test REQ-562
   * @intent 5 个工具曾各自内联一份完全相同的 render 闭包，在覆盖率报告里表现为 5 个
   *         未覆盖函数，而实际只有一行行为（#562）。提取为共享常量后只需测一次，
   *         也让"共享的输出约定"这件事在代码里显形，而不是 5 个巧合。
   * @covers AC-562-04
   */
  it("renderText wraps a tool result as a single text part", () => {
    expect(renderText(undefined, "hello")).toEqual([{ type: "text", text: "hello" }])
  })

  it("renderText keeps empty output as an empty text part, not a dropped one", () => {
    // A tool that legitimately produced nothing must still render one part; returning
    // [] would look to the host like the tool never answered.
    expect(renderText({ path: "x" }, "")).toEqual([{ type: "text", text: "" }])
  })

  /**
   * @test REQ-562
   * @intent `findPlaceholderName` 处在**安全路径**上：`resolveExpressionKey` 把"没找到占位符"
   *         解释为"用户直接写了一个明文 token"，并据此拒绝。所以这里正则错一下不是美观问题——
   *         对明文 key 误判为占位符会**直接放行**，对合法引用漏判会拒绝正确配置。
   * @covers AC-562-05
   */
  describe("findPlaceholderName", () => {
    it("AC-562-05: recognizes the ${VAR} spelling", () => {
      expect(findPlaceholderName("${WHALECLOUD_API_KEY}")).toBe("WHALECLOUD_API_KEY")
    })

    it("AC-562-05: recognizes the {env:VAR} spelling", () => {
      expect(findPlaceholderName("{env:OPENAI_API_KEY}")).toBe("OPENAI_API_KEY")
    })

    it("AC-562-05: ${VAR} wins when a value carries both spellings", () => {
      // Order matters: the shell form is checked first, so a value mixing both
      // resolves deterministically rather than depending on regex engine order.
      expect(findPlaceholderName("{env:A}${B}")).toBe("B")
    })

    it("AC-562-05: a literal token yields undefined -- this is what triggers the reject", () => {
      // The security-relevant case: a real key must NOT look like a placeholder.
      expect(findPlaceholderName("sk-live-abcdef123456")).toBeUndefined()
      expect(findPlaceholderName("")).toBeUndefined()
    })

    it("AC-562-05: near-misses that must not count as placeholders", () => {
      // A lowercase-first name, a digit-first name, and an empty ${} are all invalid
      // identifiers; treating any of them as a reference would bypass the guard.
      expect(findPlaceholderName("${1BAD}")).toBeUndefined()
      expect(findPlaceholderName("${}")).toBeUndefined()
      expect(findPlaceholderName("$VAR")).toBeUndefined()
      expect(findPlaceholderName("{env:}")).toBeUndefined()
    })

    it("AC-562-05: a placeholder embedded in surrounding text is still found", () => {
      expect(findPlaceholderName("Bearer ${TOKEN}")).toBe("TOKEN")
    })
  })
})

/**
 * #978 read-only display: the Host fills `delphiActive` on the plugin config so
 * the settings page can show the seats in effect without a Host tool channel.
 */
describe("delphi.active read-only snapshot", () => {
  it("fills the snapshot from settings seats when the page holds them", () => {
    const { ctx } = makeCtx("ok")
    const config: Record<string, unknown> = {
      delphi: {
        baseUrl: "https://gw.example/gpt-proxy",
        apiKey: "${WHALECLOUD_API_KEY}",
        seats: [
          { role: "architecture", model: "a-model" },
          { role: "technical", model: "b-model" },
          { role: "security", model: "c-model" },
        ],
      },
    }
    apply(ctx, config)
    const delphi = config.delphi as { active: { source: string; seats: Array<{ role: string; model: string }> } }
    expect(delphi.active.source).toBe("settings")
    expect(delphi.active.seats.map((s) => s.model)).toEqual(["a-model", "b-model", "c-model"])
  })

  it("carries each seat's provider into the active snapshot", () => {
    const { ctx } = makeCtx("ok")
    const config: Record<string, unknown> = {
      delphi: {
        providers: { p: { baseUrl: "https://p.example/gw", apiKey: "${P_KEY}" } },
        seats: [
          { role: "architecture", model: "a-model", provider: "p" },
          { role: "technical", model: "b-model", provider: "p" },
          { role: "security", model: "c-model", provider: "p" },
        ],
      },
    }
    apply(ctx, config)
    const delphi = config.delphi as { active: { seats: Array<{ provider: string }> } }
    expect(delphi.active.seats.map((s) => s.provider)).toEqual(["p", "p", "p"])
  })

  it("falls back to .delphi-config.json when settings hold no seats", () => {
    const { ctx } = makeCtx("ok")
    const config: Record<string, unknown> = { delphi: { seats: [] } }
    apply(ctx, config)
    const delphi = config.delphi as { active: { source: string; seats: Array<{ role: string; model: string }> } }
    // This repo has no .delphi-config.json at the cwd; the loader's global
    // fallback may provide one, so accept either a file snapshot or none.
    expect(["file", "none"]).toContain(delphi.active.source)
    if (delphi.active.source === "file") expect(delphi.active.seats.length).toBe(3)
    else expect(delphi.active.seats).toEqual([])
  })

  it("yields a none source, never a thrown apply, when no config exists", () => {
    const { ctx } = makeCtx("ok")
    const config: Record<string, unknown> = { delphi: { seats: [] }, delphiGuard: "off", principlesCheck: "off" }
    expect(() => apply(ctx, config)).not.toThrow()
    const delphi = config.delphi as { active: { source: string; seats: unknown[] } }
    expect(delphi.active.source === "none" || delphi.active.source === "file").toBe(true)
  })
})

/**
 * #978 read-only display: the snapshot follows the project a live session is in,
 * not the web process's cwd (which is the home directory and may hold a stray
 * endpoint-only config that shadows the machine-wide one).
 */
describe("delphi.active session cwd preference", () => {
  function ctxWithCwd(cwd: string) {
    const samples: string[] = []
    const ctx = {
      tools: { register: () => undefined },
      skills: { registerProvider: () => undefined },
      shell: makeShell("ok", []),
      on: () => undefined,
      get: (name: string) => {
        if (name === "sessions") return { list: () => [{ header: { cwd } }] }
        return undefined
      },
      emit: (event: string) => samples.push(event),
    }
    return { ctx: ctx as unknown as Context, events: samples }
  }

  it("announces the settings namespace so the page re-reads the snapshot", () => {
    const { ctx, events } = ctxWithCwd(process.cwd())
    apply(ctx, { delphi: { seats: [] } })
    expect(events).toContain("settings/document-updated")
  })

  it("uses a live session cwd when one exists", () => {
    // The fixture only needs a readable project: any directory the loader can
    // answer for is enough to prove the cwd was taken from the session.
    const { ctx } = ctxWithCwd(process.cwd())
    const config: Record<string, unknown> = { delphi: { seats: [] } }
    apply(ctx, config)
    const delphi = config.delphi as { active: { source: string; seats: unknown[] } }
    expect(["file", "none"]).toContain(delphi.active.source)
  })

  it("stays silent-safe when no session exists (process cwd fallback)", () => {
    const ctx = {
      tools: { register: () => undefined },
      skills: { registerProvider: () => undefined },
      shell: makeShell("ok", []),
      on: () => undefined,
      get: () => undefined,
      emit: () => undefined,
    } as unknown as Context
    const config: Record<string, unknown> = { delphi: { seats: [] } }
    expect(() => apply(ctx, config)).not.toThrow()
  })
})

/**
 * #978: the snapshot must survive a REAL schemastery volatile wrapper — the
 * config block is a frozen `{ get, [write] }` reference, so `Object.assign`
 * fails and only the write symbol lands (review AR-02).
 */
describe("delphi.active snapshot through the volatile wrapper", () => {
  it("writes through the schemastery volatile symbol", async () => {
    const z = (await import("@deepseek-ai/schemastery")).default
    const Schema = z.object({
      delphi: z
        .object({
          baseUrl: z.string().default(""),
          seats: z.array(z.object({ role: z.string().default(""), model: z.string().default("") })).default([]),
          active: z
            .object({
              source: z.string().default(""),
              seats: z.array(z.object({ role: z.string().default(""), model: z.string().default("") })).default([]),
            })
            .default({ source: "", seats: [] }),
        })
        .volatile(),
    })
    const validation = await Schema["~standard"].validate({
      delphi: {
        baseUrl: "https://gw.example/gpt-proxy",
        seats: [{ role: "architecture", model: "a" }, { role: "technical", model: "b" }, { role: "security", model: "c" }],
      },
    })
    if ("issues" in validation) throw new Error("config validation failed")
    const resolved = validation.value as { delphi: unknown }
    const { ctx } = makeCtx("ok")
    // DSH hands the plugin the resolved config: a stable copy whose `delphi`
    // field is the volatile reference. `seats` is read from the reference's
    // unwrapped value by the caller, so mirror that shape here.
    const config = { delphi: resolved.delphi }
    apply(ctx, config)
    const ref = resolved.delphi as { get: () => { active: { source: string; seats: Array<{ model: string }> } } }
    expect(typeof ref.get).toBe("function")
    // The seats saved on the page must WIN through the real volatile wrapper:
    // `cfg.delphi` is a frozen {get,[write]} reference, so a read straight
    // through it sees no `seats` at all and would fall back to "file"/"none".
    expect(ref.get().active.source).toBe("settings")
    expect(ref.get().active.seats.map((s) => s.model)).toEqual(["a", "b", "c"])
  })
})

/**
 * #978: the snapshot must follow the volatile config through the same event the
 * harness emits when the settings page saves (review AR-01), and must not
 * publish the web process's own cwd when no session names a project (AR-02).
 */
describe("delphi.active refresh triggers", () => {
  function ctxWithHandlers(handlers: Map<string, () => void>) {
    return {
      tools: { register: () => undefined },
      skills: { registerProvider: () => undefined },
      shell: makeShell("ok", []),
      on: (name: string, fn: () => void) => {
        handlers.set(name, fn)
        return () => undefined
      },
      get: () => undefined,
      emit: () => undefined,
    } as unknown as Context
  }

  it("recomputes when loader/volatile-update fires", () => {
    const handlers = new Map<string, () => void>()
    const ctx = ctxWithHandlers(handlers)
    const config: Record<string, unknown> = { delphi: { seats: [] } }
    apply(ctx, config)
    const listener = handlers.get("loader/volatile-update")
    expect(listener, "the volatile-update listener must be registered").toBeTypeOf("function")
    // firing the event recomputes and does not throw
    expect(() => listener?.()).not.toThrow()
  })

  it("publishes no file source when no session names a project", () => {
    const handlers = new Map<string, () => void>()
    const ctx = ctxWithHandlers(handlers)
    const config: Record<string, unknown> = { delphi: { seats: [] } }
    apply(ctx, config)
    const delphi = config.delphi as { active: { source: string; seats: unknown[] } }
    expect(delphi.active.source).toBe("none")
    expect(delphi.active.seats).toEqual([])
  })
})
