import { TOOL_ABORTED } from "@deepseek-ai/dsh-tools"
import { HarnessError } from "@deepseek-ai/dsh-llm"
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from "@deepseek-ai/dsh-shell"

import { buildCommand, type BuildCommandOptions } from "./command.js"
import { shouldRetryWithOtherDialect, type ShellDialect } from "./dialect.js"

/**
 * Structural view of `ctx.shell` so the runner is testable with a fake shell
 * without importing the abstract `ShellExecutor` service.
 *
 * The shape tracks the 0.2.0-rc.2 seam: `execute()` returns a handle whose
 * `result()` settles into the run result. Earlier 0.1.x exposed a single `run()`,
 * which is why a stale devDependency made this compile while the real runtime
 * had already moved on.
 */
export interface XpGateShell {
  resolve(request: ShellExecRequest): ShellExecSpec
  execute(spec: ShellExecSpec): Promise<{ result(): Promise<ShellRunResult> }>
}

/** The three verdicts a gate run can produce. There is deliberately no fourth. */
export type GateVerdict = "PASS" | "GATE FAILED" | "INDETERMINATE"

/**
 * Classify a completed shell run.
 *
 * The order below is load-bearing and must not be rearranged:
 *
 *   1. timeout / truncation  -> INDETERMINATE (a killed or clipped run yields no verdict)
 *   2. exit 0 with no stdout -> INDETERMINATE (the command succeeded but said nothing)
 *   3. exit 0 with stdout    -> PASS
 *   4. otherwise             -> GATE FAILED  (nonzero with output) or INDETERMINATE (silent)
 *
 * Step 1 must precede step 3: a timed-out process can still report exit 0 from
 * the state it held when the deadline killed it, so testing `exitCode === 0`
 * first would render a timeout as a pass. That is the exact defect this project
 * fixed in Gate 8 and Gate 10, and the plugin must not reintroduce it.
 */
export function classifyGateRun(result: ShellRunResult): GateVerdict {
  const stdout = result.stdout.text.trim()

  if (result.timedOut) return "INDETERMINATE"
  if (result.stdout.truncated) return "INDETERMINATE"

  // Cross-check the reported exit code against the marker our own command
  // suffix wrote into stdout (#669).
  //
  // The exit code travels a fragile chain: shell -> harness -> classify. The
  // marker is the same fact recorded twice by independent paths, so a
  // disagreement means one of them was mangled, and a run whose outcome cannot
  // be established must not be reported as a pass. This is the backstop for the
  // case where the exit code is lost outside our control -- the suffix fix makes
  // the two agree, but only an explicit check proves they do.
  //
  // #914: the marker is MANDATORY, not merely a cross-check. The old condition
  // only fired when a marker was present AND disagreed, so a run that never
  // reached the suffix -- which is precisely how an exit code gets lost -- fell
  // through to the exitCode test. The backstop built to catch a lost exit code
  // did nothing when the exit code was lost.
  //
  // No marker means the command did not run to its end. That is "no verdict",
  // never a pass: it is the same rule as `result.timedOut` above.
  const marker = parseExitMarker(stdout)
  if (marker === null) return "INDETERMINATE"
  if (result.exitCode !== null && marker !== result.exitCode) return "INDETERMINATE"

  if (result.exitCode === 0) return stdout.length > 0 ? "PASS" : "INDETERMINATE"

  // Nonzero: a verdict exists only when the run produced something to show.
  const stderr = result.stderr.text.trim()
  return stdout.length > 0 || stderr.length > 0 ? "GATE FAILED" : "INDETERMINATE"
}

/** Read the `[XP-Gate] exit:<n>` marker the command suffix appends, if present. */
function parseExitMarker(stdout: string): number | null {
  const matches = [...stdout.matchAll(/\[XP-Gate\] exit:(-?\d+)/g)]
  if (matches.length === 0) return null
  // Take the LAST marker: a run whose output happens to contain an earlier one
  // must be judged by the status our suffix wrote at the end.
  const value = Number.parseInt(matches[matches.length - 1][1], 10)
  return Number.isNaN(value) ? null : value
}

/**
 * Remove the `[XP-Gate] exit:<n>` marker lines from stdout.
 *
 * @param stream the run's captured stdout
 * @returns the same stream with every marker line removed
 */
function stripExitMarker(stream: ShellRunResult["stdout"]): ShellRunResult["stdout"] {
  const text = stream.text.replace(/\n?\[XP-Gate\] exit:(-?\d*)[ \t]*\n?/g, "\n").replace(/\n+$/, "")
  return { ...stream, text }
}

