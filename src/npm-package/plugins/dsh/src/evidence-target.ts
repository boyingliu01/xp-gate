/**
 * Where `.code-walkthrough-result.json` gets written.
 *
 * ## Why this is a separate, explicit decision
 *
 * Gate MW looks for the evidence file in the directory being pushed. The plugin
 * used to derive that directory from `session.header.cwd`, and DSH treats the
 * session cwd as **creation-time metadata** — an agent that later changes
 * directory (into a worktree, say) keeps the original value. The review would
 * pass 3/3 APPROVED and the evidence would still be written, plus stamped with
 * the *other* tree's head and branch, producing
 * `branch does not match the current branch` at push time.
 *
 * The failure mode is the one this repository keeps paying for: the work was
 * done, and the artefact landed somewhere else. From the artefact's side that is
 * indistinguishable from not having done it — so the caller gets an explicit
 * `evidenceDir` instead of relying on a cwd that quietly means something else.
 */

import { statSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Resolve the directory the evidence file is written into.
 *
 * @param evidenceDir caller-supplied directory: absolute, or relative to the
 *   session cwd; empty/whitespace means "not supplied".
 * @param sessionCwd  the session's creation-time cwd, used as the fallback.
 * @returns absolute directory path.
 * @throws when an explicitly supplied directory does not exist or is not a
 *   directory. Creating it would hide the very mistake this parameter exists to
 *   prevent: evidence would land in a plausible-looking new directory while the
 *   push still gets blocked, and the error site would have been tidied away.
 */
export function resolveEvidenceDir(evidenceDir: string | undefined, sessionCwd: string): string {
  const given = evidenceDir?.trim()
  if (given === undefined || given === "") {
    return sessionCwd
  }
  const target = resolve(sessionCwd, given)
  // `throwIfNoEntry: false` only silences ENOENT. A path the process may not
  // traverse throws EACCES straight out of statSync, and the caller gets a bare
  // system error instead of the actionable message the checks below exist to
  // produce -- measured: an unreadable parent yields `THREW: EACCES`. Both cases
  // are "I cannot use this directory", and both must say so in the same terms.
  let stat;
  try {
    stat = statSync(target, { throwIfNoEntry: false })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown'
    throw new Error(`evidenceDir is not accessible (${code}): ${target}`)
  }
  if (stat === undefined) {
    throw new Error(`evidenceDir does not exist: ${target}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`evidenceDir is not a directory: ${target}`)
  }
  return target
}
