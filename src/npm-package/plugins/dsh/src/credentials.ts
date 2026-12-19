/**
 * Resolve the API key that a Delphi provider config points at, without assuming the
 * value is in this process's environment.
 *
 * The credential service shipped with DSH layers environment, a provider-managed
 * store, and `.env` files behind one `CredentialRef`. That is exactly the order the
 * plugin needs: on the machine that prompted this work the key lived in a user-level
 * environment variable and in `~/.dsh/.credentials.yaml`, while DSH's own process
 * inherited neither — so `delphi-review` failed with a missing-variable error while
 * every other gate worked.
 *
 * Resolution is deliberately single-layer. When `ctx.credentials` is present and
 * reports `undefined`, this module does NOT fall back to `process.env`: the service
 * has already consulted the environment, so a second look would resurrect a value it
 * deliberately reported as absent and would make a DSH session resolve differently
 * from a terminal session.
 */

/** A credential service, narrowed to the one method this module needs. */
export interface CredentialService {
  resolve(ref: unknown): Promise<{ value: string } | undefined>
}

/** Resolve one environment-variable-style reference to its current value. */
export type ApiKeyResolver = (ref: string) => Promise<string | undefined>

/**
 * A credential service, OR a thunk returning one. The thunk form matters in
 * DSH 0.3: `ctx.get("credentials")` can return undefined at apply() time and
 * the service may register later. Resolving on every call (#989) picks up a
 * late registration instead of latching the apply-time snapshot forever.
 */
export type CredentialServiceSource = CredentialService | (() => CredentialService | undefined)

/**
 * Environment-variable names: a POSIX shell identifier. Anything else cannot name a
 * credential, so it reads as "not set" rather than reaching the store.
 */
const REFERENCE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function isReferenceName(value: string): boolean {
  return REFERENCE_NAME.test(value)
}

/**
 * Build an `ApiKeyResolver` over the available credential service.
 *
 * @param credentials - `ctx.credentials`, or undefined when the host does not offer
  *   one. May also be a thunk returning the service, so a host that registers it
  *   after apply() is still honoured (#989). Absence degrades to reading the
  *   process environment directly, which keeps the plugin working outside DSH.
 * @param env - environment to read in that fallback. Injected rather than read from
 *   the global so the module stays testable offline.
 * @param brand - converts a raw name into the service's nominal `CredentialRef`.
 *   Injected so this module needs no import of the peer package and tests can pass
 *   an identity function.
 */
export function createCredentialResolver(
  credentials: CredentialServiceSource | undefined,
  env: NodeJS.ProcessEnv,
  brand: (value: string) => unknown = (value) => value,
): ApiKeyResolver {
  // Normalize once, OUTSIDE the hot path: a function source is a thunk, an
  // object source is a fixed service. A thunk is re-evaluated UNTIL a service
  // is found, then cached: late registration is picked up (#989), but a
  // service that was once present cannot silently downgrade to process.env
  // mid-review just because a later ctx.get() returned undefined (#989 AR-01).
  const source = credentials === undefined
    ? () => undefined
    : typeof credentials === "function"
      ? credentials
      : () => credentials
  let cached: CredentialService | undefined
  const service = (): CredentialService | undefined => {
    if (cached !== undefined) return cached
    cached = source()
    return cached
  }
  return async (ref: string): Promise<string | undefined> => {
    if (!isReferenceName(ref)) return undefined

    const current = service()
    if (current !== undefined) {
      try {
        const resolved = await current.resolve(brand(ref))
        return resolved?.value
      } catch {
        // A broken provider must not take the tool down; the caller turns the
        // missing value into a DelphiSetupError that names the variable.
        return undefined
      }
    }

    const value = env[ref]
    return typeof value === "string" && value.length > 0 ? value : undefined
  }
}