/** Detailed diagnostics appended after the verdict line, when present. */
function renderDetails(result: ShellRunResult): string[] {
  const lines: string[] = []
  const stdout = result.stdout.text.trim()
  if (stdout.length > 0) lines.push(stdout)
  const stderr = result.stderr.text.trim()
  if (stderr.length > 0) lines.push(`[stderr] ${stderr}`)
  if (result.timedOut) lines.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.exitCode !== null && result.exitCode !== 0) lines.push(`[exit code: ${result.exitCode}]`)
  if (result.signal !== null) lines.push(`[signal: ${result.signal}]`)
  if (result.sandbox?.denied === true) {
    lines.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`)
  }
  if (result.stdout.truncated) {
    const spill = result.stdout.spillPath !== undefined ? `, full output: ${result.stdout.spillPath}` : ""
    lines.push(`[stdout truncated${spill}]`)
  }
  if (result.stderr.truncated) {
    const spill = result.stderr.spillPath !== undefined ? `, full output: ${result.stderr.spillPath}` : ""
    lines.push(`[stderr truncated${spill}]`)
  }
  return lines
}

/** Install hint appended whenever no verdict could be reached. */
const INDETERMINATE_HINT =
  "The gate produced no usable verdict. Check that the xp-gate CLI is installed " +
  "and runnable (npm i -g @boyingliu01/xp-gate), then retry."

/**
 * Render a completed shell run as model-facing text.
 *
 * Every run resolves to exactly one of three verdicts. A run that could not
 * establish a verdict says INDETERMINATE and states explicitly that it is not a
 * pass, because an empty output read as a green check is worse than no output.
 */
export function renderGateResult(result: ShellRunResult): string {
  const verdict = classifyGateRun(result)
  // #914: the `[XP-Gate] exit:N` marker is transport, not report. Classification
  // needs it; the reader does not, and printing it left a status line dangling at
  // the end of every gate body. Stripped here, after it has been used.
  const lines = renderDetails({ ...result, stdout: stripExitMarker(result.stdout) })

  if (verdict === "PASS") {
    return `[XP-Gate] PASS\n${lines.join("\n")}`
  }
  if (verdict === "GATE FAILED") {
    return `[XP-Gate] GATE FAILED\n${lines.join("\n")}`
  }
  return [`[XP-Gate] INDETERMINATE — gate produced no output; NOT a pass`, ...lines, INDETERMINATE_HINT].join(
    "\n",
  )
}

/**
 * Run an xp-gate command through the harness shell seam. Nonzero exits, timeouts,
 * and sandbox denials resolve (and render) rather than reject; only cancellation
 * (the caller's AbortSignal fired first) throws an AbortError with code ABORTED.
 */
export async function runXpGate(
  shell: XpGateShell,
  signal: AbortSignal,
  opts: BuildCommandOptions | string,
  workdir: string,
  timeoutMs: number,
): Promise<string> {
  // A pre-built string is accepted for callers with their own command builder
  // (sprint). #914's retry needs the OPTIONS, so those callers get no retry --
  // stated here rather than left as a silent difference between tools.
  if (typeof opts === "string") {
    return renderGateResult(await executeOnce(shell, { command: opts, workdir, timeoutMs, signal }))
  }

  const result = await executeOnce(shell, { command: buildCommand(opts), workdir, timeoutMs, signal })
  // #914: the structural dialect probe cannot succeed on a host whose shell
  // object exposes nothing, so a Git Bash executor was addressed as PowerShell
  // and every gate printed a bash script at a shell that could not start it.
  // A start failure is the one piece of evidence the shell object withheld:
  // retry ONCE with the other dialect rather than report the crash as a verdict
  // about the code.
  if (!shouldRetryWithOtherDialect({ exitCode: result.exitCode, stderr: result.stderr.text })) {
    return renderGateResult(result)
  }
  const from: ShellDialect = opts.dialect === "posix" ? "posix" : "powershell"
  const switched: ShellDialect = from === "posix" ? "powershell" : "posix"
  const second = await executeOnce(shell, {
    command: buildCommand({ ...opts, dialect: switched }),
    workdir,
    timeoutMs,
    signal,
  })
  return `${dialectRetryNotice(from, switched)}\n${renderGateResult(second)}`
}

/**
 * The line announcing a dialect switch.
 *
 * Separate from the decision so a user reading the output learns WHY the result
 * changed shape — a silent second attempt would look like a flaky tool.
 *
 * @param from the dialect that could not start the command
 * @param to the dialect that was tried instead
 * @returns the notice to print above the retried verdict
 */
export function dialectRetryNotice(from: ShellDialect, to: ShellDialect): string {
  return `[XP-Gate] the ${from} executor could not start the command — retried once with ${to} (#914)`
}

/**
 * Run the command once and hand back its raw result.
 *
 * Cancellation is checked here, not by the caller: a retry must not resurrect a
 * call the user has already aborted.
 *
 * @param shell the harness shell seam
 * @param req the resolved invocation
 * @returns the completed run
 */
async function executeOnce(
  shell: XpGateShell,
  req: { command: string; workdir: string; timeoutMs: number; signal: AbortSignal },
): Promise<ShellRunResult> {
  const spec = shell.resolve(req)
  const execution = await shell.execute(spec)
  const result = await execution.result()
  if (result.aborted) {
    const error = new HarnessError("tool call aborted", TOOL_ABORTED)
    error.name = "AbortError"
    throw error
  }
  return result
}

