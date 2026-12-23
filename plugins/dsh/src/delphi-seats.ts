/**
 * Who sits out the next round, and what still blocks it.
 *
 * Both rules exist to protect one invariant: itemizing must never make the gate
 * easier to pass. A released seat keeps its APPROVED vote and is recalled the
 * moment a new open critical appears; a disproved or minor finding never blocks.
 *
 * @test REQ-DSH-016
 * @intent 条目化只改变"何时可以停止询问"，不改变"什么叫通过"——
 *         释放席位不得把 REQUEST_CHANGES 变成 APPROVED，minor 与 disproved 不得阻断。
 *         design/requirements 只有 critical 阻断；code-walkthrough 保留 major+critical。
 * @covers AC-DSH-016-03
 */

import type { Finding } from "./delphi-finding.js"
import type { ReviewMode } from "./delphi-prompts.js"

/** A seat's state for one round. */
export interface SeatState {
  readonly seat: string
  readonly verdict: "APPROVED" | "REQUEST_CHANGES"
  readonly released: boolean
}

/** Whether a finding of this severity blocks consensus in this review mode. */
function blocksInMode(severity: Finding["severity"], mode: ReviewMode): boolean {
  if (severity === "critical") return true
  return mode === "code-walkthrough" && severity === "major"
}

/**
 * Findings that still block consensus in the selected mode.
 *
 * Requirements/design: only open critical findings; major/minor stay advisory.
 * Code-walkthrough keeps the stricter code-review bar: major and critical block.
 */
export function blockingFindings(findings: readonly Finding[], mode: ReviewMode = "design"): Finding[] {
  return findings.filter((f) => f.status === "open" && blocksInMode(f.severity, mode))
}

/** Whether any finding is a NEW open critical that should re-engage released seats. */
function hasNewCritical(findings: readonly Finding[]): boolean {
  return findings.some((f) => f.status === "open" && f.severity === "critical")
}

/**
 * Decide which seats sit out the next round.
 *
 * A seat is released only when it already APPROVED and nothing it raised is still
 * open. It is recalled the moment any new open critical appears -- otherwise a
 * released seat never learns what the OTHER seats found after it left, which is
 * the agreeableness fatigue this mechanism would otherwise buy back.
 *
 * Releasing never changes a verdict: a seat that said REQUEST_CHANGES stays
 * unreleased and stays REQUEST_CHANGES. Consensus is the gate's, not ours.
 */
export function releaseSeats(seats: readonly SeatState[], findings: readonly Finding[]): SeatState[] {
  const recall = hasNewCritical(findings)
  return seats.map((seat) => {
    if (seat.verdict !== "APPROVED") return { ...seat, released: false }
    return { ...seat, released: !recall }
  })
}
