/**
 * @test REQ-DSH-018 The Delphi model configuration page registers and saves correctly
 * @intent Verify the browser half of the plugin against the contracts DSH actually
 *         enforces: the `window.__ModuleLoader__` bundle shape, the `plugins.row.config`
 *         key, and — most importantly — the settings write op format
 *         `{ op: 'set', path: [...], value }`, which a shipped third-party plugin got
 *         wrong (it sent `{ type, key, value }`, so every save failed silently).
 * @covers AC-DSH-018
 *
 * The bundle is plain CommonJS executed by DSH's own module loader, not by Node, so
 * these tests evaluate it with a minimal `window.__ModuleLoader__` and a stub
 * `require` that stands in for the shared platform modules.
 */

import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { DEFAULT_THRESHOLD_PERCENT, DEFAULT_MAX_ROUNDS } from "./delphi-defaults.js"

const PKG_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

/** The package name and loader row id the page must key itself by. */
const PKG = "@boyingliu01/dsh-plugin-xp-gate"
const ROW_ID = "tool-xp-gate"

/** What a module loader hands the bundle: the React surface it may rely on. */
function stubRequire(id: string): unknown {
  if (id === "react") {
    return {
      createElement: (type: unknown, props: unknown) => ({ type, props }),
      useState: () => [undefined, () => undefined],
      useEffect: () => undefined,
      useMemo: (fn: () => unknown) => fn(),
      useId: () => "id",
      useRef: (v: unknown) => ({ current: v }),
    }
  }
  if (id === "react/jsx-runtime") return {}
  // Any primitives the page imports must degrade rather than throw.
  return new Proxy({}, { get: () => undefined })
}

