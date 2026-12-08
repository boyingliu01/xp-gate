/**
 * @test REQ-919 `plugins/dsh/lib/` must never be older than the source it was built from
 * @intent `plugins/dsh/lib/` is untracked build output (gitignored) that lives
 *         in the working tree and is what `package.json` `main` / `exports`
 *         resolve to. That combination is a silent trap, measured the hard way:
 *
 *           - edit `src/gate-runner.ts`
 *           - run a test (or the plugin)
 *           - it loads `lib/gate-runner.js` -- the OLD compiled copy
 *           - the edit looks inert, so the edit is re-examined, re-applied,
 *             re-probed...
 *
 *         During this session that loop consumed roughly 40 minutes of
 *         investigation and produced a confidently WRONG intermediate
 *         conclusion ("the fix does not work") before the stale copy was found.
 *         It is the AGENTS.md "measuring the wrong thing" failure mode, one
 *         level down.
 *
 *         The guard is deliberately in the TEST layer rather than the build:
 *         `npm run build` cannot run itself, and a stale `lib/` is invisible to
 *         every test that imports `./gate-runner.js` directly. Asserting it here
 *         means the trap fails LOUDLY at the moment it would otherwise mislead.
 *
 *         Skips when `lib/` is absent (a clean checkout, which is the common
 *         case in CI): no lib means no stale copy and nothing to mislead.
 * @covers AC-919-01, AC-919-02
 */
import { describe, it, expect } from "vitest"
import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

const PLUGIN_ROOT = path.resolve(__dirname, "..")
const SRC = path.join(PLUGIN_ROOT, "src")
const LIB = path.join(PLUGIN_ROOT, "lib")

/** How much slack a build is allowed, to absorb filesystem timestamp granularity. */
const SLACK_MS = 1000

/**
 * Newest modification time under a directory, or null when it has none.
 *
 * Walks recursively because both trees are flat today but a later subdirectory
 * must not silently drop out of the comparison.
 *
 * @param dir directory to walk
 * @returns epoch milliseconds of the newest entry, or null
 */
function newestMtime(dir: string): number | null {
  if (!existsSync(dir)) return null
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    // A directory that vanished mid-walk contributes no timestamp; the guard
    // reports on what it could read rather than inventing a result.
    return null
  }
  let newest: number | null = null
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const stamp = entry.isDirectory() ? newestMtime(full) : safeMtime(full)
    if (stamp !== null && (newest === null || stamp > newest)) newest = stamp
  }
  return newest
}

/**
 * One file's mtime, or null when it cannot be read.
 *
 * Null rather than 0: an unreadable file must not make the build look ancient,
 * which would produce a failure about a file the reader never touched.
 *
 * @param file path to stat
 * @returns epoch milliseconds, or null
 */
function safeMtime(file: string): number | null {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

describe("#919 a stale plugin build must not shadow its source", () => {
  it("AC-919-01: the build is at least as new as the source it was built from", () => {
    if (!existsSync(LIB)) return
    const srcTime = newestMtime(SRC)
    const libTime = newestMtime(LIB)

    expect(srcTime).not.toBeNull()
    expect(libTime).not.toBeNull()
    const msg =
      "plugins/dsh/lib/ is OLDER than plugins/dsh/src/ — you are about to test a " +
      "stale compiled copy. Run: npm run build:dsh-plugin (or npm run build inside plugins/dsh)."
    expect(libTime! + SLACK_MS, msg).toBeGreaterThanOrEqual(srcTime!)
  })

  it("AC-919-02: every compiled module has a source file behind it", () => {
    // The mirror image of the same trap: a leftover `lib/foo.js` whose source
    // was deleted still resolves, so the plugin keeps exporting a module
    // nobody maintains.
    //
    // Two source roots, because `lib/` is fed by two build steps: tsc compiles
    // `src/**/*.ts`, and scripts/copy-client.cjs copies the hand-authored
    // `client/client.js` (it must not pass through tsc -- it is browser-format
    // and references a global). Checking only `src/` reported that legitimate
    // copy as an orphan.
    if (!existsSync(LIB)) return
    const CLIENT = path.join(PLUGIN_ROOT, "client")
    const hasSource = (name: string): boolean =>
      existsSync(path.join(SRC, name.replace(/\.js$/, ".ts"))) || existsSync(path.join(CLIENT, name))

    const orphaned = readdirSync(LIB)
      .filter((name) => name.endsWith(".js") && !name.endsWith(".map"))
      .filter((name) => !hasSource(name))

    expect(orphaned).toEqual([])
  })
})
