/**
 * Delphi status snapshot (#978).
 *
 * A pure, side-effect-free projection of the effective Delphi configuration and
 * an optional review-evidence file into a display-safe status object. The browser
 * panel and the Host tool both render this same projection, so "not checked" can
 * never be shown as "passed" and a literal secret can never reach the UI.
 *
 * Nothing here infers routing from a model's self-report: a resolved model is
 * "verified" only when the caller supplies a gateway observation for that seat.
 */
export interface DelphiStatusInput {
  readonly configSource: "settings" | "file" | "none";
  readonly activeProfile?: string;
  readonly seats: ReadonlyArray<{ role: string; model: string; maxTokens?: number }>;
  readonly apiKey?: string;
  readonly apiKeyIsReference?: boolean;
  readonly thresholdPercent?: number;
  readonly maxRounds?: number;
  readonly provider?: string;
  readonly evidence?: unknown;
  /** Gateway-observed resolved model per role, when the transport can observe it. */
  readonly observedRoutes?: Readonly<Record<string, string>>;
}

export interface SeatStatus {
  readonly role: string;
  readonly requestedModel: string;
  readonly resolvedModel: string;
  readonly resolvedVerified: boolean;
  readonly evidenceSource: "gateway" | "none";
  readonly status: "ok" | "missing" | "duplicate" | "timeout";
}

export interface EvidenceStatus {
  readonly verdict: string;
  readonly consensusRatio: number | null;
  readonly commit: string;
  readonly branch: string;
}

export interface DelphiStatus {
  readonly configSource: "settings" | "file" | "none";
  readonly activeProfile: string;
  readonly apiKeyIsReference: boolean;
  readonly thresholdPercent: number | null;
  readonly maxRounds: number | null;
  readonly seats: SeatStatus[];
  readonly evidence: EvidenceStatus | null;
  readonly warnings: string[];
}

/** True when a value is a credential reference (`${...}`), not a literal secret. */
function isCredentialReference(value: string | undefined): boolean {
  return typeof value === "string" && /^\$\{[^}]+\}$/.test(value.trim());
}

/** Parse the evidence file into a display-safe status, or null. */
function readEvidence(raw: unknown): EvidenceStatus | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const verdict = typeof e.verdict === "string" ? e.verdict : "";
  if (!verdict) return null;
  const ratio = typeof e.consensusRatio === "number" ? e.consensusRatio : null;
  const commit = typeof e.commit === "string" ? e.commit : "";
  const branch = typeof e.branch === "string" ? e.branch : "";
  return { verdict, consensusRatio: ratio, commit, branch };
}

/** Build one seat's status, appending any warnings. */
function seatStatus(
  s: { role: string; model: string },
  counts: Map<string, number>,
  observed: string | undefined,
  warnings: string[],
): SeatStatus {
  const model = (s.model || "").trim();
  let status: SeatStatus["status"] = "ok";
  if (!model) {
    status = "missing";
    warnings.push(`Seat "${s.role}" has a missing model id.`);
  } else if ((counts.get(model) ?? 0) > 1) {
    status = "duplicate";
    warnings.push(`duplicate model id "${model}" is used by more than one seat.`);
  }

  let resolvedModel = "unverified";
  let resolvedVerified = false;
  let evidenceSource: SeatStatus["evidenceSource"] = "none";
  if (observed === "TIMEOUT" || observed === "" || observed === "ABSENT") {
    if (status === "ok") status = "timeout";
    warnings.push(`seat "${s.role}" route observation was not available (${(observed || "absent").toLowerCase()}); not verified (timeout/absent).`);
  } else if (observed === model) {
    resolvedModel = observed;
    resolvedVerified = true;
    evidenceSource = "gateway";
  } else if (observed) {
    resolvedModel = observed;
    resolvedVerified = true;
    evidenceSource = "gateway";
    warnings.push(`Seat "${s.role}" route mismatch: requested ${model}, gateway resolved ${observed}.`);
  }
  return { role: s.role, requestedModel: model, resolvedModel, resolvedVerified, evidenceSource, status };
}

/**
 * Build the display-safe status.
 */
export function buildDelphiStatus(input: DelphiStatusInput): DelphiStatus {
  const warnings: string[] = [];
  const counts = new Map<string, number>();
  for (const seat of input.seats) {
    const model = (seat.model || "").trim();
    if (model) counts.set(model, (counts.get(model) ?? 0) + 1);
  }

  const seats: SeatStatus[] = input.seats.map((s) =>
    seatStatus(s, counts, input.observedRoutes?.[s.role], warnings),
  );

  const evidence = readEvidence(input.evidence);
  if (!evidence) {
    warnings.push("no review evidence is available; the current review status is not verified.");
  }

  const apiKeyIsReference = input.apiKeyIsReference ?? isCredentialReference(input.apiKey);
  if (input.apiKey && !apiKeyIsReference) {
    warnings.push("API key is a literal value, not a credential reference; it was not displayed.");
  }

  return {
    configSource: input.configSource,
    activeProfile: input.activeProfile || "(default)",
    apiKeyIsReference,
    thresholdPercent: typeof input.thresholdPercent === "number" ? input.thresholdPercent : null,
    maxRounds: typeof input.maxRounds === "number" ? input.maxRounds : null,
    seats,
    evidence,
    warnings,
  };
}
