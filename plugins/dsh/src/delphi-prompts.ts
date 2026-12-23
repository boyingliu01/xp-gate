/**
 * Shared Delphi role and mode prompt data for the DSH plugin.
 *
 * The canonical prose lives in `skills/delphi-review/references/prompts.json`, a
 * file both the npm package and the DSH plugin package ship. Loading it here
 * keeps the DSH tool on the same review contract as the CLI runner instead of
 * asking every seat only "You are the X expert".
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export type ReviewMode = "design" | "requirements" | "code-walkthrough"

export const REVIEW_MODES: readonly ReviewMode[] = [
  "design",
  "requirements",
  "code-walkthrough",
]

export const EXPERT_ROLES = ["architecture", "technical", "security"] as const

interface PromptData {
  readonly roles: Readonly<Record<string, string>>
  readonly cliOutput: Readonly<Record<string, string>>
  readonly modes: Readonly<Record<string, string>>
  readonly repoToolGuidance: string
  readonly wantsTools: Readonly<Record<string, boolean>>
}

/** Find the shared prompt data in a built plugin or in the source checkout. */
function promptDataPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, "..", "skills", "delphi-review", "references", "prompts.json"),
    join(here, "..", "..", "..", "skills", "delphi-review", "references", "prompts.json"),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    throw new Error(`delphi prompt data not found (looked in ${candidates.join(", ")})`)
  }
  return found
}

let promptCache: PromptData | null = null

/** Load the shared data lazily so a missing file is a clear review error, not a plugin-load crash. */
function promptData(): PromptData {
  if (promptCache) return promptCache
  try {
    promptCache = JSON.parse(readFileSync(promptDataPath(), "utf8")) as PromptData
    return promptCache
  } catch (error) {
    throw new Error(`delphi prompt data unavailable: ${(error as Error).message}`)
  }
}

/** The role criteria for a seat, falling back to architecture for legacy ids. */
export function rolePrompt(role: string): string {
  const data = promptData()
  return data.roles[role] ?? data.roles.architecture ?? ""
}

/** Whether a review mode is one the prompts recognise. */
export function isReviewMode(value: unknown): value is ReviewMode {
  return typeof value === "string" && (REVIEW_MODES as readonly string[]).includes(value)
}

/**
 * The complete system prompt for one seat in one mode.
 *
 * DSH keeps its verdict format in the user message (markdown table); the CLI's
 * JSON output requirement is appended only there, by `scripts/delphi-prompts.cjs`.
 */
export function systemPromptFor(role: string, mode: ReviewMode, includeTools = true): string {
  const data = promptData()
  const focus = data.modes[mode] ?? ""
  const tools = includeTools && data.wantsTools[mode] !== false ? data.repoToolGuidance : ""
  return `${rolePrompt(role)}${focus}${tools}`
}
