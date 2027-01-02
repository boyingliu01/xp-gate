// allow: SIZE_OK - DSH plugin entrypoint; one bundled tool surface validated by src/index.test.ts.
import { writeFile, readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { defineTool } from "@deepseek-ai/dsh-tools"
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools"
import z from "@deepseek-ai/schemastery"
import type { Context } from "@deepseek-ai/cordis"
import type { ShellDialect } from "./command.js"
import { GATE_WHITELIST, detectDialectForShell, resolveTarget } from "./command.js"
import { runXpGate } from "./gate-runner.js"
import type { ResolvedDelphiConfig } from "./delphi-config.js"
import {
  DelphiSetupError,
  expandEnvDetailed,
  listCredentialReferences,
  loadDelphiConfig,
  toDelphiOptions,
} from "./delphi-config.js"
import type { DelphiOptions } from "./delphi.js"
import { DelphiConfigError } from "./delphi.js"
import type { DelphiSettingsLayer } from "./delphi-settings.js"
import { seatsFromSettings, type SettingsReviewSetup } from "./delphi-settings.js"
import { REVIEW_MODES } from "./delphi-prompts.js"
import type { ReviewMode } from "./delphi-prompts.js"
import type { ReviewOutcome } from "./delphi-run.js"
import { formatOutcome, runReview } from "./delphi-run.js"
import { loadReviewLedger, saveReviewLedger } from "./delphi-ledger-store.js"
import type { LedgerScope } from "./delphi-ledger-store.js"
import { reviewRepoRoot, reviewSprintTargetNote, reviewToolsNote, reviewVerdictNote } from "./review-repo-root.js"
import { buildEvidence } from "./evidence.js"
import { resolveEvidenceDir } from "./evidence-target.js"
import type { EvidenceFinding } from "./evidence.js"
import { readGitContext } from "./git-context.js"
import {
  claimSprintOwner,
  delphiGuardDecision,
  isCheckablePath,
  isEditTool,
  recordSprintVerdict,
} from "./hooks.js"
import { buildDelphiStatus, type DelphiStatusInput } from "./delphi-status.js"
import { PHASE_STATUSES, SPRINT_SUBCOMMANDS, buildSprintCommand } from "./sprint.js"
import { createSkillProvider } from "./skill-provider.js"
import type { ApiKeyResolver } from "./credentials.js"
import { createCredentialResolver } from "./credentials.js"

/**
 * Renders a tool's string result as plain text.
 *
 * Extracted because five tools had written this identical closure inline, which
 * left five separate uncovered functions in the coverage report for one line of
 * behaviour (#562). One definition can be tested once and reads as what it is: a
 * shared output convention, not five coincidences.
 *
 * Generic in the argument type on purpose. `defineTool` types `render` as
 * `(args: <this tool's parameters>, value: string) => ContentBlock[]`, so a
 * `(_args: unknown, ...)` implementation is NOT assignable to it -- `unknown` is
 * the wrong direction for a parameter. Declaring it as `A` lets every call site
 * infer its own argument shape while the return type stays a plain text block.
 *
 * This mismatch was caught by `tsc` in the publish job, not by the test suite:
 * vitest transpiles without type-checking. A green test run is not a green build.
 */
export const renderText = <A>(_args: A, value: string) => [{ type: "text" as const, text: value }]

export const name = "tool-xp-gate"
// "skills" is required: the bundled skill provider registers during apply(), and
// without it ctx.skills may not be mounted yet when this plugin starts.
export const inject = ["tools", "shell", "skills"]

/**
 * Absolute path to the skills directory shipped alongside this module.
 *
 * Resolved from `import.meta.url` rather than `process.cwd()`: after an npm
 * install the plugin lives in the profile's node_modules, so the working
 * directory says nothing about where its assets are. This is the same
 * resolution the official `@deepseek-ai/dsh-skill-office` uses.
 */
function bundledSkillsRoot(): string {
  return fileURLToPath(new URL("../skills/", import.meta.url))
}

const DEFAULT_TIMEOUT_MS = 120_000
// Multi-round reviews over large inputs are slow; the transport applies its
// own per-request timeout on top of this ceiling.
const DELPHI_TIMEOUT_MS = 900_000
/** Upper bound for the Delphi round cap in the settings schema. */
const MAX_DELPHI_ROUNDS = 20;

/** The document Gate MW reads at push time. */
const EVIDENCE_FILE = ".code-walkthrough-result.json"

/**
 * Files already reported on in this process.
 *
 * Server-lifetime rather than session-lifetime on purpose: the addon outlives any
 * one session, and re-reporting the same unchanged file to a second session would
 * spend a subprocess to repeat something already said.
 */
const checkedThisSession = new Set<string>()

// Boy Scout (#447): gate-check's `gates` parameter nests one level too deep
// inline (parameters → gates → items), so the schema lives at module scope.
const GATES_PARAMETER = {
  type: "array",
  items: { type: "string", enum: GATE_WHITELIST },
  description: "Optional gate subset to run (e.g. ['principles', 'arch']).",
} as const

// Boy Scout (#447): apply() used to inline four register(defineTool({...}))
// blocks (149 lines, 5 brace levels). Each tool now lives in its own factory;
// apply() is pure wiring.
function gateCheckTool(shell: Context["shell"], dialect: ShellDialect) {
  return defineTool({
    name: "gate-check",
    description:
      "Run XP-Gate quality gates (xp-gate check) on a file or directory and return the gate report. Prefers the global xp-gate CLI and degrades to an actionable install hint when it is absent.",
    parameters: {
      path: {
        type: "string",
        required: true,
        description: "File or directory path to check (absolute or relative to the workspace).",
      },
      gates: GATES_PARAMETER,
    },
    output: {
      schema: { type: "string" },
      render: renderText,
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()
      const target = resolveTarget(args.path, cwd)
      return runXpGate(
        shell, exec.signal, { subcommand: "check", target, gates: args.gates, dialect }, cwd, DEFAULT_TIMEOUT_MS,
      )
    },
  })
}

function gatePrinciplesTool(shell: Context["shell"], dialect: ShellDialect) {
  return defineTool({
    name: "gate-principles",
    description:
      "Run the 14 Clean Code / SOLID rules (xp-gate principles, Gate 4) on a file or directory and return the principles report.",
    parameters: {
      path: {
        type: "string",
        required: true,
        description: "File or directory path to check (absolute or relative to the workspace).",
      },
    },
    output: {
      schema: { type: "string" },
      render: renderText,
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()
      const target = resolveTarget(args.path, cwd)
      return runXpGate(shell, exec.signal, { subcommand: "principles", target, dialect }, cwd, DEFAULT_TIMEOUT_MS)
    },
  })
}

function gateArchTool(shell: Context["shell"], dialect: ShellDialect) {
  return defineTool({
    name: "gate-arch",
    description:
      "Run architecture validation (xp-gate arch, Gate 6) with the pinned local @archlinter/cli built-in rules and baseline ratchet, and return the architecture report. Pass a config file only to opt into archlint's own --config path (pre-0.16 schemas are rejected by archlint itself).",
    parameters: {
      config: {
        type: "string",
        description:
          "Optional architecture config file (opts into archlint --config; the default built-in-rules path needs none).",
      },
    },
    output: {
      schema: { type: "string" },
      render: renderText,
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()
      return runXpGate(shell, exec.signal, { subcommand: "arch", config: args.config, dialect }, cwd, DEFAULT_TIMEOUT_MS)
    },
  })
}

// Delphi multi-model cross-review.
//
// DSH's own subagents cannot do this: they inherit one host-configured model,
// so three "experts" would be three instances of the same model, and Delphi's
// value rests entirely on the reviewers being DIFFERENT models. This tool
// therefore calls an external OpenAI-compatible provider directly, with one
// distinct model per seat.
// Boy Scout (#447): the review body used to sit inline in execute() at 5 brace
// levels (defineTool → execute → try → runReview options). Module scope keeps
// the try/catch semantics identical while dropping two levels.
/**
 * Write .code-walkthrough-result.json for Gate MW, or explain why it cannot.
 *
 * Returns a suffix for the tool's output rather than throwing: the review itself
 * succeeded, and losing its text because evidence could not be written would be a
 * worse outcome than a clear note that the push gate will not be satisfied.
 */
/** Flatten the review's ledger for the evidence file; see WalkthroughEvidence.findings. */
function ledgerForEvidence(outcome: ReviewOutcome): EvidenceFinding[] {
  return outcome.findings.map((f) => ({
    id: f.id,
    seat: f.seat,
    severity: f.severity,
    status: f.status,
    location: f.location,
    title: f.title,
  }))
}

async function writeWalkthroughEvidence(
  cwd: string,
  cfg: ResolvedDelphiConfig,
  outcome: ReviewOutcome,
  reviewedPaths: readonly string[] | undefined,
  evidenceDir: string | undefined,
  mode: ReviewMode,
): Promise<string> {
  if (mode !== "code-walkthrough") {
    return "\nEvidence: not written — Gate MW evidence requires a code-walkthrough review."
  }
  try {
    const lastRound = outcome.rounds[outcome.rounds.length - 1]
    const seats = lastRound.verdicts.map((v) => ({
      role: v.role,
      model: v.requestedModel,
      resolved: v.resolvedModel ?? "",
    }))
    // Gate MW 在“正在推送的那个树”里找证据，所以 head/branch 与写入目录必须同源。
    // 会话 cwd 是创建时快照，agent 切到 worktree 后不会变（见 evidence-target.ts）。
    const outDir = resolveEvidenceDir(evidenceDir, cwd)
    const git = readGitContext(outDir)
    const evidence = buildEvidence({
      head: git.head,
      branch: git.branch,
      seats,
      verdict: outcome.consensus ? "APPROVED" : "REQUEST_CHANGES",
      now: new Date(),
      baseUrl: cfg.baseUrl,
      consensusRatio: outcome.finalRatio,
      findings: ledgerForEvidence(outcome),
      reviewedPaths,
    })
    const target = join(outDir, EVIDENCE_FILE)
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`, "utf8")
    return `\nEvidence: ${EVIDENCE_FILE} written for ${evidence.commit.slice(0, 8)}.`
  } catch (error) {
    return `\nEvidence: not written — ${(error as Error).message}`
  }
}

/** Everything a review needs from the tool call, minus the material under review. */
export interface ReviewRequest {
  readonly addressed: string
  readonly maxRounds: number | undefined
  readonly cwd: string
  readonly mode?: ReviewMode
  readonly resolveApiKey: ApiKeyResolver
  readonly signal: AbortSignal | undefined
  readonly writeEvidence: boolean
  /** Paths this review read; required for Gate MW coverage (#902). */
  readonly reviewedPaths: readonly string[] | undefined
  readonly evidenceDir: string | undefined
  /** Seats from the settings page; empty means "read .delphi-config.json". */
  readonly settings: DelphiSettingsLayer | undefined
}
/**
 * Build the review options from whichever source is configured.
 *
 * The settings page wins when it holds seats: it is the more recent edit, and a
 * user who just saved three models expects the next run to use them. When it holds
 * none, `.delphi-config.json` applies exactly as before — which is what keeps every
 * existing project working without opening the page.
 *
 * Both paths end in the same `validateSeats`, so neither can produce a panel the
 * skill would reject.
 */
export async function reviewOptions(
  request: ReviewRequest,
  resolveApiKey: ApiKeyResolver,
): Promise<{ options: DelphiOptions; provider: string; described: string; cfg?: ResolvedDelphiConfig }> {
  const repoRoot = reviewRepoRoot(request)
  const fromSettings = seatsFromSettings(request.settings)
  if (fromSettings) {
    return settingsOptions(fromSettings, request, repoRoot, resolveApiKey)
  }

  // Resolve credentials BEFORE loading the config: the loader is synchronous and
  // throws as soon as a referenced variable has no value. Reading the reference
  // names first turns "the DSH process never inherited WHALECLOUD_API_KEY" from a
  // hard failure into a lookup in the credential store.
  const apiKeyOverrides: Record<string, string> = {}
  for (const name of listCredentialReferences(request.cwd)) {
    const value = await resolveApiKey(name)
    if (value !== undefined && value.length > 0) apiKeyOverrides[name] = value
  }
  const cfg = loadDelphiConfig(request.cwd, process.env, undefined, apiKeyOverrides)
  const options = toDelphiOptions(cfg)
  return {
    options: {
      ...options,
      maxRounds: request.maxRounds ?? cfg.maxRounds,
      mode: request.mode ?? "design",
      repoRoot,
    },
    provider: cfg.provider,
    described: cfg.seats.map((s) => s.model).join(", "),
    cfg,
  }
}

/**
 * Resolve each settings seat's own provider key and attach its transport.
 *
 * The seat list is already validated; the keys still have to be resolved, and
 * only the credential store (not this process's environment) knows them.
 */
async function settingsOptions(
  fromSettings: SettingsReviewSetup,
  request: ReviewRequest,
  repoRoot: string,
  resolveApiKey: ApiKeyResolver,
): Promise<{ options: DelphiOptions; provider: string; described: string }> {
  const providerKeys = new Map<string, string>()
  for (const [name, provider] of Object.entries(fromSettings.providers)) {
    providerKeys.set(name, await resolveExpressionKey(provider.apiKeyExpression, resolveApiKey))
  }
  const usesLegacy = fromSettings.seats.some((seat) => !seat.provider)
  const legacyKey = usesLegacy
    ? await resolveExpressionKey(fromSettings.apiKeyExpression, resolveApiKey)
    : ""
  const seats = fromSettings.seats.map((seat) => {
    if (!seat.provider) return { ...seat, apiKey: legacyKey }
    return { ...seat, apiKey: providerKeys.get(seat.provider) ?? "" }
  })
  const first = seats[0]
  return {
    options: {
      baseUrl: first?.baseUrl ?? fromSettings.baseUrl,
      apiKey: first?.apiKey ?? legacyKey,
      seats,
      thresholdPercent: fromSettings.thresholdPercent,
      maxRounds: request.maxRounds ?? fromSettings.maxRounds,
      mode: request.mode ?? "design",
      repoRoot,
    },
    provider: "settings",
    described: seats.map((s) => s.model).join(", "),
  }
}

/**
 * Resolve a settings-supplied `api_key` expression to a usable token.
 *
 * Accepts the same two placeholder spellings the JSON loader accepts. A literal
 * value is rejected rather than used: a bearer token typed into a settings field is
 * a credential written to a profile file in plain text.
 */
async function resolveExpressionKey(expression: string, resolveApiKey: ApiKeyResolver): Promise<string> {
  const placeholder = findPlaceholderName(expression)
  if (placeholder === undefined) {
    if (expression.trim() !== "") {
      throw new DelphiSetupError(
        "The Delphi settings hold a literal api key. Use a credential reference instead, " +
          'e.g. "${WHALECLOUD_API_KEY}", so the token never lands in the profile file.',
      )
    }
    throw new DelphiSetupError('The Delphi settings have no api key. Set it to "${YOUR_KEY_VAR}".')
  }
  const fromStore = await resolveApiKey(placeholder)
  if (fromStore !== undefined && fromStore.length > 0) return fromStore
  const fromEnv = expandEnvDetailed(expression, process.env)
  if (fromEnv.value.trim() !== "") return fromEnv.value
  throw new DelphiSetupError(
    `API key variable ${placeholder} has no value. Set it, or store it in DSH's credential store.`,
  )
}

/**
 * The first `${VAR}` / `{env:VAR}` name in a config value, or undefined.
 *
 * Exported for tests (#562). This one-line function is on the SECURITY path:
 * `resolveExpressionKey` treats "no placeholder found" as "the user typed a literal
 * token", and rejects it outright so the credential never lands in a profile file.
 * So a regex mistake here is not cosmetic -- a false positive on a literal key would
 * let it through, and a false negative would reject a perfectly valid reference.
 */
export function findPlaceholderName(value: string): string | undefined {
  const shell = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(value)
  if (shell) return shell[1]
  const envStyle = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/.exec(value)
  return envStyle ? envStyle[1] : undefined
}

/**
 * The running plugin's version, read from its own package.json (#709).
 *
 * Delphi's tool result used to carry no version at all, which made "the fix did
 * not take effect" indistinguishable from "the fix was never made". That cost a
 * real investigation: four design reviews returned verdicts without a single
 * line of expert reasoning, the design was rewritten twice on the assumption it
 * must be wrong, and the same reviews reached 100% consensus on round two once
 * the reasoning was readable. Nothing was wrong with the design.
 *
 * Read rather than injected so dev runs and packed installs report the same
 * thing, and so a stale load is visible as an old number instead of silence.
 * Falls back to "unknown" rather than throwing: a version banner must never be
 * the reason a review fails to start.
 */
export function pluginVersion(): string {
  try {
    const require_ = createRequire(import.meta.url)
    const pkg = require_("../package.json") as { version?: string }
    return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : "unknown"
  } catch {
    return "unknown"
  }
}

/**
 * The provider/seats banner that closes every Delphi tool result (#709).
 *
 * Extracted from the inline template so the version claim has exactly one
 * definition — and so it can be asserted against package.json instead of being
 * pinned to a literal that silently starts lying at the next release.
 */
export function formatPluginFooter(provider: string, described: string): string {
  return `Provider: ${provider} | plugin: ${pluginVersion()}\nSeats: ${described}`
}

async function runDelphiReview(subject: string, request: ReviewRequest): Promise<string> {
  const { addressed, cwd, resolveApiKey, signal, writeEvidence, reviewedPaths, evidenceDir } = request
  try {
    if (request.writeEvidence && request.mode !== "code-walkthrough") {
      throw new DelphiSetupError("writeEvidence requires mode=code-walkthrough; run with --mode code-walkthrough or disable writeEvidence.")
    }
    const { options, provider, described, cfg } = await reviewOptions(request, resolveApiKey)
    const mode = request.mode ?? "design"
    const targetDir = evidenceDir === undefined ? cwd : resolve(cwd, evidenceDir)
    const ledgerScope = reviewLedgerScope(targetDir, mode, options, reviewedPaths)
    const priorFindings = ledgerScope === null ? [] : loadReviewLedger(ledgerScope)
    const outcome = await runReview(options, subject, addressed, signal, priorFindings)
    if (ledgerScope !== null) {
      saveReviewLedger(ledgerScope, outcome.findings)
    }
    const suffix = writeEvidence && cfg !== undefined
      ? await writeWalkthroughEvidence(cwd, cfg, outcome, reviewedPaths, evidenceDir, mode)
      : ""
    const verdictResult = recordSprintVerdict(targetDir, outcome)
    const verdictNote = reviewVerdictNote(verdictResult)
    const toolsNote = reviewToolsNote(options.repoRoot, evidenceDir, cwd) + reviewSprintTargetNote(verdictResult, targetDir, outcome.consensus)
    return `${formatOutcome(outcome)}\n\n${formatPluginFooter(provider, described)}${suffix}${toolsNote}${verdictNote}`
  } catch (e) {
    // Config problems are the common failure; report them as guidance
    // rather than a stack trace.
    if (e instanceof DelphiSetupError) return `Delphi review not started: ${e.message}`
    if (e instanceof DelphiConfigError) return `Delphi review not started: ${e.message}`
    throw e
  }
}

/**
 * The persistence scope for this review, or null when it cannot be bounded.
 *
 * Requires explicit reviewedPaths AND a readable git worktree at the target, so a
 * corrupt or misplaced target cannot become an arbitrary write destination.
 */
function reviewLedgerScope(
  targetDir: string,
  mode: ReviewMode,
  options: DelphiOptions,
  reviewedPaths: readonly string[] | undefined,
): LedgerScope | null {
  if (reviewedPaths === undefined || reviewedPaths.length === 0) return null
  let head: string
  try {
    head = readGitContext(targetDir).head
  } catch {
    return null
  }
  const seats = options.seats.map((seat) => `${seat.role}:${seat.model}`).sort().join(",")
  const panel = `${seats}|threshold=${String(options.thresholdPercent ?? "")}`
  return { targetDir, mode, reviewedPaths, head, panel }
}

/** Hoisted so `delphiReviewTool` stays inside the 50-line rule after #902 added a parameter. */
const DELPHI_REVIEW_DESCRIPTION =
  "Run a Delphi cross-review of a subject (a diff, a design, a spec) using three DISTINCT models from an external OpenAI-compatible provider. The seats come from the plugin's settings page (Plugins -> xp-gate -> Configure) when it holds any, otherwise from .delphi-config.json. Round 1 is anonymous and concurrent; later rounds feed back the aggregate until the approval ratio reaches the configured threshold (default 90%) or the round cap (default 5). Mode defaults to design (requirements/architecture focus, only Critical findings block consensus); requirements does the same for requirement statements; code-walkthrough reviews implemented code (Major and Critical findings block). Reviewers may call read-only repository tools to verify claims."

/**
 * The `reviewedPaths` parameter (#902), hoisted so `delphiReviewTool` stays inside
 * the 50-line rule: the description carries the whole contract, and inlining it
 * pushed the tool definition to 57 lines.
 */
/** The `writeEvidence` parameter, hoisted for the same length reason as below. */
const WRITE_EVIDENCE_PARAM = {
  type: "boolean",
  description:
    "Write .code-walkthrough-result.json for the Gate MW pre-push check. Off by default because it is a file side effect; requires an APPROVED review.",
} as const

const EVIDENCE_DIR_PARAM = {
  type: "string",
  description:
    "Directory to write .code-walkthrough-result.json into, and whose HEAD/branch the evidence is stamped with. Absolute, or relative to the session cwd. Supply this whenever the review runs in a worktree other than the session's start directory: the DSH session cwd is creation-time metadata and does not follow a later cd, so the evidence would otherwise land in (and be stamped by) the wrong tree, and Gate MW rejects it with `branch does not match the current branch`.",
} as const

const REVIEWED_PATHS_PARAM = {
  type: "array",
  items: { type: "string" },
  description:
    "Repository-relative paths this review actually read (#902). Gate MW requires this as a SUPERSET of the paths the push changes, so evidence written without it is rejected at push time. Pass the files you put into `subject` -- NOT every changed path, which would make the coverage check vacuously true.",
} as const

const MODE_PARAM = {
  type: "string",
  enum: [...REVIEW_MODES],
  description:
    "Review mode: design (default), requirements, or code-walkthrough. Design/requirements block consensus only on Critical findings; code-walkthrough keeps Major+Critical blocking. Pre-push code walkthrough must pass code-walkthrough.",
} as const

const ADDRESSED_PARAM = {
  type: "string",
  description:
    "Optional description of what changed since a previous round, fed back to later rounds so reviewers can revise their position.",
} as const

function delphiReviewTool(resolveApiKey: ApiKeyResolver, getSettings: () => DelphiSettingsLayer | undefined) {
  return defineTool({
    name: "delphi-review",
    description:
      DELPHI_REVIEW_DESCRIPTION,
    parameters: {
      subject: {
        type: "string",
        required: true,
        description:
          "The material to review, inline. For a diff, pass the diff text (or a summarized form if very large).",
      },
      mode: MODE_PARAM,
      addressed: ADDRESSED_PARAM,
      maxRounds: {
        type: "number",
        description: "Override the configured round cap (Delphi default is 5).",
      },
      cwd: {
        type: "string",
        description: "Project root containing .delphi-config.json (defaults to the session cwd).",
      },
      writeEvidence: WRITE_EVIDENCE_PARAM,
      reviewedPaths: REVIEWED_PATHS_PARAM,
      evidenceDir: EVIDENCE_DIR_PARAM,
    },
    output: {
      schema: { type: "string" },
      render: renderText,
    },
    timeoutMs: DELPHI_TIMEOUT_MS,
    async execute(args, exec) {
      const cwd = args.cwd ?? exec.agent?.session?.header?.cwd ?? process.cwd()
      return runDelphiReview(args.subject, {
        addressed: args.addressed ?? "",
        mode: args.mode ?? "design",
        maxRounds: args.maxRounds,
        cwd,
        resolveApiKey,
        signal: exec.signal,
        writeEvidence: args.writeEvidence ?? false,
        reviewedPaths: args.reviewedPaths,
        evidenceDir: args.evidenceDir,
        settings: getSettings(),
      })
    },
  })
}

/**
 * Sprint-flow state commands.
 *
 * The sprint-flow skill tells the model to run these by name; without a tool the
 * instruction was unfollowable. Deliberately narrow: the subcommand and the
 * phase-transition status are enumerated, and paths are quoted, so this does not
 * become a passthrough to the whole CLI.
 */
function sprintTool(shell: Context["shell"], dialect: ShellDialect) {
  return defineTool({
    name: "sprint",
    description:
      "Inspect and advance XP-Gate Sprint Flow state: sprint-status, phase-transition, retro, ui-review, sprint-init, sprint-audit, next-sprint.",
    parameters: {
      subcommand: {
        type: "string",
        required: true,
        description: `One of: ${SPRINT_SUBCOMMANDS.join(", ")}.`,
        // Enumerated rather than free text: the schema rejects anything else before
        // the value could ever reach a shell.
        enum: SPRINT_SUBCOMMANDS.slice(),
      },
      phase: { type: "string", description: "phase-transition only: phase number, 1-6." },
      status: {
        type: "string",
        description: "phase-transition only: phase status.",
        enum: PHASE_STATUSES.slice(),
      },
      dir: { type: "string", description: "Project directory (absolute or relative)." },
      json: { type: "boolean", description: "Request JSON output where supported." },
      days: { type: "number", description: "retro only: days to look back." },
      all: { type: "boolean", description: "retro only: cover every sprint." },
    },
    output: {
      schema: { type: "string" },
      render: renderText,
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()
      // Sprint commands are pre-built strings (their own builder, not
      // BuildCommandOptions), so the dialect retry does not apply here: the
      // #914 start-failure path is about the gate tools, and re-deriving a
      // sprint command under another dialect would need its own design.
      const command = buildSprintCommand(args.subcommand, args, dialect)
      const output = await runXpGate(shell, exec.signal, command, cwd, DEFAULT_TIMEOUT_MS)
      claimSprintOwnerAfterInit(args.dir, cwd, exec.agent?.id)
      return output
    },
  })
}

/**
 * #994/#1195: after a successful sprint subcommand, record THIS session as the
 * sprint's owner so the guard only jails this session — an unrelated session
 * sharing the directory must not be blocked. Every subcommand that can write
 * state claims ownership: a `phase-transition` run from the main cwd recreates
 * `.sprint-state/` there with no owner, which locked the whole session.
 * Best-effort: no state file => no-op.
 */
function claimSprintOwnerAfterInit(
  dir: string | undefined,
  cwd: string,
  sessionId: string | symbol | number | undefined,
): void {
  if (sessionId === undefined) return
  const stateDir = dir ? resolve(cwd, dir) : cwd
  claimSprintOwner(stateDir, String(sessionId))
}

/** Plugin configuration. */
interface XpGatePluginConfig {
  /** Save-time principles check: auto = source files, once each; off = no hook. */
  readonly principlesCheck: "auto" | "off"
  /** Sprint write guard: auto = deny until APPROVED; off = no hook. */
  readonly delphiGuard: "auto" | "off"
  /** Delphi seats edited on the Plugins page; empty means "use .delphi-config.json". */
  readonly delphi: DelphiSettingsLayer | undefined
}

/**
 * One Delphi seat, as the settings page stores it.
 *
 * `model` is a free string rather than an enum: the catalog the page offers comes
 * from the Host's configured providers, which this schema cannot enumerate, and a
 * model id that is not in the catalog yet must still be accepted so an operator can
 * pin a gateway alias. The invariants that matter are checked by
 * `seatsFromSettings` on every run, not by the schema.
 */
const DelphiSeatSchema = z.object({
  role: z.string().default(""),
  provider: z
    .string()
    .default("")
    .description("Provider name from the delphi providers map; empty uses the legacy baseUrl/apiKey."),
  model: z.string().default("").description("Model id sent to the gateway, e.g. g-glm-5.3-flash."),
  maxTokens: z.number().min(0).description("Per-seat token budget; raise it for reasoning models."),
})

/** One named provider connection used by one or more seats. */
const DelphiProviderSchema = z.object({
  baseUrl: z.string().default("").description("OpenAI-compatible gateway for this provider, e.g. https://host/gpt-proxy."),
  apiKey: z
    .string()
    .default("")
    .description("Credential reference such as ${WHALECLOUD_API_KEY}; never a literal key."),
})

/**
 * Read-only active-model snapshot for the settings page.
 *
 * The browser bundle has no Host tool channel, so the page can only show what the
 * settings document carries. This field is NOT operator input: the Host fills it
 * at apply time from the source that will actually win (the `delphi` seats in this
 * config, else `.delphi-config.json`), and the page renders it read-only. It has no
 * default and is never written by the form, so a save cannot forge it.
 */
const DelphiActiveSchema = z.object({
  source: z.string().default(""),
  seats: z
    .array(z.object({ role: z.string().default(""), model: z.string().default(""), provider: z.string().default("") }))
    .default([]),
})

/**
 * Runtime schema for the keys above.
 *
 * Exported as a schema, not just a type: DSH validates against it and surfaces the
 * keys in the profile schema, so a user can discover and set them. A bare interface
 * is invisible to the harness.
 *
 * The `delphi` block is `.volatile()`: the settings page edits it live, and DSH
 * refuses to write a path that is not beneath a volatile node. The two hook
 * switches stay ordinary fields — they are read at mount and remounting a hook is
 * what "off" is supposed to require.
 */
export const Config = z.object({
  principlesCheck: z
    .union([z.const("auto"), z.const("off")])
    .default("auto")
    .description(
      "Save-time principles check: auto = on for source files, once per file; off = do not register the hook.",
    ),
  delphiGuard: z
    .union([z.const("auto"), z.const("off")])
    .default("auto")
    .description(
      "Sprint write guard: auto = deny edits until delphi-review is APPROVED; off = do not register the hook.",
    ),
  delphi: z
    .object({
      baseUrl: z.string().default("").description("OpenAI-compatible gateway, e.g. https://host/gpt-proxy."),
      apiKey: z
        .string()
        .default("")
        .description("Legacy shared credential reference used by seats with no provider."),
      providers: z
        .dict(DelphiProviderSchema)
        .default({})
        .description("Named gateways and credential references, one per provider the seats may use."),
      seats: z.array(DelphiSeatSchema).default([]).description("The three Delphi reviewers."),
      thresholdPercent: z
        .number()
        .min(90)
        .max(100)
        .description("Approval bar, 90-100; with 3 seats 90 means 3/3 approvals."),
      maxRounds: z.number().min(1).max(MAX_DELPHI_ROUNDS).description("Round cap before the review reports NO CONSENSUS."),
      active: DelphiActiveSchema
        .default({ source: "", seats: [] })
        .description(
          "Read-only snapshot of the Delphi seats actually in effect right now (settings when set, else .delphi-config.json). Filled by the Host; the page renders it and never writes it.",
        ),
    })
    .volatile()
    .description(
      "Delphi seats edited on the Plugins page. Leave seats empty to use .delphi-config.json.",
    ),
})

/**
 * #978: read-only Delphi status tool. Reports the effective seats/config source
 * and the last review evidence; secrets redacted, routing marked unverified.
 */
function delphiStatusTool(getSettings: () => DelphiSettingsLayer | undefined) {
  return defineTool({
    name: "delphi-status",
    description:
      "Show the current Delphi reviewer seats, config source, round/verdict status and gateway-observed routing. Never prints secrets or full review input; unresolved routing is marked unverified.",
    parameters: {
      cwd: { type: "string", description: "Project root (defaults to the session cwd)." },
    },
    output: { schema: { type: "string" }, render: renderText },
    async execute(args, exec) {
      const root = args.cwd ?? exec.agent?.session?.header?.cwd ?? process.cwd()
      const fromSettings = seatsFromSettings(getSettings())
      let input: DelphiStatusInput;
      if (fromSettings) {
        input = {
          configSource: "settings",
          seats: fromSettings.seats.map((s) => ({ role: s.role, model: s.model, maxTokens: s.maxTokens })),
          apiKey: fromSettings.apiKeyExpression,
          thresholdPercent: fromSettings.thresholdPercent,
          maxRounds: fromSettings.maxRounds,
        };
      } else {
        try {
          const cfg = loadDelphiConfig(root)
          input = {
            configSource: "file",
            activeProfile: cfg.provider,
            seats: cfg.seats.map((s) => ({ role: s.role, model: s.model })),
            apiKey: cfg.apiKey,
            thresholdPercent: cfg.thresholdPercent,
            maxRounds: cfg.maxRounds,
            provider: cfg.provider,
          };
        } catch (error) {
          input = { configSource: "none", seats: [] };
          return formatDelphiStatus(buildDelphiStatus(input)) + `\nConfig: ${(error as Error).message}`;
        }
      }
      const evidencePath = join(root, EVIDENCE_FILE)
      if (existsSync(evidencePath)) {
        try {
          input = { ...input, evidence: JSON.parse(await readFile(evidencePath, "utf8")) };
        } catch {
          // Unreadable evidence stays absent — never shown as passed.
        }
      }
      return formatDelphiStatus(buildDelphiStatus(input));
    },
  })
}

/** Render a status snapshot as bounded, secret-free text. */
function formatDelphiStatus(status: ReturnType<typeof buildDelphiStatus>): string {
  const lines = [
    `Delphi status — config source: ${status.configSource}, active profile: ${status.activeProfile}`,
    `  seats (${status.seats.length}):`,
    ...status.seats.map((s) =>
      `    ${s.role}: requested=${s.requestedModel || "(none)"}, resolved=${s.resolvedModel} (${s.resolvedVerified ? "gateway-verified" : "unverified"}), status=${s.status}`),
    `  threshold: ${status.thresholdPercent ?? "?"}% / max rounds: ${status.maxRounds ?? "?"}`,
    status.evidence
      ? `  last review: verdict=${status.evidence.verdict}, ratio=${status.evidence.consensusRatio ?? "?"}, commit=${status.evidence.commit || "?"}`
      : "  last review: none",
  ];
  if (status.warnings.length) {
    lines.push("  warnings:");
    for (const w of status.warnings) lines.push(`    - ${w}`);
  }
  return lines.join("\n");
}

/** The `delphi` block as plain data: a schemastery VOLATILE reference at runtime. */
function unwrapDelphi(value: unknown): DelphiSettingsLayer | undefined {
  const d = value as { get?: () => DelphiSettingsLayer } | undefined
  return typeof d?.get === "function" ? d.get() : (value as DelphiSettingsLayer | undefined)
}

/**
 * The project root whose `.delphi-config.json` the page should describe: the
 * newest session's cwd (`list()` is oldest-first), the settings doc being global.
 */
function activeSnapshotCwd(ctx: Context): string {
  try {
    type Listed = Array<{ header?: { cwd?: string } }>
    const sessions = ctx.get?.("sessions") as { list?: () => Listed } | undefined
    const listed: Listed = sessions?.list?.() ?? []
    for (let i = listed.length - 1; i >= 0; i--) {
      const cwd = listed[i]?.header?.cwd
      if (typeof cwd === "string" && cwd.length > 0) return cwd
    }
  } catch {
    // A host without the session service cannot name a project.
  }
  // No session: return "" — NOT process.cwd(): the web process starts in home,
  // where a stray endpoint-only .delphi-config would be the active file.
  return ""
}

/** Write the active snapshot into the volatile `delphi` block (a frozen ref). */
function writeActiveSnapshot(delphi: unknown, snapshot: unknown): void {
  const ref = delphi as { get?: () => Record<string, unknown> } & Record<symbol, unknown>
  const writeSymbol =
    ref !== null && typeof ref === "object"
      ? Object.getOwnPropertySymbols(ref).find((s) => String(s).includes("volatile.write"))
      : undefined
  const next = { ...(typeof ref.get === "function" ? ref.get() : {}), active: snapshot }
  if (writeSymbol !== undefined && typeof ref[writeSymbol] === "function") {
    ;(ref[writeSymbol] as (value: unknown) => void)(next)
    return
  }
  // Say so instead of silently showing "not set" (review ARCH-2).
  console.warn("[xp-gate] delphi.active snapshot not written: no volatile write symbol.")
  Object.assign(ref as Record<string, unknown>, { active: snapshot })
}

/** Fill the read-only `active` snapshot from whichever source wins. */
function refreshActiveModels(ctx: Context, config: unknown): void {
  const cfg = config as XpGatePluginConfig
  if (typeof cfg !== "object" || cfg === null) return
  const cwd = activeSnapshotCwd(ctx)

  const mapSeats = (seats: ReadonlyArray<{ role: string; model: string; provider?: string }>) =>
    seats.map((s) => ({ role: s.role, model: s.model, provider: s.provider ?? "" }))
  let snapshot: { source: string; seats: Array<{ role: string; model: string; provider: string }> }

  try {
    const fromSettings = seatsFromSettings(unwrapDelphi(cfg.delphi))
    snapshot = fromSettings
      ? { source: "settings", seats: mapSeats(fromSettings.seats) }
      : cwd === "" ? { source: "none", seats: [] } : { source: "file", seats: mapSeats(loadDelphiConfig(cwd).seats) }
  } catch {
    snapshot = { source: "none", seats: [] }
  }
  let wrote = false
  try {
    const d = cfg.delphi
    if (d !== undefined && d !== null) { writeActiveSnapshot(d, snapshot); wrote = true }
  } catch {
    console.warn("[xp-gate] delphi.active not written: the config rejected the write.")
  }
  if (!wrote) return // announce only after a successful write
  try {
    const emitter = ctx as unknown as { emit?: (name: string, ...args: unknown[]) => void }
    emitter.emit?.("settings/document-updated", "tool-xp-gate", Date.now())
  } catch {
    console.warn("[xp-gate] delphi.active refresh event not emitted: the page keeps its snapshot.")
  }
}

export function apply(ctx: Context, config: unknown = {}): void {
  const cfg = config as Partial<XpGatePluginConfig>
  const shell = ctx.shell
  // The EXECUTOR decides the dialect, not the platform (#669). "win32 implies
  // PowerShell" stopped being true once Windows could mount a Git Bash executor:
  // a PowerShell command string handed to bash exits 127 on a line that does not
  // parse, so every gate was reported as failed. Falls back to the platform
  // default when the executor does not reveal itself.
  const dialect = detectDialectForShell(shell)
  // ctx.credentials is optional: outside DSH there is no store, and the resolver
  // then reads the process environment directly. Inside DSH this is what makes
  // delphi-review work on a machine whose key lives in the credential store rather
  // than in the host process's inherited environment.
  //
  // Read via ctx.get() rather than a bare ctx.credentials (#721): Cordis's context
  // proxy throws "cannot get property ... without inject" on any property that is
  // neither a declared service nor in this plugin's inject list. "credentials" is
  // deliberately NOT in inject — adding it would stop the plugin from loading on a
  // host without the service, discarding the process.env fallback below. ctx.get()
  // is the inject-free read and returns undefined when the host provides none.
  // #989: resolve the service lazily rather than capturing ctx.get() at apply
  // time. In DSH 0.3 the credentials service can register after apply(); a
  // captured undefined would lock the resolver to process.env for the whole
  // process, which is the reported "key set in store but delphi-review says
  // missing" symptom. The thunk is re-evaluated on every key lookup.
  const resolveApiKey = createCredentialResolver(() => ctx.get?.("credentials"), process.env)
  ctx.tools.register(gateCheckTool(shell, dialect))
  ctx.tools.register(gatePrinciplesTool(shell, dialect))
  ctx.tools.register(gateArchTool(shell, dialect))
  ctx.tools.register(delphiReviewTool(resolveApiKey, () => unwrapDelphi(cfg.delphi)))
  ctx.tools.register(delphiStatusTool(() => unwrapDelphi(cfg.delphi)))
  ctx.tools.register(sprintTool(shell, dialect))

  // Publishing the 12 bundled skills is what makes them visible to the model.
  // They ship in the tarball either way, but without a provider no discovery
  // root points at the plugin directory and the model never sees them — the v1
  // bug this provider exists to fix.
  ctx.skills.registerProvider(() => createSkillProvider(bundledSkillsRoot()))

  registerHooks(ctx, shell, dialect, cfg)
  refreshActiveModels(ctx, config)
  registerActiveModelListeners(ctx, config)
}

/** Recompute the active-model snapshot on session and volatile-config changes. */
function registerActiveModelListeners(ctx: Context, config: unknown): void {
  if (typeof ctx.on !== "function") return
  let refreshing = false
  const refresh = (): void => {
    if (refreshing) return
    refreshing = true
    refreshActiveModels(ctx, config)
    refreshing = false
  }
  // The write above re-emits loader/volatile-update only when the value
  // CHANGED (the loader deep-compares before emitting), so the echo cannot
  // loop: the second refresh computes the identical snapshot and stops.
  // A save replaces the whole volatile block, so `active` vanishes: recompute
  // on the update instead of letting a settings file forge it (SEC-01).
  const on = ctx.on as (name: string, fn: () => void) => unknown
  const offs = [
    ctx.on("session/created", refresh),
    ctx.on("session/disposed", refresh),
    on("loader/volatile-update", refresh),
  ]
  try {
    const effect = (ctx as { effect?: (fn: () => () => void, label?: string) => unknown }).effect
    if (typeof effect !== "function") return
    effect.call(ctx, () => () => {
      for (const off of offs) if (typeof off === "function") off()
    }, "xp-gate: active-model snapshot listeners")
  } catch {
    // A context proxy without `effect` (a minimal harness) still has the
    // fiber-bound `ctx.on` disposers.
  }
}

/**
 * Attach the advisory principles result to an accepted tool result.
 *
 * Best effort by contract: a throwing post-execute fails the tool call, which is a
 * much worse outcome than skipping one advisory check, so nothing here propagates.
 */
async function enrichWithPrinciples(
  shell: Context["shell"],
  dialect: ShellDialect,
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
  next: () => Promise<PostToolDecision>,
): Promise<PostToolDecision> {
  try {
    const note = await principlesNote(shell, dialect, exec, result)
    if (note === undefined) return next()
    const accepted = await next()
    if (accepted.kind !== "accept" || accepted.value !== undefined) return accepted
    // Appended to the tool's own output rather than as a separate message: the model
    // reads it immediately, with no dependency on message identity.
    return {
      ...accepted,
      content: [...(accepted.content ?? []), { type: "text" as const, text: note }],
    }
  } catch {
    return next()
  }
}

/**
 * Register the pre/post-execute hooks.
 *
 * Both default to on and are individually switchable, because each is a policy a
 * repository may reasonably reject: the guard blocks writes, and the save check
 * costs a subprocess per file.
 */
function registerHooks(
  ctx: Context,
  shell: Context["shell"],
  dialect: ShellDialect,
  cfg: Partial<XpGatePluginConfig>,
): void {
  if (cfg.delphiGuard !== "off") {
    ctx.on("tools/pre-execute", async (exec, next) => {
      const cwd = sessionCwd(exec) ?? process.cwd()
      // The file decides which worktree is judged when the call names one: sprints
      // run in separate worktrees with their own `.sprint-state`, so judging by the
      // session cwd alone let one sprint block another (and let one APPROVED verdict
      // authorise writes anywhere). See guardRoot in hooks.ts.
      const target = { path: writtenPath(exec.arguments) }
      const sessionId = exec.agent?.id
      // Deny before dispatch so the edit never reaches the filesystem.
      return delphiGuardDecision(cwd, exec.name, target, sessionId === undefined ? undefined : String(sessionId)) ?? next()
    })
  }
  if (cfg.principlesCheck !== "off") {
    ctx.on("tools/post-execute", (exec, result, next) =>
      enrichWithPrinciples(shell, dialect, exec, result, next),
    )
  }
}

/** The session cwd, if the execution carries one. */
function sessionCwd(exec: { agent?: { session?: { header?: { cwd?: string } } } }): string | undefined {
  return exec.agent?.session?.header?.cwd
}

/**
 * Advisory principles result for a just-written file, or undefined to stay silent.
 *
 * Cost is the whole design here. `xp-gate principles` is a Node CLI with a
 * 200-400ms cold start, and an editing session makes dozens of edits, so two
 * filters cut nearly all of the calls:
 *
 *  - extension allowlist: the engine covers source files, not .md/.json/.yaml,
 *    which are a large share of the edits in repositories that use xp-gate
 *  - per-process dedupe: the model often edits the same file ten times in a row, and
 *    those later edits are it fixing what the first check reported
 *
 * Anything unexpected returns undefined. Blocking the tool call to report an
 * advisory violation would be far worse than missing the report.
 */
async function principlesNote(
  shell: Context["shell"],
  dialect: ShellDialect,
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
): Promise<string | undefined> {
  if (!isEditTool(exec.name) || result.isError) return undefined
  const path = writtenPath(exec.arguments)
  if (path === undefined || !isCheckablePath(path)) return undefined

  const cwd = sessionCwd(exec) ?? process.cwd()
  const absolute = resolveTarget(path, cwd)
  if (checkedThisSession.has(absolute)) return undefined
  checkedThisSession.add(absolute)

  try {
    // No caller signal reaches a post-execute hook; the hook's own ceiling is enough,
    // and it is the shell that enforces it.
    const report = await runXpGate(
      shell,
      AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      { subcommand: "principles", target: absolute, dialect },
      cwd,
      DEFAULT_TIMEOUT_MS,
    )
    return `[XP-Gate] principles for ${path}:\n${report}`
  } catch {
    return undefined
  }
}

/**
 * The file a write/edit touched.
 *
 * Both shapes appear across DSH's file tools, so both are read rather than assuming
 * one: `file_path` from the fs tools, `path` from str-replace-editor.
 */
function writtenPath(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined
  const record = args as { file_path?: unknown; path?: unknown }
  const candidate = record.file_path ?? record.path
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined
}