/** Evaluate the client bundle and return its exports plus what it registered. */
function loadClient(): {
  exports: Record<string, unknown>
  registrations: Array<{ name: string; options: Record<string, unknown>; component?: unknown }>
} {
  let source: string
  try {
    source = readFileSync(join(PKG_ROOT, "lib", "client.js"), "utf8")
  } catch (err) {
    throw new Error(`cannot read the client bundle: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
  const registrations: Array<{ name: string; options: Record<string, unknown>; component?: unknown }> = []
  let loaded: Record<string, unknown> | undefined

  const window = {
    __ModuleLoader__: {
      load: (def: { id: string; factory: (require: typeof stubRequire) => Record<string, unknown> }) => {
        expect(def.id).toBe(PKG)
        loaded = def.factory(stubRequire)
      },
    },
  }

  // The bundle is CommonJS for DSH's own loader, so it cannot be imported; it has
  // to be evaluated. `new Function` is the sandbox here, not a hazard.
  const run = new Function("window", "document", "console", source)
  run(window, { querySelector: () => null, head: { appendChild: () => undefined }, createElement: () => ({ dataset: {}, style: {} }) }, console)

  expect(loaded, "bundle must register through window.__ModuleLoader__.load").toBeDefined()
  return { exports: loaded as Record<string, unknown>, registrations }
}

/** The slot service: records each registration and runs each injected body once. */
function recordingSlots(registrations: Array<{ name: string; options: Record<string, unknown>; component?: unknown }>) {
  return {
    register: (options: Record<string, unknown>, component: unknown) => {
      registrations.push({ name: String(options.name), options, component })
      return () => undefined
    },
    inject: (_name: string, register: () => unknown) => {
      register()
      return () => undefined
    },
    entries: () => [],
    getVersion: () => 0,
    subscribe: () => () => undefined,
  }
}

/** The locale service, answering in English so the assertions can read the text. */
function stubLocale() {
  return {
    register: () => () => undefined,
    bind: () => (key: string) => key,
    getSnapshot: () => ({ active: "en", revision: 0 }),
    subscribe: () => () => undefined,
  }
}

/** The config-forms service: a writable scope that accepts every mutation. */
function stubConfigForms() {
  return {
    get: () => ({ getSnapshot: () => ({}), subscribe: () => () => undefined, mutate: async () => true }),
  }
}

/** A client context recording every slot registration the page makes. */
function makeCtx(registrations: Array<{ name: string; options: Record<string, unknown>; component?: unknown }>) {
  return {
    slots: recordingSlots(registrations),
    locale: stubLocale(),
    configForms: stubConfigForms(),
    effect: (fn: () => unknown) => {
      const result = fn()
      if (typeof result === "function") (result as () => void)()
    },
    inject: [] as string[],
  }
}

describe("delphi config client bundle", () => {
  it("declares the services the page needs", () => {
    const { exports } = loadClient()
    expect(exports.apply).toBeTypeOf("function")
    const inject = exports.inject
    expect(Array.isArray(inject), "inject must be an array of service names").toBe(true)
    expect(inject).toContain("slots")
    expect(inject).toContain("configForms")
    expect(inject).toContain("remote")
    expect(inject).toContain("remote.models")
    expect(inject).toContain("remote.llm")
  })

  it("registers a configuration page under the row the bundle patch declares", () => {
    const { exports, registrations } = loadClient()
    const ctx = makeCtx(registrations)
    ;(exports.apply as (ctx: unknown) => void)(ctx)

    const page = registrations.find((r) => r.name === "plugins.row.config")
    expect(page, "the page must land on plugins.row.config so the row shows Configure").toBeDefined()
    // DSH's config ledger keys a row page by `<package name>#<row id>`.
    expect(page?.options.key).toBe(`${PKG}#${ROW_ID}`)
  })

  it("gives the row page the plugin context that DSH slots do not pass", () => {
    const { exports, registrations } = loadClient()
    const ctx = makeCtx(registrations)
    ;(exports.apply as (ctx: unknown) => void)(ctx)

    const page = registrations.find((r) => r.name === "plugins.row.config")
    expect(page?.options.inject).toBeTypeOf("function")
    const face = (page?.options.inject as () => Record<string, unknown>)()
    expect(face.ctx).toBe(ctx)

    // DSH delivers the inject face as props and never adds a ctx prop.
    const component = page?.component as (props: unknown) => { props?: Record<string, unknown> } | null
    const element = component({ view: "page", t: (key: string) => key, ...face })
    expect(element?.props?.scope).toBeDefined()
    expect(element?.props?.scope).not.toBeNull()
  })

  it("does not claim plugins.item, which the official settings pages own", () => {
    // A third-party plugin that registered plugins.item displaced nothing but could
    // collide with an official page id; row.config is the supported seat.
    const { exports, registrations } = loadClient()
    ;(exports.apply as (ctx: unknown) => void)(makeCtx(registrations))
    expect(registrations.some((r) => r.name === "plugins.item")).toBe(false)
  })

  it("adds a read-only Delphi review section to the Chat session panel", () => {
    const { exports, registrations } = loadClient()
    ;(exports.apply as (ctx: unknown) => void)(makeCtx(registrations))
    const section = registrations.find((r) => r.name === "conversation.session.panel.section")
    expect(section, "the session panel section must be registered").toBeDefined()
    expect(section?.options).toMatchObject({ id: "xp-gate-delphi", order: 50, label: "Delphi review" })
    expect(typeof section?.component).toBe("function")
    expect(section?.options.inject).toBeTypeOf("function")
  })
})

/**
 * The operation shape is the one contract a settings page cannot get wrong
 * silently: DSH's `SettingsPathOpView` is `{ op, path, value }`. The shipped
 * third-party plugin in this very profile sends `{ type, key, value }`, which the
 * Host rejects, so its Save button does nothing. Pin ours.
 */
