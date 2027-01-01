/**
 * @test REQ-DSH-023 Delphi seats are configurable from the DSH settings document
 * @intent Verify the plugin's own `delphi` configuration layer, when present, wins
 *         over `.delphi-config.json` AND is held to the same three-seat invariants —
 *         three distinct models, no unexpanded placeholder — so a settings page
 *         cannot introduce a panel the skill would have rejected.
 * @covers AC-DSH-023-01 AC-DSH-023-02 AC-DSH-023-03
 *
 * Why this exists: the settings page is a new, user-editable surface for the one
 * setting that costs money per run. The invariants were previously enforced only
 * inside `loadDelphiConfig`'s validation of a JSON file; a value arriving through
 * DSH's settings document bypasses that file entirely, so the same checks have to
 * run on this path too. Enforcing them host-side (not only in the page) is the
 * point: the page is a convenience, the host is the authority.
 */

import { describe, expect, it } from "vitest"
import { seatsFromSettings, type DelphiSettingsLayer } from "./delphi-settings.js"
import { DelphiConfigError } from "./delphi.js"
import { DelphiSetupError } from "./delphi-config.js"

/** A settings layer whose seats are present, so tests may index them. */
interface SeatedLayer extends DelphiSettingsLayer {
  seats: NonNullable<DelphiSettingsLayer["seats"]>
}

/** A complete, valid three-seat settings layer. */
function valid(): SeatedLayer {
  return {
    baseUrl: "https://gw.example/v1",
    apiKey: "${WHALECLOUD_API_KEY}",
    seats: [
      { role: "architecture", model: "g-glm-5.3-flash" },
      { role: "technical", model: "g-qwen3.8-flash" },
      { role: "security", model: "g-deepseek-flash" },
    ],
    thresholdPercent: 90,
    maxRounds: 5,
  }
}

describe("seatsFromSettings", () => {
  it("returns undefined when the settings layer is absent, so the JSON file still applies", () => {
    // The migration path: an existing .delphi-config.json user keeps working
    // untouched until they open the page and save something.
    expect(seatsFromSettings(undefined)).toBeUndefined()
  })

  it("carries three distinct seats and the gateway through", () => {
    const resolved = seatsFromSettings(valid())
    expect(resolved?.seats.map((s) => s.model)).toEqual([
      "g-glm-5.3-flash",
      "g-qwen3.8-flash",
      "g-deepseek-flash",
    ])
    expect(resolved?.baseUrl).toBe("https://gw.example/v1")
    expect(resolved?.thresholdPercent).toBe(90)
    expect(resolved?.maxRounds).toBe(5)
  })

  it("keeps a configured api key expression for the caller to resolve", () => {
    // Resolution belongs to the caller: only it can reach the credential store.
    expect(seatsFromSettings(valid())?.apiKeyExpression).toBe("${WHALECLOUD_API_KEY}")
  })

  it("rejects a panel whose models are not all distinct", () => {
    const layer = valid()
    layer.seats[2].model = layer.seats[0].model
    expect(() => seatsFromSettings(layer)).toThrow(DelphiConfigError)
  })

  it("rejects a panel that does not have exactly three seats", () => {
    const layer = valid()
    layer.seats = layer.seats.slice(0, 2)
    expect(() => seatsFromSettings(layer)).toThrow(DelphiConfigError)
  })

  it("rejects a blank model rather than treating it as an unpinned seat", () => {
    const layer = valid()
    layer.seats[1].model = "   "
    expect(() => seatsFromSettings(layer)).toThrow(DelphiConfigError)
  })

  it("rejects an unexpanded placeholder in a model id", () => {
    const layer = valid()
    layer.seats[0].model = "${MODEL_VAR}"
    expect(() => seatsFromSettings(layer)).toThrow(DelphiConfigError)
  })

  it("refuses a layer with no gateway instead of silently using a default", () => {
    const layer = valid()
    layer.baseUrl = ""
    expect(() => seatsFromSettings(layer)).toThrow(DelphiSetupError)
  })

  it("lets each seat name its own provider gateway", () => {
    const layer: SeatedLayer = {
      providers: {
        a: { baseUrl: "https://a.example/v1", apiKey: "${A_KEY}" },
        b: { baseUrl: "https://b.example/v1", apiKey: "${B_KEY}" },
      },
      seats: [
        { role: "architecture", model: "m-a", provider: "a" },
        { role: "technical", model: "m-b", provider: "b" },
        { role: "security", model: "m-c", provider: "a" },
      ],
      thresholdPercent: 90,
      maxRounds: 5,
    }
    const resolved = seatsFromSettings(layer)
    expect(resolved?.seats.map((s) => s.provider)).toEqual(["a", "b", "a"])
    expect(resolved?.seats.map((s) => s.baseUrl)).toEqual([
      "https://a.example/v1",
      "https://b.example/v1",
      "https://a.example/v1",
    ])
    expect(resolved?.providers).toEqual({
      a: { baseUrl: "https://a.example/v1", apiKeyExpression: "${A_KEY}" },
      b: { baseUrl: "https://b.example/v1", apiKeyExpression: "${B_KEY}" },
    })
    expect(resolved?.baseUrl).toBe("https://a.example/v1")
    expect(resolved?.apiKeyExpression).toBe("${A_KEY}")
  })

  it("rejects a seat naming a provider the settings do not define", () => {
    const layer = valid()
    layer.providers = { a: { baseUrl: "https://a.example/v1", apiKey: "${A_KEY}" } }
    layer.seats[0].provider = "missing"
    expect(() => seatsFromSettings(layer)).toThrow(/not defined/)
  })

  it("rejects a provider whose gateway is blank", () => {
    const layer = valid()
    layer.providers = { a: { baseUrl: "  ", apiKey: "${A_KEY}" } }
    layer.seats[0].provider = "a"
    expect(() => seatsFromSettings(layer)).toThrow(/no base_url/)
  })

  it("applies documented defaults for the consensus settings", () => {
    const resolved = seatsFromSettings({ ...valid(), thresholdPercent: undefined, maxRounds: undefined })
    expect(resolved?.thresholdPercent).toBe(90)
    expect(resolved?.maxRounds).toBe(5)
  })
})
