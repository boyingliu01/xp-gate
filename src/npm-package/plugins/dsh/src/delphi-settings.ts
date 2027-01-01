/**
 * Delphi seats supplied through DSH's own settings document.
 *
 * `.delphi-config.json` remains the portable, cross-platform source that the skill,
 * the CI validator, and the other plugins share. This module adds a SECOND source —
 * the `delphi` section of the plugin's Config, editable from the Plugins page — and
 * the rules that keep the two from disagreeing in a way that costs money:
 *
 *  - the settings layer, when it has any seats, WINS (it is the more recent edit)
 *  - it must still satisfy every Delphi invariant (`validateSeats`) before a single
 *    request is made, because a form is a convenience and the host is the authority
 *  - each seat may name its own provider, so three experts can come from three
 *    different gateways; a missing legacy `baseUrl/apiKey` still serves seats that
 *    name no provider
 *  - an absent settings layer resolves to `undefined`, so an existing JSON user is
 *    never silently migrated to an empty panel
 *
 * @test REQ-DSH-023 Delphi seats are configurable from the DSH settings document
 * @intent 把 DSH settings 里的 delphi 段解析成与 JSON 同构的席位，并在这条新路径上
 *         重新执行三席/三模型互异/非占位符等不变量，避免表单绕过校验。
 * @covers AC-DSH-023-01 AC-DSH-023-02 AC-DSH-023-03
 */

import type { ExpertSeat } from "./delphi.js"
import { normalizeLegacyRole, validateSeats, validateThresholdPercent } from "./delphi.js"
import { DEFAULT_MAX_ROUNDS, DEFAULT_THRESHOLD_PERCENT } from "./delphi-defaults.js"
import { DelphiSetupError } from "./delphi-config.js"

/** A provider connection declared in the settings document. */
export interface DelphiSettingsProvider {
  baseUrl?: string
  apiKey?: string
}

/** One seat as the settings document stores it. */
export interface DelphiSettingsSeat {
  role: string
  model: string
  /** Provider name into `providers`; absent falls back to the legacy shared gateway. */
  provider?: string
  maxTokens?: number
}

/** The `delphi` section of the plugin Config. */
export interface DelphiSettingsLayer {
  baseUrl?: string
  apiKey?: string
  providers?: Record<string, DelphiSettingsProvider>
  seats?: DelphiSettingsSeat[]
  thresholdPercent?: number
  maxRounds?: number
}

/** One referenced provider: its gateway and the credential reference to resolve. */
export interface SettingsProviderSetup {
  readonly baseUrl: string
  readonly apiKeyExpression: string
}

/** What {@link seatsFromSettings} produces: seats plus the transport they need. */
export interface SettingsReviewSetup {
  readonly seats: readonly ExpertSeat[]
  /** Providers named by seats, keyed by their name in the settings document. */
  readonly providers: Readonly<Record<string, SettingsProviderSetup>>
  readonly baseUrl: string
  /** The still-unexpanded `api_key` expression; the caller resolves it. */
  readonly apiKeyExpression: string
  readonly thresholdPercent: number
  readonly maxRounds: number
}

/**
 * Is the settings layer actually configured?
 *
 * Judged by seats alone: a half-filled form (a gateway typed but no seats yet) must
 * not pre-empt the JSON file, or opening the page would quietly disable every
 * existing `.delphi-config.json` review.
 */
function isConfigured(layer: DelphiSettingsLayer | undefined): boolean {
  return Array.isArray(layer?.seats) && layer.seats.length > 0
}

/** Reject a layer that names no legacy gateway whose seats need one. */
function requireBaseUrl(layer: DelphiSettingsLayer): string {
  const baseUrl = (layer.baseUrl ?? "").trim()
  if (baseUrl === "") {
    throw new DelphiSetupError(
      "The Delphi settings have seats but no base_url. Set the gateway URL, " +
        "or clear the seats to fall back to .delphi-config.json.",
    )
  }
  return baseUrl
}

/** Resolve one seat's provider name into its gateway, or throw naming the gap. */
function providerBaseUrl(
  layer: DelphiSettingsLayer,
  name: string,
): { baseUrl: string; apiKeyExpression: string } {
  const providers = layer.providers ?? {}
  const entry = providers[name]
  if (!entry || typeof entry !== "object") {
    throw new DelphiSetupError(
      `Provider "${name}" is not defined in the Delphi settings providers. ` +
        "Define it under providers or pick its model from the configured-provider list.",
    )
  }
  const baseUrl = (entry.baseUrl ?? "").trim()
  if (baseUrl === "") {
    throw new DelphiSetupError(
      `Provider "${name}" has no base_url. Set the gateway URL for this provider.`,
    )
  }
  return { baseUrl, apiKeyExpression: entry.apiKey ?? "" }
}

