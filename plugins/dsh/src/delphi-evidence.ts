/**
 * Disproval evidence for a finding: what the SYSTEM observed, never a conclusion.
 *
 * A reviewer disproving its own finding is the one place this mechanism could be
 * turned into a rubber stamp, so free text is not representable here at all.
 * Each kind names the observation the runner must supply (`actualExit`,
 * `actualText`, `symbolFound`), and `validateEvidence` reads only that -- the
 * orchestrator supplies the command or the path, never the verdict.
 *
 * @test REQ-DSH-016
 * @intent 证伪必须由系统实测支撑，不接受"我测过了"式的自由文本，
 *         否则编排者可以给自己放行。
 * @covers AC-DSH-016-03
 */

/** Result of validating a piece of evidence. */
export interface EvidenceVerdict {
  readonly ok: boolean
  readonly reason: string
}

/**
 * Proof that a finding is settled, as one of three system-verified kinds.
 *
 * Free text is deliberately NOT representable: accepting prose is what lets a
 * reviewer approve its own material. Every kind carries what the SYSTEM observed,
 * because the orchestrator supplies the command/path, never the conclusion.
 */
export type FindingEvidence =
  | {
      readonly kind: "command"
      readonly command: string
      readonly expectExit: number
      /** Exit code the system actually observed, or null when it timed out. */
      readonly actualExit?: number
      readonly timedOut?: boolean
      readonly output?: string
    }
  | {
      readonly kind: "file"
      readonly path: string
      readonly lineRange: readonly [number, number]
      readonly expectPattern: string
      /** Text the system actually read from that range. */
      readonly actualText?: string
    }
  | {
      readonly kind: "commit"
      readonly commit: string
      readonly path: string
      readonly symbol: string
      /** Whether the system found the symbol in that path at that commit. */
      readonly symbolFound?: boolean
    }

/**
 * Validate one piece of disproval evidence.
 *
 * Every branch reads what the SYSTEM observed (`actualExit`, `actualText`,
 * `symbolFound`), never a conclusion the caller wrote down. A timeout is "not
 * executed", which is not the same as "disproved" -- the same rule every gate in
 * this repo follows: "not checked" must never score as "passed".
 */
export function validateEvidence(evidence: unknown): EvidenceVerdict {
  if (typeof evidence !== "object" || evidence === null) {
    return { ok: false, reason: "evidence must be a structured object, not free text" }
  }
  return validatorFor(evidence)(evidence as never)
}

/** Read the `kind` discriminator without trusting the rest of the object. */
function kindOf(evidence: unknown): unknown {
  return typeof evidence === "object" && evidence !== null ? (evidence as { kind?: unknown }).kind : undefined
}

/**
 * The per-kind validator, or a stand-in that always refuses.
 *
 * Looking the validator up in one table keeps `validateEvidence` at a single
 * branch: three `if kind === ...` checks in a row is the shape that grows a
 * fourth one silently.
 */
function validatorFor(evidence: unknown): (e: never) => EvidenceVerdict {
  const validators = VALIDATORS as Readonly<Record<string, (e: never) => EvidenceVerdict>>
  return validators[String(kindOf(evidence))] ?? refuseUnknown
}

/** Used both as "unknown kind" and as the marker for "no validator found". */
function refuseUnknown(evidence: never): EvidenceVerdict {
  const kind = kindOf(evidence)
  return { ok: false, reason: `unknown evidence kind ${String(kind)}` }
}

interface CommandEvidence {
  readonly command?: string
  readonly expectExit?: number
  readonly actualExit?: number
  readonly timedOut?: boolean
}

interface FileEvidence {
  readonly expectPattern?: string
  readonly actualText?: string
}

interface CommitEvidence {
  readonly symbol?: string
  readonly symbolFound?: boolean
}

/** One rule: when it fires, and what it says. */
type Rule = (e: never) => EvidenceVerdict | null

/** First failing rule wins; no rule firing means the evidence holds. */
function firstFailure(rules: readonly Rule[], evidence: never): EvidenceVerdict | null {
  return rules.map((rule) => rule(evidence)).find((v) => v !== null) ?? null
}

/** A non-empty string check, as a reusable rule. */
function requireString(value: unknown, field: string): EvidenceVerdict | null {
  if (typeof value === "string" && value.trim() !== "") return null
  return { ok: false, reason: `${field} must be a non-empty string` }
}

const COMMAND_RULES: readonly Rule[] = [
  (e: CommandEvidence) => requireString(e.command, "command"),
  (e: CommandEvidence) =>
    e.timedOut === true
      ? { ok: false, reason: "command timed out: it was not executed to completion, so nothing was disproved" }
      : null,
  (e: CommandEvidence) =>
    Number.isInteger(e.actualExit) && Number.isInteger(e.expectExit)
      ? null
      : { ok: false, reason: "exit codes must be integers: the system recorded no usable exit code" },
  (e: CommandEvidence) =>
    e.actualExit === e.expectExit
      ? null
      : { ok: false, reason: `exit ${String(e.actualExit)} did not match the expected ${String(e.expectExit)}` },
]

const COMMIT_RULES: readonly Rule[] = [
  (e: CommitEvidence) => requireString(e.symbol, "symbol"),
  (e: CommitEvidence) =>
    e.symbolFound === true ? null : { ok: false, reason: "the symbol was not found at that path in that commit" },
]

/** Parse the pattern once; null means it is not a usable regular expression. */
function compilePattern(pattern: unknown): RegExp | null {
  if (typeof pattern !== "string" || pattern === "") return null
  try {
    return new RegExp(pattern)
  } catch {
    return null
  }
}

/** The compiled pattern and the text read, or the reason one of them is unusable. */
function fileEvidenceOf(e: FileEvidence): { re: RegExp; text: string } | EvidenceVerdict {
  const re = compilePattern(e.expectPattern)
  if (re === null) return { ok: false, reason: "expectPattern must be a valid non-empty regular expression" }
  if (typeof e.actualText !== "string") {
    return { ok: false, reason: "the system read no text from the cited range" }
  }
  return { re, text: e.actualText }
}

const FILE_RULES: readonly Rule[] = [
  (e: FileEvidence) => {
    const prepared = fileEvidenceOf(e)
    if ("ok" in prepared) return prepared
    if (prepared.re.test(prepared.text)) return null
    return { ok: false, reason: "the cited code does not contain the expected pattern" }
  },
]

/** Run a rule table and turn "no rule fired" into a pass. */
function runRules(rules: readonly Rule[], evidence: never, okReason: string): EvidenceVerdict {
  return firstFailure(rules, evidence) ?? { ok: true, reason: okReason }
}

/** A command disproves only when the system ran it and got the expected code. */
function validateCommand(e: CommandEvidence): EvidenceVerdict {
  return runRules(COMMAND_RULES, e as never, "command exited as expected")
}

/** A file excerpt disproves only when the system found the expected pattern in it. */
function validateFile(e: FileEvidence): EvidenceVerdict {
  return runRules(FILE_RULES, e as never, "the cited code matches the expected pattern")
}

/** A commit assertion disproves only when the system found the symbol there. */
function validateCommit(e: CommitEvidence): EvidenceVerdict {
  return runRules(COMMIT_RULES, e as never, "the symbol exists at the cited commit")
}

/** Kind name -> validator. One row per representable evidence shape. */
const VALIDATORS = {
  command: validateCommand,
  file: validateFile,
  commit: validateCommit,
} as const