describe("delphi config save operations", () => {
  /** A filled draft, shaped like the page's internal state. */
  function draft() {
    return {
      seats: [
        { role: "architecture", model: " g-glm-5.3-flash ", provider: "a" },
        { role: "technical", model: "g-qwen3.8-flash", provider: "b" },
        { role: "security", model: "g-deepseek-flash", provider: "a" },
      ],
      providers: {
        a: { baseUrl: " https://a.example/gpt-proxy ", apiKey: " ${A_KEY} " },
        b: { baseUrl: " https://b.example/v1 ", apiKey: "${B_KEY}" },
      },
      thresholdPercent: "90",
      maxRounds: "5",
    }
  }

  it("emits path-addressed ops, not the {type,key} shape", () => {
    const { exports } = loadClient()
    const ops = (exports.saveOperations as (d: unknown) => Array<Record<string, unknown>>)(draft())
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe("set")
    expect(Array.isArray(ops[0].path)).toBe(true)
    expect(ops[0].path).toEqual(["delphi"])
    // Guards against a regression to the broken third-party shape.
    expect(ops[0]).not.toHaveProperty("type")
    expect(ops[0]).not.toHaveProperty("key")
  })

  it("trims seats and writes one provider block per used provider", () => {
    const { exports } = loadClient()
    const d = draft() as ReturnType<typeof draft> & { providers: Record<string, { baseUrl: string; apiKey: string }> }
    d.providers.unused = { baseUrl: "https://unused.example/gw", apiKey: "${UNUSED}" }
    const ops = (exports.saveOperations as (d: unknown) => Array<Record<string, unknown>>)(d)
    const delphi = ops[0].value as {
      providers: Record<string, { baseUrl: string; apiKey: string }>
      seats: Array<{ model: string; provider: string }>
    }
    expect(delphi.providers.a).toEqual({ baseUrl: "https://a.example/gpt-proxy", apiKey: "${A_KEY}" })
    expect(delphi.providers.b).toEqual({ baseUrl: "https://b.example/v1", apiKey: "${B_KEY}" })
    expect(delphi.providers).not.toHaveProperty("unused")
    expect(delphi.seats.map((s) => s.provider)).toEqual(["a", "b", "a"])
    expect(delphi.seats.map((s) => s.model)).toEqual([
      "g-glm-5.3-flash",
      "g-qwen3.8-flash",
      "g-deepseek-flash",
    ])
  })

  it("rejects a draft whose seats share a model, matching the host rule", () => {
    const { exports } = loadClient()
    const validate = exports.validationError as (s: unknown, p: unknown) => string
    const d = draft()
    d.seats[2].model = d.seats[0].model
    expect(validate(d.seats, d.providers)).toBe("duplicate")
  })

  it("rejects a blank seat, a missing provider, or a provider without a gateway", () => {
    const { exports } = loadClient()
    const validate = exports.validationError as (s: unknown, p: unknown) => string
    const blank = draft()
    blank.seats[1].model = "   "
    expect(validate(blank.seats, blank.providers)).toBe("empty")
    const noProvider = draft()
    noProvider.seats[0].provider = ""
    expect(validate(noProvider.seats, noProvider.providers)).toBe("provider")
    const noGateway = draft()
    noGateway.providers.b.baseUrl = "  "
    expect(validate(noGateway.seats, noGateway.providers)).toBe("gateway")
  })

  it("accepts a fully specified draft", () => {
    const { exports } = loadClient()
    const validate = exports.validationError as (s: unknown, p: unknown) => string
    const d = draft()
    expect(validate(d.seats, d.providers)).toBe("")
  })

  it("styles Save with the theme's primary-button pair so its label stays visible", () => {
    const { exports } = loadClient()
    const style = (exports.saveButtonStyle as (writing: boolean) => Record<string, string>)(false)
    expect(style.background).toBe("var(--dsw-alias-button-primary-fill)")
    expect(style.color).toBe("var(--dsw-alias-label-primary-foreground)")
  })

  it("pads a short stored seat list to the three seats the page edits", () => {
    // A profile that stored one seat must still render three editors, or the user
    // can never reach a valid panel from the page.
    const { exports } = loadClient()
    const seats = (exports.seatsOf as (v: unknown) => Array<{ role: string; model: string }>)({
      seats: [{ role: "architecture", model: "only-one" }],
    })
    expect(seats).toHaveLength(3)
    expect(seats[1].role).toBe("technical")
    expect(seats[2].role).toBe("security")
    expect(seats[1].model).toBe("")
  })

  it("uses the same Delphi fallback defaults as the Host", () => {
    const { exports } = loadClient()
    expect(exports.DEFAULTS).toEqual({
      thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
      maxRounds: DEFAULT_MAX_ROUNDS,
    })
  })
})

