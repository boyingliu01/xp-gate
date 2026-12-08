/**
 * @test REQ-914 A gate tool whose command never starts must never report PASS.
 * @intent #669 fixed the exit-code chain by appending `; exit $__rc` to the
 *         command. On Windows the PowerShell branch appends
 *
 *             ; $__rc=$LASTEXITCODE; Write-Output "[XP-Gate] exit:$__rc"; exit $__rc
 *
 *         When the process CANNOT BE STARTED, PowerShell leaves `$LASTEXITCODE`
 *         at `$null`. `exit $null` is a SUCCESSFUL exit, so the outer status is
 *         0, the marker prints as the empty string `[XP-Gate] exit:`, and
 *         `classifyGateRun` saw `exitCode === 0` with non-empty stdout — the
 *         refusal message — and returned PASS.
 *
 *         The measured reproduction (issue #914) is exactly that:
 *
 *             [XP-Gate] PASS
 *             [XP-Gate] exit:
 *             [stderr] ResourceUnavailable: ... 拒绝访问。
 *
 *         Three defects, each sufficient on its own, and each fixed here:
 *
 *           1. `command.ts` — `$null` becomes 0. It must become 126, the POSIX
 *              code for "found but could not execute", which is what actually
 *              happened.
 *           2. `gate-runner.ts` — the marker backstop only fired when a marker
 *              was PRESENT and disagreed. A run that never reached the suffix
 *              has no marker, and that case was skipped silently: the backstop
 *              built to catch a lost exit code did nothing when the exit code
 *              was lost.
 *           3. `dialect.ts` — the shell object DSH passes exposes none of
 *              `shellDialect`, `dialect` or `bashPath`, so the structural probe
 *              returns "powershell" on a host whose executor is Git Bash. The
 *              fix is to notice a failure that only a wrong dialect explains
 *              (`ResourceUnavailable`, 126, 127) and answer it once with the
 *              other dialect, announcing the switch.
 *
 *         Every AC below is a wrong-verdict case, so none of them may be
 *         satisfied by making the tool quieter.
 * @covers AC-914-01, AC-914-02, AC-914-03, AC-914-04
 */
import { describe, it, expect } from "vitest"

import { buildCommand } from "./command.js"
import { classifyGateRun } from "./gate-runner.js"
import type { ShellRunResult } from "@deepseek-ai/dsh-shell"
import { detectDialectForShell, shouldRetryWithOtherDialect } from "./dialect.js"

/** A ShellRunResult with only the fields the classification reads. */
function shellResult(overrides: Partial<ShellRunResult>): ShellRunResult {
  const base: ShellRunResult = {
    exitCode: 0,
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
    timedOut: false,
    timeoutMs: 1000,
    signal: null,
    aborted: false,
  }
  return { ...base, ...overrides }
}

describe("#914 a command that never started is not a pass", () => {
  it("AC-914-01: the PowerShell suffix turns a null status into 126, not 0", () => {
    const cmd = buildCommand({ subcommand: "check", target: "/tmp/x", dialect: "powershell" })

    // `exit $null` is what made a refused start look like success. The exit with
    // the (now non-null) status stays -- it is how the status reaches the
    // harness -- but the null branch must have been replaced first.
    expect(cmd).toContain("$null")
    expect(cmd).toContain("126")
    expect(cmd).toMatch(/\$__rc = if \(\$null -eq \$LASTEXITCODE\)/)
  })

  it("AC-914-01b: the POSIX suffix is unchanged", () => {
    // The reverse judgement: the POSIX branch never had this defect, and
    // rewriting it would trade one regression for another.
    const cmd = buildCommand({ subcommand: "check", target: "/tmp/x", dialect: "posix" })
    expect(cmd).toContain("__rc=$?")
    expect(cmd).toContain("exit $__rc")
    expect(cmd).not.toContain("126")
  })

  it("AC-914-02: a run that never reached its marker suffix has no verdict", () => {
    // The harness did not hand back a marker AT ALL -- the run ended before the
    // command suffix could write one. Measured shape: a killed or truncated
    // pipeline, or an executor that swallows the tail.
    //
    // No marker means "did not run to its end", which is the same statement as
    // `timedOut` and must not be a pass. The exit code is deliberately NON-ZERO
    // here: with exit 0 the old code would have reached "PASS with output"
    // anyway, so a zero would pass this AC for the wrong reason.
    const verdict = classifyGateRun(
      shellResult({
        exitCode: 126,
        stdout: { text: "ResourceUnavailable: 程序'xp-gate'运行失败：拒绝访问。", truncated: false },
        stderr: { text: "", truncated: false },
      }),
    )

    expect(verdict).toBe("INDETERMINATE")
  })

  it("AC-914-02c: the issue's literal payload — exit 0, refusal text, empty marker — is not PASS", () => {
    // Byte-for-byte the shape #914 reported. It must not be PASS for ANY reason:
    // either the empty marker is rejected (the marker fix) or the value it
    // carried is 126 (the command fix). Both are in place; this pins the verdict
    // a user sees.
    const verdict = classifyGateRun(
      shellResult({
        exitCode: 0,
        stdout: {
          text: "[stderr] ResourceUnavailable: 程序'xp-gate'运行失败：拒绝访问。\n[XP-Gate] exit:\n",
          truncated: false,
        },
      }),
    )

    expect(verdict).not.toBe("PASS")
  })

  it("AC-914-02b: an exit 0 run that DID print its marker is still PASS", () => {
    // Reverse judgement: the backstop must not swallow a healthy run.
    const verdict = classifyGateRun(
      shellResult({
        exitCode: 0,
        stdout: { text: "\x1b[32mAll gates passed\x1b[0m\n[XP-Gate] exit:0\n", truncated: false },
      }),
    )

    expect(verdict).toBe("PASS")
  })

  it("AC-914-03: the dialect probe still falls back to powershell on win32", () => {
    // The structural probe cannot be REPLACED -- without a bashPath there is no
    // evidence, and guessing posix would break hosts that really are PowerShell.
    expect(detectDialectForShell({}, "win32")).toBe("powershell")
    expect(detectDialectForShell({ bashPath: "/usr/bin/bash" }, "win32")).toBe("posix")
  })

  it("AC-914-04: a start failure with the wrong dialect is retried once, the other way", () => {
    // ResourceUnavailable: the process could not be created at all. On a host
    // whose executor is bash but whose shell object says nothing, this is the
    // only evidence that the dialect was wrong.
    expect(
      shouldRetryWithOtherDialect({
        exitCode: 1,
        stderr: "ResourceUnavailable: 程序'xp-gate'运行失败：拒绝访问。",
      }),
    ).toBe(true)

    // The POSIX codes for "found but cannot execute" / "not found".
    expect(shouldRetryWithOtherDialect({ exitCode: 126, stderr: "" })).toBe(true)
    expect(shouldRetryWithOtherDialect({ exitCode: 127, stderr: "" })).toBe(true)
  })

  it("AC-914-04b: an ordinary gate failure is NOT retried", () => {
    // Reverse judgement: retrying every nonzero would double the cost of every
    // real failure and hide the first result.
    expect(shouldRetryWithOtherDialect({ exitCode: 1, stderr: "❌ BLOCKED - 3 violations" })).toBe(false)
    expect(shouldRetryWithOtherDialect({ exitCode: 0, stderr: "" })).toBe(false)
  })
})
