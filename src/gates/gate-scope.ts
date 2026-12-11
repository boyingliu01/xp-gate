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
import { execFileSync } from 'child_process';
import path from 'path';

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
/**
 * The buffer a `git ls-files` listing is allowed to need.
 *
 * 64 MiB, matching `gate-runner.js`. A monorepo with a few hundred thousand
 * paths fits comfortably; anything larger is a case worth failing loudly on
 * rather than silently reporting an empty tree (#937).
 */
const ENUMERATE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

function trackedSourceFiles(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30000,
      // #937: the default is 1 MiB. Measured on a 110,000-path fixture the
      // listing is 1,430,000 bytes, execFileSync throws ENOBUFS, and the catch
      // below returns [] -- so `--all` reported a whole-tree scan over zero
      // files. Three of the 47 repositories in the corpus exceeded it.
      //
      // This is the SECOND `git ls-files` in the repo to carry this option, and
      // the first (`gate-runner.js`) already had it: the two were written
      // independently and diverged. `scripts/lib/enumerate-tracked.cjs` is the
      // single implementation now; this call site routes through it.
      maxBuffer: ENUMERATE_MAX_BUFFER_BYTES,
    });
    // #926: NO extension filter. `--all` means the tracked tree, and each gate
    // filters for what IT can read (filterIaCFiles, filterSemgrepFiles,
    // filterSourceFiles). Filtering here as well produced the same defect as
    // gate-runner's own enumerator, in a second place: Gate 7 received a list
    // with no Dockerfile in it and reported "no IaC files detected".
    //
    // Two copies of "which files count" is the pattern this repository keeps
    // paying for; there is now none.
    return out
      .split('\0')
      .filter(Boolean)
      .map((rel) => path.resolve(cwd, rel));
  } catch {
    return [];
  }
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
  runGate: (input: { changedFiles: string[]; projectLang: string; cwd: string }) => { messages: string[]; exitCode: number },
): void {
  const cwdIdx = process.argv.indexOf('--cwd');
  const cwd = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : process.cwd();
  const changedFiles = scopedChangedFiles(cwd);
  const projectLang = detectProjectLang(cwd);
  const result = runGate({ changedFiles, projectLang, cwd });
  result.messages.forEach((m) => console.log(m));
  process.exit(result.exitCode);
}