/**
 * #978 read-only active-model display: the page must show the three models a
 * review will actually use, without becoming an editor for them.
 */
describe("delphi active models display", () => {
  interface ActiveSeats {
    source: string
    seats: Array<{ role: string; model: string; provider?: string }>
  }

  function activeOf(value: unknown): ActiveSeats | null {
    const { exports } = loadClient()
    return (exports.activeModelsOf as (v: unknown) => ActiveSeats | null)(value)
  }

  it("reads the Host snapshot so .delphi-config.json seats are visible", () => {
    const active = activeOf({
      delphi: {
        active: {
          source: "file",
          seats: [
            { role: "architecture", model: "deepseek-v4.1-flash" },
            { role: "technical", model: "hy4-flash" },
            { role: "security", model: "qwen3.8-flash" },
          ],
        },
      },
    })
    expect(active?.source).toBe("file")
    expect(active?.seats.map((s) => s.model)).toEqual([
      "deepseek-v4.1-flash",
      "hy4-flash",
      "qwen3.8-flash",
    ])
  })

  it("carries each seat's provider into the active display", () => {
    const active = activeOf({
      delphi: {
        active: {
          source: "file",
          seats: [
            { role: "architecture", model: "m-a", provider: "whalecloud" },
            { role: "technical", model: "m-b", provider: "ailb" },
            { role: "security", model: "m-c", provider: "whalecloud" },
          ],
        },
      },
    })
    expect(active?.seats.map((s) => s.provider)).toEqual(["whalecloud", "ailb", "whalecloud"])
  })

  it("prefers the settings seats the operator typed over the Host snapshot", () => {
    // The seats beside it are what the review actually reads; a snapshot that
    // disagreed would be reporting a different panel than the one labelled
    // "settings" on the same page (review SEC-01).
    const active = activeOf({
      delphi: {
        seats: [{ role: "architecture", model: "typed-a" }],
        active: {
          source: "settings",
          seats: [{ role: "architecture", model: "stale-a" }],
        },
      },
    })
    expect(active?.source).toBe("settings")
    expect(active?.seats[0].model).toBe("typed-a")
  })

  it("falls back to settings seats when the Host has not filled the snapshot", () => {
    const active = activeOf({
      delphi: {
        seats: [
          { role: "architecture", model: " a " },
          { role: "technical", model: "b" },
          { role: "security", model: "c" },
        ],
      },
    })
    expect(active?.source).toBe("settings")
    expect(active?.seats.map((s) => s.model)).toEqual(["a", "b", "c"])
  })

  it("reports null, not an empty configured panel, when no source has seats", () => {
    expect(activeOf({ delphi: { active: { source: "none", seats: [] } } })).toBeNull()
    expect(activeOf({})).toBeNull()
    expect(activeOf(undefined)).toBeNull()
  })

  it("normalizes missing or blank roles and models for display", () => {
    const active = activeOf({
      delphi: { active: { source: "file", seats: [{ role: "", model: "  " }] } },
    })
    expect(active?.seats[0].role).toBe("architecture")
    expect(active?.seats[0].model).toBe("")
  })
})

/**
 * The model catalog is a Host remote under `models`, not the session-control
 * namespace. The old `remote.session.modelCatalog()` call brought the page
 * down once the config form actually mounted.
 */
describe("delphi model catalog", () => {
  it("uses the Host models remote, not the session namespace", () => {
    const { exports } = loadClient()
    const models = { catalog: async () => ({ ok: true, value: { groups: [] } }) }
    const catalogSession = exports.catalogSession as (ctx: unknown) => unknown
    expect(catalogSession({ remote: { models } })).toBe(models)
    expect(catalogSession({ remote: { session: { events: () => undefined } } })).toBeNull()
  })

  it("awaits remote.models.catalog() and returns the Host response", async () => {
    const { exports } = loadClient()
    const response = { ok: true, value: { groups: [{ id: "whalecloud", name: "Whale", models: [{ id: "m1", name: "M1" }] }] } }
    const models = { catalog: async () => response }
    const catalogRequest = exports.catalogRequest as (ctx: unknown) => Promise<unknown>
    await expect(catalogRequest({ remote: { models } })).resolves.toEqual(response)
  })

  it("has no catalog request when the Host exposes no models remote", () => {
    const { exports } = loadClient()
    const catalogRequest = exports.catalogRequest as (ctx: unknown) => unknown
    expect(catalogRequest({ remote: {} })).toBeNull()
  })
})

