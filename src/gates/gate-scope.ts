/**
 * Which files a TypeScript-backed gate should examine.
 *
 * #909: `gate-runner.js` has exported `GATE_SCOPE=all` into every TS gate's
 * environment since #820, and nothing read it. Measured:
 *
 *     grep -rn "GATE_SCOPE" src/gates/     ->  0 hits
 *
 * so gates 3, 7, 8 and 9 all called `getChangedFiles()`, which reads the git
 * index. On a clean tree that is an empty list, and the gate said
 *
 *     ⏭️  SKIPPED - Complexity (no source files to check).
 *
 * while Gate 4 enumerated the same 342 files from the same commit.
 *
 * The resolver lives here, in one module, so a fifth gate cannot inherit the
 * defect by omission: the omission was the defect. A gate that needs the scope
 * calls `resolveScopeFiles()`, and the choice between "the diff" and "the tree"
 * is made once.
 */
import { enumerateTracked } from './enumerate-tracked';
import path from 'path';
import { writeFileSync } from 'fs';

import { detectProjectLang } from './common';
import { getChangedFiles } from './common-process';

/** The scope as the runner can express it. Closed set: no other value exists. */
export type GateScope = 'all' | 'diff';

/**
 * Read the scope from an environment object.
 *
 * Unknown, empty and absent all resolve to `diff` — the conservative side. A
 * typo must never be read as "scan everything": that would make a commit-time
 * gate scan the whole tree, which is slow, and it would also hide the fact that
 * the caller asked for something the gate does not understand.
 *
 * @param env environment to read, normally `process.env`
 * @returns the scope, defaulting to `diff`
 */
export function readGateScope(env: NodeJS.ProcessEnv = process.env): GateScope {
  return env.GATE_SCOPE === 'all' ? 'all' : 'diff';
}

/**
 * Enumerate the tracked source files of a repository.
 *
 * `--others --exclude-standard` is deliberately NOT passed: this is the
 * equivalent of "what is in the project", and an untracked scratch file is not.
 * Both `diff HEAD` and the index are ignored for the same reason — the whole
 * point of `--all` is that the answer does not depend on what happens to be
 * staged.
 *
 * An error (not a git repository, git absent) yields an empty list. That is
 * honest: the caller prints which scope produced it, and #589 exists because an
 * empty list and an empty project must not read alike.
 *
 * @param cwd repository root
 * @returns absolute paths of tracked source files
 */
function trackedSourceFiles(cwd: string): string[] {
  // #926: NO extension filter. `--all` means the tracked tree, and each gate
  // filters for what IT can read (filterIaCFiles, filterSemgrepFiles,
  // filterSourceFiles). Filtering here as well produced the same defect as
  // gate-runner's own enumerator, in a second place: Gate 7 received a list
  // with no Dockerfile in it and reported "no IaC files detected".
  //
  // #937: the listing goes through `enumerateTracked`, which is now the only
  // place that knows the buffer, the timeout and the NUL separator. This module
  // used to run its own `git ls-files` and had drifted from the copy in
  // gate-runner.js -- each carrying the option the other lacked.
  //
  // An unreadable tree is reported as empty here because the caller prints which
  // scope produced it; `enumerateTracked` returns null so a future caller can do
  // better.
  return enumerateTracked(cwd, 'absolute') ?? [];
}



/**
 * The files a gate should examine for the current run.
 *
 * @param cwd project root
 * @param scope which population to use; see `readGateScope`
 * @returns absolute paths, empty when there is nothing in scope
 */
export function resolveScopeFiles(cwd: string, scope: GateScope): string[] {
  if (scope === 'diff') {
    // The index form is relative to the repository root, so resolve against it.
    return getChangedFiles(cwd).map((rel) => path.resolve(cwd, rel));
  }
  return trackedSourceFiles(cwd);
}

/**
 * `getChangedFiles()`, but honouring the run's scope.
 *
 * This is the drop-in the gate entry points should call, and it exists because
 * the defect #909 names is exactly "the entry point called getChangedFiles and
 * nobody noticed the scope never reached it". A gate author reaching for the
 * obvious helper now gets the scope-aware one; `getChangedFiles` remains for
 * commit-time callers that legitimately always want the diff.
 *
 * @param cwd project root
 * @returns project-relative paths, as `getChangedFiles` returns them
 */
export function scopedChangedFiles(cwd: string): string[] {
  if (readGateScope() !== 'all') return getChangedFiles(cwd);
  return trackedSourceFiles(cwd);
}

/**
 * The `--run` entry body every TS gate shares.
 *
 * Four gates had written this block out verbatim: resolve `--cwd`, read the
 * scope, detect the language, run the gate, print its messages, exit with its
 * code. The duplication was harmless until it stopped being harmless — #909's
 * fix had to change the same line four times, and any future change to the
 * entry contract would have to be made in four places or silently in three.
 *
 * `process.exit` stays here rather than in each gate: the exit code IS the
 * gate's verdict, and a gate that printed messages and then fell off the end of
 * the module would exit 0 regardless.
 *
 * @param runGate the gate's own body, given the resolved input
 */
export function runGateCli(
  runGate: (input: { changedFiles: string[]; projectLang: string; cwd: string }) => {
    messages: string[]; exitCode: number; status?: string;
  },
): void {
  const cwdIdx = process.argv.indexOf('--cwd');
  const cwd = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : process.cwd();
  const changedFiles = scopedChangedFiles(cwd);
  const projectLang = detectProjectLang(cwd);
  const result = runGate({ changedFiles, projectLang, cwd });
  result.messages.forEach((m) => console.log(m));
  // #1051: PASS/SKIP/WARN all exit 0 (verdict.ts). A status file lets the CLI
  // recover the verdict the gate actually reached instead of reading a clean
  // exit as a pass. Written only when the caller opts in via env var.
  const statusFile = process.env.XP_GATE_STATUS_FILE;
  if (statusFile && 'status' in result) {
    try {
      writeFileSync(statusFile, String(result.status), 'utf8');
    } catch {
      // A status file is advisory; the exit code remains authoritative.
    }
  }
  // The human reason (the "(...)" in a "⏭️ SKIPPED - ... (...)" or "⚠️ WARN - ..."
  // line) goes to XP_GATE_DETAIL_FILE when the caller asks for it, so a scenario
  // SKIP carries why it skipped instead of reading as a reasonless skip.
  const detailFile = process.env.XP_GATE_DETAIL_FILE;
  if (detailFile && 'status' in result) {
    const lines = result.messages.filter((m) =>
      /(?:⏭️|⚠️|❌).*(?:SKIPPED|WARN|BLOCK|FAILED)/i.test(m));
    const last = lines.length > 0 ? lines[lines.length - 1] : '';
    const reason = /\(([^()]+)\)\s*$/.exec(last.trim());
    if (reason) {
      try {
        writeFileSync(detailFile, reason[1], 'utf8');
      } catch {
        // advisory, like the status file
      }
    }
  }
  process.exit(result.exitCode);
}
