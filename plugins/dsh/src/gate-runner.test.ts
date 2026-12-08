import { describe, it, expect } from "vitest"
import type { ShellExecRequest, ShellRunResult } from "@deepseek-ai/dsh-shell"
import { renderGateResult, runXpGate, type XpGateShell } from "./gate-runner.js"

/** A timeout distinct from the fixture default, so a passing assertion proves it was forwarded. */
const FORWARDED_TIMEOUT_MS = 5000;

/**
 * A completed run, with the marker the command suffix appends.
 *
 * #914 made the marker mandatory: absent, the run never reached the end of its
 * command and there is no verdict. Every classification fixture therefore has to
 * look like a run that finished -- a `stdout` override that drops the marker is
 * describing a crash, not a gate.
 */
function result(over: Partial<ShellRunResult> = {}): ShellRunResult {
  const exitCode = over.exitCode === undefined ? 0 : (over.exitCode as number)
  const stdout = over.stdout ?? { text: "ok", truncated: false }
  const withMarker = { ...stdout, text: `${stdout.text}\n[XP-Gate] exit:${exitCode}\n` }
  // The override is merged FIRST and the marked stdout last, so a case that
  // cares about `truncated` / `spillPath` keeps them while still carrying the
  // marker every completed run has (#914).
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stderr: { text: "", truncated: false },
    ...over,
    stdout: withMarker,
  }
}

function makeShell(finalResult: ShellRunResult): { shell: XpGateShell; requests: ShellExecRequest[] } {
  const requests: ShellExecRequest[] = []
  const shell: XpGateShell = {
    resolve(req) {
      requests.push(req)
      return {
        command: req.command,
        workdir: req.workdir ?? "/workspace",
        timeoutMs: req.timeoutMs ?? 1000,
        // 0.2.0-rc.2 requires the resolved expiry policy even though the request
        // leaves it optional ("kill" is the executor default).
        onExpiry: "kill",
        stdoutMaxBytes: 1_000_000,
        signal: req.signal,
        sandboxPolicy: undefined,
      }
    },
    execute() {
      return Promise.resolve({ result: () => Promise.resolve(finalResult) })
    },
  }
  return { shell, requests }
}

describe("renderGateResult", () => {
  it("renders stdout text under an explicit PASS verdict", () => {
    // A bare body would let the model mistake silence for success, so every
    // render now leads with one of the three verdicts.
    expect(renderGateResult(result())).toBe("[XP-Gate] PASS\nok")
  })

  it("appends [exit code: N] on non-zero exit", () => {
    const r = renderGateResult(result({ exitCode: 2, stdout: { text: "boom", truncated: false } }))
    expect(r).toContain("boom")
    expect(r).toContain("[exit code: 2]")
  })

  it("marks a timeout without throwing", () => {
    const r = renderGateResult(result({ timedOut: true, exitCode: null, stdout: { text: "", truncated: false } }))
    expect(r).toContain("[timed out after 1000ms]")
  })

  it("marks a sandbox denial", () => {
    const r = renderGateResult(result({ sandbox: { mode: "workspace-write", denied: true } }))
    expect(r).toContain("denied")
  })

  it("includes stderr and truncation markers", () => {
    const r = renderGateResult(
      result({
        stderr: { text: "err", truncated: false },
        stdout: { text: "tail", truncated: true, spillPath: "/tmp/full" },
      }),
    )
    expect(r).toContain("err")
    expect(r).toContain("truncated")
  })
})

/** The invocation `runXpGate` now takes, instead of a pre-built string (#914). */
const CHECK_SRC = { subcommand: "check" as const, target: "src", dialect: "posix" as const }

describe("runXpGate", () => {
  it("passes command/workdir/timeoutMs/signal to the shell", async () => {
    const signal = new AbortController().signal
    const { shell, requests } = makeShell(result())
    await runXpGate(shell, signal, CHECK_SRC, "/workspace", FORWARDED_TIMEOUT_MS)
    expect(requests[0]?.command).toBe("xp-gate check 'src' 2>&1; __rc=$?; printf '\\n[XP-Gate] exit:%s\\n' \"$__rc\"; exit $__rc")
    expect(requests[0]?.workdir).toBe("/workspace")
    expect(requests[0]?.timeoutMs).toBe(FORWARDED_TIMEOUT_MS)
    expect(requests[0]?.signal).toBe(signal)
  })

  /**
   * @test REQ-DSH-007
   * @intent 验证取消与超时分离：result.aborted 抛 code=ABORTED 的 AbortError（不悬挂），result.timedOut 仅渲染标记不抛错
   * @covers AC-DSH-007-01
   */
  it("throws an AbortError (code ABORTED) only on cancellation, not on timeout", async () => {
    const { shell } = makeShell(result({ aborted: true, exitCode: null }))
    await expect(runXpGate(shell, new AbortController().signal, CHECK_SRC, "/w", 1000)).rejects.toMatchObject({
      name: "AbortError",
      code: "ABORTED",
    })
    // timeout resolves (render marker) rather than throwing
    const timeoutShell = makeShell(result({ timedOut: true, exitCode: null, stdout: { text: "", truncated: false } })).shell
    await expect(runXpGate(timeoutShell, new AbortController().signal, CHECK_SRC, "/w", 1000)).resolves.toContain(
      "[timed out after 1000ms]",
    )
  })
})