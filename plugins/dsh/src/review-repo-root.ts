/**
 * The repository the read-only reviewer tools are confined to.
 *
 * `evidenceDir` is the tree the walkthrough is ACTUALLY reviewing — a temporary
 * clone or a worktree — and that is what a reviewer must be able to read. The
 * session cwd is creation-time metadata and does not follow a later cd, so
 * using it would point the tools at a different tree than the one under review
 * (or at one where `repoToolsAvailable` is false, which is what left experts
 * with no tools at all). Without an evidenceDir there is no better answer, so
 * the session cwd is the fallback.
 *
 * An explicit evidenceDir that cannot be used is a REAL failure and is never
 * hidden: `reviewEvidenceDirError` reports why the fallback happened, so a
 * broken evidenceDir is visible in the review result instead of silently
 * handing the panel a different tree.
 */

import { repoToolsAvailable } from "./delphi-repo-tools.js"
import { resolveEvidenceDir } from "./evidence-target.js"

export interface RepoRootRequest {
  readonly evidenceDir: string | undefined
  readonly cwd: string
}

/** Why an explicit evidenceDir could not be used, or null when it resolved. */
export function reviewEvidenceDirError(request: RepoRootRequest): string | null {
  const given = request.evidenceDir?.trim()
  if (given === undefined || given === "") return null
  try {
    resolveEvidenceDir(request.evidenceDir, request.cwd)
    return null
  } catch (error) {
    return (error as Error).message
  }
}

export function reviewRepoRoot(request: RepoRootRequest): string {
  try {
    return resolveEvidenceDir(request.evidenceDir, request.cwd)
  } catch {
    return request.cwd
  }
}

/** Why the read-only repository tools could not be offered for this review. */
export function reviewToolsNote(
  repoRoot: string | undefined,
  evidenceDir: string | undefined,
  cwd: string,
): string {
  const evidenceError = reviewEvidenceDirError({ evidenceDir, cwd })
  if (evidenceError !== null) {
    const fallbackUsable = repoToolsAvailable(cwd)
    const fallbackState = fallbackUsable
      ? `the read-only repository tools point at that fallback tree, not the tree being pushed`
      : `the fallback directory ${cwd} is not a readable git worktree, so the read-only repository tools were unavailable`
    return (
      `\n\n\`evidenceDir\` could not be used (${evidenceError}), so the review fell back to the session directory ${cwd}; ${fallbackState}. ` +
      "Pass a valid directory for `evidenceDir` so the panel can verify the tree being pushed."
    )
  }
  if (repoRoot === undefined || repoRoot === "") {
    return "\n\nRepository verification tools were unavailable for this review: no repository root was resolved for the review."
  }
  if (repoToolsAvailable(repoRoot)) return ""
  return (
    `\n\nRepository verification tools were unavailable for this review: ${repoRoot} is not a readable git worktree. ` +
    "Reviewers reviewed the material only and could not verify claims against the repository. " +
    "For a code-walkthrough review, pass `evidenceDir` pointing at the tree being pushed " +
    "(a directory with a readable HEAD and branch)."
  )
}

/** The sprint-verdict outcome note, or "" for a clean record. */
export function reviewVerdictNote(verdictResult: string): string {
  if (verdictResult === "write-failed") {
    return "\n\nSPRINT VERDICT NOT WRITTEN: consensus was reached but .sprint-state/delphi-reviewed.json could not be written; the sprint guard remains locked. Check permissions and retry."
  }
  if (verdictResult === "revoke-failed") {
    return "\n\nSPRINT VERDICT NOT INVALIDATED: the prior APPROVED verdict could not be removed or overwritten; the sprint guard is locked fail-closed for this session. Fix .sprint-state permissions and re-run delphi-review."
  }
  return ""
}

/** Say where the sprint verdict landed, so an APPROVED review cannot silently unlock nothing. */
export function reviewSprintTargetNote(verdictResult: string, targetDir: string, consensus: boolean): string {
  if (verdictResult !== "skipped") return ""
  if (!consensus) {
    return `\n\nSprint verdict: skipped — no prior APPROVED verdict was removed under ${targetDir}. If that tree still holds .sprint-state/delphi-reviewed.json from an earlier review, the sprint guard may still be open; fix evidenceDir and re-run.`
  }
  return `\n\nSprint verdict: skipped — no sprint guard verdict was recorded under ${targetDir} (no .sprint-state there).`
}