/** Normalize one stored seat and the provider it references, when any. */
function normalizeSeat(
  seat: DelphiSettingsSeat,
  index: number,
  configured: DelphiSettingsLayer,
): { seat: ExpertSeat; named?: { name: string; provider: SettingsProviderSetup } } {
  const rawRole = seat.role || `expert${index}`
  const role = normalizeLegacyRole(rawRole)
  if (role !== rawRole) {
    console.warn(`[delphi] retired expert role "feasibility" mapped to "security" for compatibility; update Delphi settings to "security".`)
  }
  const baseSeat: ExpertSeat = {
    id: seat.role === "feasibility" ? "security" : (seat.role || `Expert ${String.fromCharCode(65 + index)}`),
    role,
    // Trim: a model id pasted from a catalog picker can carry padding, and
    // `" model-a"` is not the model that was intended.
    model: (seat.model ?? "").trim(),
    maxTokens: seat.maxTokens,
  }
  const providerName = typeof seat.provider === "string" ? seat.provider.trim() : ""
  if (providerName === "") {
    return { seat: { ...baseSeat, baseUrl: requireBaseUrl(configured) } }
  }
  const provider = providerBaseUrl(configured, providerName)
  return {
    seat: { ...baseSeat, provider: providerName, baseUrl: provider.baseUrl },
    named: { name: providerName, provider },
  }
}

/** Normalize every stored seat and collect the providers they reference. */
function resolveSettingsSeats(configured: DelphiSettingsLayer): {
  seats: ExpertSeat[]
  providers: Record<string, SettingsProviderSetup>
} {
  const seats: ExpertSeat[] = []
  const providers: Record<string, SettingsProviderSetup> = {}
  for (const [index, raw] of (configured.seats ?? []).entries()) {
    const { seat, named } = normalizeSeat(raw, index, configured)
    seats.push(seat)
    if (named) providers[named.name] = named.provider
  }
  return { seats, providers }
}

/** Validate the threshold, reporting the settings-layer name on a bad value. */
function resolveThreshold(configured: DelphiSettingsLayer): number {
  try {
    return validateThresholdPercent(configured.thresholdPercent ?? DEFAULT_THRESHOLD_PERCENT)
  } catch (error) {
    throw new DelphiSetupError(
      `Delphi settings thresholdPercent must be between 90 and 100; got ${String(configured.thresholdPercent)}.`,
      { cause: error },
    )
  }
}

/** Top-level fields stay for compatibility and the status warning. */
function sharedTransport(
  configured: DelphiSettingsLayer,
  seats: readonly ExpertSeat[],
  providers: Readonly<Record<string, SettingsProviderSetup>>,
): { baseUrl: string; apiKeyExpression: string } {
  const legacyBaseUrl = (configured.baseUrl ?? "").trim()
  const legacyApiKey = configured.apiKey ?? ""
  const first = seats[0]
  const firstProvider = first?.provider ? providers[first.provider] : undefined
  return {
    baseUrl: legacyBaseUrl !== "" ? legacyBaseUrl : (firstProvider?.baseUrl ?? first?.baseUrl ?? ""),
    apiKeyExpression: legacyApiKey.trim() !== "" ? legacyApiKey : (firstProvider?.apiKeyExpression ?? ""),
  }
}

/**
 * Turn the settings layer into a review setup, or `undefined` when it holds no seats.
 *
 * Throws the same errors the JSON path throws, so a caller can report either source
 * through one handler. `validateSeats` runs before any network call, which is what
 * makes a misconfigured panel a configuration error rather than a provider failure.
 */
export function seatsFromSettings(layer: DelphiSettingsLayer | undefined): SettingsReviewSetup | undefined {
  if (!isConfigured(layer)) return undefined
  // Narrowed by isConfigured; non-null assertions are avoided to keep strict TS honest.
  const configured = layer as DelphiSettingsLayer
  const { seats, providers } = resolveSettingsSeats(configured)
  // The invariants are the reason this module exists; they run before the
  // transport is even built.
  validateSeats(seats)
  const thresholdPercent = resolveThreshold(configured)
  return {
    seats,
    providers,
    ...sharedTransport(configured, seats, providers),
    thresholdPercent,
    maxRounds: configured.maxRounds ?? DEFAULT_MAX_ROUNDS,
  }
}