/**
 * Per-model providers: picking a model from a DSH provider group auto-fills
 * its gateway and credential reference, and each seat keeps its own provider.
 */
describe("delphi provider gateway auto-fill", () => {
  it("derives the gateway and credential reference from the DSH provider profile", () => {
    const { exports } = loadClient()
    const entry = {
      provider: "tokensaver",
      settingsNs: "llm-pi-ai",
      settingsPath: ["providers", "tokensaver"],
      defaultBaseURL: "https://default.example/v1",
    }
    const namespaces = [{
      ns: "llm-pi-ai",
      value: { providers: { tokensaver: { baseURL: "https://gz3.nbotu.com", apiKeyEnv: "TOKENSAVER_API_KEY" } } },
    }]
    const connection = (exports.providerConnection as (e: unknown, n: unknown) => unknown)(entry, namespaces)
    expect(connection).toEqual({ baseUrl: "https://gz3.nbotu.com", apiKey: "${TOKENSAVER_API_KEY}" })
  })

  it("strips one trailing /v1 so the Delphi transport appends its own path", () => {
    const { exports } = loadClient()
    const entry = { provider: "ailb", settingsNs: "llm-pi-ai", settingsPath: ["providers", "ailb"] }
    const namespaces = [{
      ns: "llm-pi-ai",
      value: { providers: { ailb: { baseURL: "https://lab.example.com/gpt-proxy/v1", apiKeyEnv: "AILB_API_KEY" } } },
    }]
    expect((exports.providerConnection as (e: unknown, n: unknown) => unknown)(entry, namespaces)).toEqual({
      baseUrl: "https://lab.example.com/gpt-proxy",
      apiKey: "${AILB_API_KEY}",
    })
  })

  it("fills a seat's provider block from the selected provider", () => {
    const { exports } = loadClient()
    type Patch = (d: unknown, i: number, p: string, m: string, c: unknown) => {
      seats: Array<{ provider: string; model: string }>
      providers: Record<string, { baseUrl: string; apiKey: string }>
    }
    const patch = exports.seatPickPatch as Patch
    const base = {
      seats: [
        { role: "architecture", model: "", provider: "" },
        { role: "technical", model: "", provider: "" },
        { role: "security", model: "", provider: "" },
      ],
      providers: {},
    }
    const picked = patch(base, 0, "tokensaver", "deepseek-v4.1-flash", {
      baseUrl: "https://gz3.nbotu.com",
      apiKey: "${TOKENSAVER_API_KEY}",
    })
    expect(picked.seats[0]).toMatchObject({ provider: "tokensaver", model: "deepseek-v4.1-flash" })
    expect(picked.providers.tokensaver).toEqual({
      baseUrl: "https://gz3.nbotu.com",
      apiKey: "${TOKENSAVER_API_KEY}",
    })
  })

  it("keeps a provider's edited gateway when another seat picks from it", () => {
    const { exports } = loadClient()
    const patch = exports.seatPickPatch as (d: unknown, i: number, p: string, m: string, c: unknown) => {
      providers: Record<string, { baseUrl: string; apiKey: string }>
    }
    const draft = {
      seats: [
        { role: "architecture", model: "m1", provider: "tokensaver" },
        { role: "technical", model: "", provider: "" },
        { role: "security", model: "", provider: "" },
      ],
      providers: { tokensaver: { baseUrl: "https://custom.example/gw", apiKey: "${TOKENSAVER_API_KEY}" } },
    }
    const picked = patch(draft, 1, "tokensaver", "hy4-flash", {
      baseUrl: "https://gz3.nbotu.com",
      apiKey: "${TOKENSAVER_API_KEY}",
    })
    expect(picked.providers.tokensaver.baseUrl).toBe("https://custom.example/gw")
  })
})
