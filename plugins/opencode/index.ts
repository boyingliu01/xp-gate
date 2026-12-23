import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { exec, execFileSync, execSync, spawn } from "node:child_process"
import { promisify } from "node:util"
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const execAsync = promisify(exec)

interface OpenCodePluginInput {
  directory: string
  $: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<{ text(): Promise<string> }>
}

// ── Constants ──

const CACHE_TTL_MS = 86_400_000 // 24h
const FETCH_TIMEOUT_MS = 5_000
const SQLITE_QUERY_TIMEOUT_MS = 5000;

const XP_GATE_NPM_PKG = "@boyingliu01/xp-gate"
const XP_GATE_CACHE_FILE = join(homedir(), ".xp-gate", "xp-gate-version-check.json")
const XP_GATE_REGISTRY_URL = `https://registry.npmjs.org/-/package/${encodeURIComponent(XP_GATE_NPM_PKG)}/dist-tags`

const OPENCODE_PLUGIN_REGISTRY = "https://registry.npmjs.org/-/package/@boyingliu01%2Fopencode-plugin/dist-tags"
const OPENCODE_CACHE_FILE = join(homedir(), ".xp-gate", "opencode-plugin-version-check.json")

let checked = false

// ── Utilities ──

function semverLt(a: string, b: string): boolean {
  const pa = a.replace(/^v/, "").split(".").map(Number)
  const pb = b.replace(/^v/, "").split(".").map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] ?? 0
    const nb = pb[i] ?? 0
    if (na !== nb) return na < nb
  }
  return false
}

async function fetchNpmLatestVersion(url: string): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) return null
    const data: Record<string, unknown> = await response.json()
    return typeof data.latest === "string" ? data.latest : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** A cache entry whose `remoteVersion` is present and whose age is under the TTL. */
type CacheEntry = { ts: number; remoteVersion: string; localVersion?: string; status?: string }

/**
 * Whether a parsed cache entry is still usable.
 *
 * Both halves are required: an entry older than the TTL would report a stale version,
 * and one without `remoteVersion` carries no answer at all.
 */
function isFreshEntry(data: CacheEntry): boolean {
  return Date.now() - data.ts < CACHE_TTL_MS && Boolean(data.remoteVersion)
}

/**
 * The cached update check, or null when there is nothing usable.
 *
 * Null is the ONLY failure answer: a missing file, unreadable content and a stale
 * entry are all "no cached answer", and the caller then does the real check. Reporting
 * them differently would move cache mechanics into the update logic.
 */
function readCache(file: string): CacheEntry | null {
  try {
    if (!existsSync(file)) return null
    const data = JSON.parse(readFileSync(file, "utf8")) as CacheEntry
    return isFreshEntry(data) ? data : null
  } catch {
    return null
  }
}

function writeCache(file: string, data: object): void {
  try {
    mkdirSync(join(homedir(), ".xp-gate"), { recursive: true })
    writeFileSync(file + ".tmp", JSON.stringify(data), "utf8")
    try { rmSync(file) } catch {}
    writeFileSync(file, readFileSync(file + ".tmp", "utf8"), "utf8")
    try { rmSync(file + ".tmp") } catch {}
  } catch {
    // silent
  }
}

// ── XP-Gate npm package auto-update ──

type UpgradeResult = {
  action: "noop" | "upgraded" | "error"
  localVersion: string | null
  remoteVersion: string | null
  error?: string
}

function getLocalXpGateVersion(): string | null {
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim()
    const pkg = JSON.parse(readFileSync(join(globalRoot, XP_GATE_NPM_PKG, "package.json"), "utf8"))
    return pkg.version || null
  } catch {
    return null
  }
}

/**
 * Decide whether an upgrade is worth attempting, without performing one.
 *
 * Split out of `checkXpGateUpdate` (CCN 14). That function interleaved five
 * "return noop for this reason" branches with the install itself, so the
 * conditions that STOP an upgrade and the act of upgrading were one readable
 * blob. Separating them means the decision can be read (and tested) on its own.
 */
type UpgradeDecision =
  | { kind: "noop"; localVersion: string | null; remoteVersion: string | null }
  | { kind: "install"; localVersion: string; remoteVersion: string }

/**
 * Is the cached answer still a truthful description of this install?
 *
 * A cache records the version it was computed FOR. After a manual upgrade the
 * local version differs, so the cache describes a different install and must be
 * re-derived -- otherwise a user who upgrades by hand is never checked again.
 */
function cacheStillDescribes(
  cached: { remoteVersion: string; localVersion?: string; status?: string } | null,
  localVersion: string | null,
): cached is { remoteVersion: string; localVersion: string; status: "current" } {
  if (!cached) return false
  if (cached.status !== "current") return false
  if (!cached.remoteVersion || !localVersion) return false
  return cached.localVersion === localVersion
}

/**
 * Whether this run has nothing to install.
 *
 * Two reasons, and both still RECORD "current": the version is already latest, or the
 * user opted out of auto-upgrade. The opt-out is checked here rather than before the
 * version comparison on purpose -- skipping the cache write would make the next run
 * re-query the registry every time.
 */
function nothingToInstall(localVersion: string, remoteVersion: string): boolean {
  const upToDate = !semverLt(localVersion, remoteVersion)
  const optedOut = readXpGateConfig()?.autoUpgrade === false
  return upToDate || optedOut
}
async function decideUpgrade(): Promise<UpgradeDecision> {
  const localVersion = getLocalXpGateVersion()
  const cached = readCache(XP_GATE_CACHE_FILE)

  if (cacheStillDescribes(cached, localVersion)) {
    return { kind: "noop", localVersion, remoteVersion: cached.remoteVersion }
  }

  if (!localVersion) return { kind: "noop", localVersion: null, remoteVersion: null }

  const remoteVersion = await fetchNpmLatestVersion(XP_GATE_REGISTRY_URL)
  if (!remoteVersion) return { kind: "noop", localVersion, remoteVersion: null }

  if (nothingToInstall(localVersion, remoteVersion)) {
    writeCache(XP_GATE_CACHE_FILE, { ts: Date.now(), localVersion, remoteVersion, status: "current" })
    return { kind: "noop", localVersion, remoteVersion }
  }

  return { kind: "install", localVersion, remoteVersion }
}

/**
 * Run `npm install -g` for one version.
 *
 * Resolves with the exit code rather than throwing on a non-zero exit: a failed
 * install is a reported condition ("error"), not an exception the caller has to
 * guess the meaning of. A spawn that could not start at all still rejects -- that
 * is a different failure (no npm on PATH) and the caller must see it.
 *
 * The spawn call is guarded as well as listening for the 'error' event: both are
 * reachable (the event covers an async ENOENT, the guard covers a synchronous
 * throw such as an invalid argument), and an unhandled one here would escape into
 * the host's chat loop.
 */
function installGlobally(version: string): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    let child;
    try {
      child = spawn("npm", ["install", "-g", `${XP_GATE_NPM_PKG}@${version}`], {
        stdio: "pipe",
        shell: true,  // Required on Windows: npm is a .cmd file
        timeout: 120_000,
      })
    } catch (err) {
      reject(err)
      return
    }
    child.on("close", (code) => resolve(code))
    child.on("error", (err) => reject(err))
  })
}

async function checkXpGateUpdate(): Promise<UpgradeResult> {
  const decision = await decideUpgrade()
  if (decision.kind === "noop") {
    return {
      action: "noop",
      localVersion: decision.localVersion,
      remoteVersion: decision.remoteVersion,
    }
  }

  const { localVersion, remoteVersion } = decision
  writeCache(XP_GATE_CACHE_FILE, { ts: Date.now(), localVersion, remoteVersion })
  try {
    const exitCode = await installGlobally(remoteVersion)
    if (exitCode !== 0) {
      return { action: "error", localVersion, remoteVersion, error: `npm install exited with code ${exitCode}` }
    }
    // Record the NEW version as local: the install succeeded, so the next run
    // must not offer the same upgrade again.
    writeCache(XP_GATE_CACHE_FILE, { ts: Date.now(), localVersion: remoteVersion, remoteVersion, status: "current" })
    return { action: "upgraded", localVersion, remoteVersion }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { action: "error", localVersion, remoteVersion, error: msg }
  }
}

function readXpGateConfig(): { autoUpgrade?: boolean } | null {
  const cfgPath = join(homedir(), ".xp-gate", "config.json")
  try {
    if (!existsSync(cfgPath)) return null
    return JSON.parse(readFileSync(cfgPath, "utf8"))
  } catch {
    return null
  }
}
// ── OpenCode plugin version check (notification only) ──

/** The plugin's own installed version, or null when it cannot be read. */
function readInstalledPluginVersion(pluginDir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"))
    return pkg.version || null
  } catch {
    return null
  }
}

/**
 * Record the version comparison for the next run.
 *
 * The presence or absence of `status: "current"` is the whole message: with it the
 * caller stays quiet, without it a notice is owed. Expressing that as an if/else-if
 * that re-tested `remoteVersion && localVersion` in both arms said nothing new --
 * both are already known non-empty by the time this is called.
 */
function recordVersionCheck(localVersion: string, remoteVersion: string): void {
  const upToDate = !semverLt(localVersion, remoteVersion)
  const entry: { ts: number; localVersion: string; remoteVersion: string; status?: string } = {
    ts: Date.now(), localVersion, remoteVersion,
  }
  if (upToDate) entry.status = "current"
  writeCache(OPENCODE_CACHE_FILE, entry)
}

async function checkPluginUpdate(pluginDir: string): Promise<void> {
  const cached = readCache(OPENCODE_CACHE_FILE)
  if (cached?.status === "current" && cached.remoteVersion) return

  const localVersion = readInstalledPluginVersion(pluginDir)
  if (!localVersion) return

  const remoteVersion = await fetchNpmLatestVersion(OPENCODE_PLUGIN_REGISTRY)
  if (!remoteVersion) return

  recordVersionCheck(localVersion, remoteVersion)
}

// ── TUI upgrade notice ──

const UPGRADE_NOTICE_FILE = join(homedir(), ".xp-gate", "upgrade-notice.json")

type UpgradeNotice = {
  kind: "upgraded" | "outdated" | "error"
  localVersion: string | null
  remoteVersion: string | null
  message: string
  ts: number
}

function writeUpgradeNotice(notice: UpgradeNotice): void {
  writeCache(UPGRADE_NOTICE_FILE, notice)
}

// ── Combined background check (runs once on first chat.message) ──

/**
 * Announce an upgrade outcome and return the message.
 *
 * All three outcomes do the same three things -- build a message, write a notice for
 * the TUI, return the message -- so they share one path and differ only in the text
 * and the notice kind.
 *
 * @param kind what the notice says happened
 * @param result the update check's findings
 * @param message what to show the user
 * @returns the message, so the caller can surface it directly
 */
function announceUpgrade(kind: UpgradeNotice["kind"], result: UpgradeResult, message: string): string {
  writeUpgradeNotice({
    kind,
    localVersion: result.localVersion,
    remoteVersion: result.remoteVersion,
    message,
    ts: Date.now(),
  })
  return message
}

/**
 * Whether this run should tell the user a newer version exists.
 *
 * Both versions must be present: a check that could not read either one is not
 * evidence that an upgrade is available.
 */
function isNewerAvailable(result: UpgradeResult): boolean {
  if (!result.remoteVersion || !result.localVersion) return false
  return semverLt(result.localVersion, result.remoteVersion)
}

async function runBackgroundUpdates(pluginDir: string): Promise<string | null> {
  const result = await checkXpGateUpdate()
  await checkPluginUpdate(pluginDir)

  if (result.action === "upgraded") {
    return announceUpgrade("upgraded", result,
      `[XP-Gate] Auto-upgraded from v${result.localVersion} to v${result.remoteVersion}`)
  }
  if (result.action === "error") {
    return announceUpgrade("error", result,
      `[XP-Gate] Upgrade check: v${result.remoteVersion} available (auto-upgrade failed: ${result.error})`)
  }
  if (isNewerAvailable(result)) {
    return announceUpgrade("outdated", result,
      `[XP-Gate] New version v${result.remoteVersion} available (you have v${result.localVersion})`)
  }
  return null
}

/** How long a gate command may run before it is treated as hung. */
const CMD_TIMEOUT_MS = 30000;

/**
 * What to report when a command fails.
 *
 * stderr is preferred over message because it is the tool's own words; `message` is
 * often the interpreter's paraphrase ("Command failed: xp-gate ...") and repeating it
 * hides what actually went wrong.
 */
function failureText(err: unknown): string {
  const error = err as { stderr?: string; message?: string }
  if (error.stderr) return error.stderr
  if (error.message) return `[XP-Gate] Error: ${error.message}`
  return "[XP-Gate] Command failed."
}

async function runCmd(cmd: string, cwd: string): Promise<string> {
  try {
    const { stdout } = await execAsync(cmd, { cwd, timeout: CMD_TIMEOUT_MS })
    // A silent success is still a success; saying so stops it reading as a hang.
    return stdout || "[XP-Gate] Command completed (no output)."
  } catch (err) {
    return failureText(err)
  }
}

/**
 * Run a command from an argv ARRAY, so no argument ever reaches a shell.
 *
 * The tools below used to build one string per call (`check "${target}"${gatesFlag}`),
 * which meant a `path` or a `gates` entry containing a quote or a semicolon became
 * COMMAND SYNTAX. Measured: `gates: ['principles; touch /tmp/PWNED']` produced
 * `xp-gate check "src/a.ts" --gates principles; touch /tmp/PWNED,arch` -- the `gates` value
 * was never quoted, so the shell split it (review CI-02 / FC-02).
 */
function runArgv(file: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => child.kill("SIGTERM"), CMD_TIMEOUT_MS)
    child.stdout?.on("data", (chunk) => { stdout += String(chunk) })
    child.stderr?.on("data", (chunk) => { stderr += String(chunk) })
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve(`[XP-Gate] Error: ${err.message}`)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout || "[XP-Gate] Command completed (no output).")
      else resolve(stderr || `[XP-Gate] Command exited with ${code ?? "no status"}.`)
    })
  })
}

async function runXpGate(subcommand: string, cwd: string): Promise<string> {
  try {
    await execAsync("command -v xp-gate", { cwd })
  } catch {
    return ""
  }
  return runCmd(`xp-gate ${subcommand}`, cwd)
}

/** `runXpGate` for arguments that must not be shell-interpreted. */
async function runXpGateArgv(args: string[], cwd: string): Promise<string> {
  try {
    await execAsync("command -v xp-gate", { cwd })
  } catch {
    return ""
  }
  return runArgv("xp-gate", args, cwd)
}

/** Gate names are identifiers; anything else is rejected rather than escaped. */
const GATE_NAME = /^[a-z][a-z0-9-]*$/i

function safeGateNames(gates: string[] | undefined): string[] {
  if (!gates?.length) return []
  const accepted = gates.filter((g) => GATE_NAME.test(g))
  if (accepted.length !== gates.length) {
    throw new Error(`[XP-Gate] Refusing gate names that are not identifiers: ${gates.filter((g) => !GATE_NAME.test(g)).join(", ")}`)
  }
  return accepted
}

async function getUpgradeSuggestion(cwd: string): Promise<string> {
  try {
    const result = await runXpGate("upgrade --preview", cwd)
    if (!result) return ""
    const parsed = JSON.parse(result)
    if (parsed.outdated && parsed.remote) {
      const releaseUrl = `https://github.com/boyingliu01/xp-gate/releases/tag/v${parsed.remote}`
      return `[XP-Gate] New version v${parsed.remote} available (${releaseUrl}) — run: xp-gate upgrade`
    }
    return ""
  } catch {
    return ""
  }
}

// ── Session title auto-generation ──

function generateSessionTitle(dbPath: string, sessionId: string): string {
  try {
    const escapedId = sessionId.replace(/'/g, "''")
    const sql = `
      SELECT json_extract(p.data, '$.text') as text
      FROM part p
      JOIN message m ON p.message_id = m.id
      WHERE m.session_id = '${escapedId}'
        AND json_extract(m.data, '$.role') = 'user'
        AND json_extract(p.data, '$.type') = 'text'
      ORDER BY m.time_created DESC
      LIMIT 10
    `
    const raw = execFileSync("sqlite3", [dbPath, sql], {
      encoding: "utf8",
      timeout: SQLITE_QUERY_TIMEOUT_MS,
    })

    if (!raw.trim()) return ""

    const userMessages = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

    const combined = userMessages.join(" ")
    return extractTitleFromText(combined)
  } catch {
    return ""
  }
}

/** Action verbs a task description usually opens with. */
const TASK_MARKER = /(?:implement|add|create|build|develop|fix|refactor|optimize|update|remove|merge|deploy|release|publish|design|review)\s+[^.?!\n]{5,80}/gi

/** Shortest fragment worth showing as a title. */
const MIN_TITLE_LENGTH = 10

/**
 * The first phrase that reads like a task ("implement the parser").
 *
 * Preferred over the first sentence because a session usually opens with framing
 * ("I was looking at...") before saying what it is doing.
 */
function firstTaskPhrase(text: string): string {
  const hit = text.match(TASK_MARKER)
  return hit && hit.length > 0 ? hit[0].trim() : ""
}

/** The first sentence long enough to say something. */
function firstUsefulSentence(text: string): string {
  const sentence = text.split(/[.?!]\s+/).find((part) => part.length > MIN_TITLE_LENGTH)
  return sentence ? sentence.trim() : ""
}

function extractTitleFromText(text: string): string {
  const candidate = firstTaskPhrase(text) || firstUsefulSentence(text)
  return candidate ? candidate.substring(0, MAX_SESSION_TITLE) : ""
}

// ── Plugin definition ──

const SQLITE_TIMEOUT_MS = 5_000

// Boy Scout (#447): XpGatePlugin used to inline five tool({...}) definitions
// (191 lines, 7-8 brace levels). Each tool now lives in its own factory;
// XpGatePlugin is pure wiring.
/** Resolve a user-supplied path against the workspace root. */
function resolveTarget(path: string, cwd: string): string {
  return path.startsWith("/") ? path : `${cwd}/${path}`
}

/**
 * Prefer the GLOBAL CLI's answer; run the in-repo source only when it gave none.
 *
 * The fallback is what makes the tool work before `xp-gate` is installed, and the
 * upgrade suggestion is appended to whichever answer wins -- a stale global install must
 * be visible in the same output as the result it produced.
 */
async function withUpgradeSuggestion(
  cwd: string,
  result: string | null,
  fallback: () => Promise<string>,
): Promise<string> {
  if (!result) return fallback()
  const upgrade = await getUpgradeSuggestion(cwd)
  return upgrade ? `${result}\n${upgrade}` : result
}

function gateCheckTool(directory: string) {
  return tool({
    description: "Run xp-gate quality gates (Gate 4 + Gate 6) on a file or directory. Prefers global xp-gate CLI; falls back to direct checker source.",
    args: {
      path: z.string().describe("File or directory path (absolute or relative to workspace)"),
      gates: z.array(z.string()).optional().describe("Optional gate subset (e.g. ['principles', 'arch'])"),
    },
    async execute(args, ctx) {
      const cwd = ctx.directory || directory
      const target = resolveTarget(args.path, cwd)
      const gates = safeGateNames(args.gates)
      const gatesArgs = gates.length > 0 ? ["--gates", gates.join(",")] : []
      return withUpgradeSuggestion(cwd, await runXpGateArgv(["check", target, ...gatesArgs], cwd),
        () => runArgv("node", [`${directory}/src/npm-package/bin/xp-gate.js`, "check", target, ...gatesArgs], cwd))
    },
  })
}

function gatePrinciplesTool(directory: string) {
  return tool({
    description: "Run Clean Code + SOLID principles checker (Gate 4 standalone) on a file or directory.",
    args: {
      path: z.string().describe("Source file or directory path to check"),
    },
    async execute(args, ctx) {
      const cwd = ctx.directory || directory
      const target = resolveTarget(args.path, cwd)
      return withUpgradeSuggestion(cwd, await runXpGateArgv(["principles", target], cwd),
        () => runArgv("npx", ["-y", "tsx", `${directory}/src/principles/index.ts`, "--files", target, "--format", "console"], cwd))
    },
  })
}

function gateArchTool(directory: string) {
  return tool({
    description:
      "Run architecture validation (Gate 6 standalone) on the repository with the pinned local @archlinter/cli built-in rules and baseline ratchet.",
    args: {
      config: z
        .string()
        .optional()
        .describe(
          "Optional architecture config file (opts into archlint --config; pre-0.16 schemas are rejected by archlint itself)",
        ),
    },
    async execute(args, ctx) {
      const cwd = ctx.directory || directory
      // #447: default to the built-in-rules path — no --config. Forcing
      // `--config architecture.yaml` hit the pre-0.16 schema archlint rejects.
      //
      // ARGV, like the other two tools: `args.config` reached a shell string here and was
      // never quoted, so a value with a `;` ran as a second command. Two seats found it on
      // the same batch after the identical fix landed for `gate-check` and `principles`
      // (review CI-01), which is the argument for fixing a pattern everywhere at once.
      const archArgs = args.config ? ["arch", "--use-config", args.config] : ["arch"]
      const directArgs = ["-y", "@archlinter/cli", "scan", "."]
      if (args.config) directArgs.push("--config", args.config)
      return withUpgradeSuggestion(
        cwd,
        await runXpGateArgv(archArgs, cwd),
        () => runArgv("npx", directArgs, cwd),
      )
    },
  })
}

/**
 * Render a stored model value for display.
 *
 * The column holds JSON (`{providerID, id}`), but older rows hold a bare string, and
 * showing that verbatim is more useful than "unknown".
 */
function describeModel(raw: string): string {
  if (!raw) return "unknown"
  try {
    const parsed = JSON.parse(raw)
    return `${parsed.providerID || "?"}/${parsed.id || "?"}`
  } catch {
    return raw
  }
}
function readCurrentSessionModel(dbPath: string, sessionId: string): string {
  try {
    // execFileSync, NOT execSync (#639). `sessionId` comes from the caller's
    // argument, and the previous form interpolated it into a shell string:
    //
    //   `sqlite3 "${dbPath}" "SELECT model FROM session WHERE id = '${escapedId}'"`
    //
    // Escaping only the SQL single quote left every SHELL metacharacter live --
    // a session id containing `"`, `$( )` or a backtick escaped the quoting and
    // executed. Passing argv as an array removes the shell from the path
    // entirely, so no escaping is needed or possible to get wrong.
    //
    // The SQL single quote is still escaped: that is a SQL concern, not a shell
    // one, and it survives the move to argv unchanged.
    const escapedId = sessionId.replace(/'/g, "''")
    const sql = `SELECT model FROM session WHERE id = '${escapedId}'`
    const currentRaw = execFileSync("sqlite3", [dbPath, sql], {
      encoding: "utf8",
      timeout: SQLITE_TIMEOUT_MS,
    }).trim()
    return describeModel(currentRaw)
  } catch {
    return "unknown"
  }
}

function writeSessionModel(dbPath: string, sessionId: string, modelJson: string): void {
  const escapedId = sessionId.replace(/'/g, "''")
  const escapedModel = modelJson.replace(/'/g, "''")
  const sql = `UPDATE session SET model = '${escapedModel}', time_updated = ${Date.now()} WHERE id = '${escapedId}'`
  try {
    // execFileSync, NOT execSync: `dbPath` was interpolated into a shell string with
    // only double quotes for protection, so a path containing `"` or `$()` broke out
    // into shell (semgrep security-audit flagged it as a command-injection sink).
    // Passing the arguments as an array removes the shell from the picture entirely.
    execFileSync("sqlite3", [dbPath, sql], { timeout: SQLITE_TIMEOUT_MS })
  } catch (err) {
    // Contract is to propagate: the caller renders the failure as
    // "Session reload failed: <message>". Wrapped so the IO sits inside
    // error handling (Boy Scout), not to swallow anything.
    throw err
  }
}

// Boy Scout (#447): the tool's execute() body inlined 40+ lines at 5 brace
// levels (tool → execute → try → JSON.stringify options). The logic lives at
// module scope; execute() is pure wiring.
/**
 * The config a session-model reload needs, or the reason it cannot proceed.
 *
 * Split out of `reloadSessionModel` (CCN 14): the function was six preconditions
 * plus one action, and each precondition owns a distinct diagnostic. Keeping them
 * as one linear chain made the failure paths hard to read and impossible to test
 * individually; returning a discriminated result lets the caller stay flat.
 */
type ReloadInputs =
  | { ok: true; dbPath: string; providerID: string; modelID: string }
  | { ok: false; reason: string }

/** Whether `readSisyphusModel` returned a failure message rather than a model id. */
function isReloadFailure(model: unknown): model is string {
  return typeof model === "string" && model.startsWith("Session reload failed")
}
/**
 * Split `provider/model` into its two halves, or null when it is not that shape.
 *
 * Split on the FIRST slash: model ids may themselves contain slashes
 * (`openrouter/anthropic/claude`), so splitting on the last would report the wrong
 * provider.
 */
function splitModelRef(model: string): { providerID: string; modelID: string } | null {
  const at = model.indexOf("/")
  if (at === -1) return null
  return { providerID: model.substring(0, at), modelID: model.substring(at + 1) }
}
/**
 * The prerequisite that is missing, or null when everything is in place.
 *
 * A reload needs BOTH the session database and the provider config; naming which one
 * is absent is what turns "reload failed" into something the user can fix.
 */
function missingReloadInput(path: string, what: string): string | null {
  if (existsSync(path)) return null
  return `Session reload failed: ${what} not found at ${path}`
}

function readReloadInputs(): ReloadInputs {
  const dbPath = join(homedir(), ".local", "share", "opencode", "opencode.db")
  const missingDb = missingReloadInput(dbPath, "OpenCode database")
  if (missingDb) return { ok: false, reason: missingDb }

  const omoConfigPath = join(homedir(), ".config", "opencode", "oh-my-openagent.json")
  const missingConfig = missingReloadInput(omoConfigPath, "oh-my-openagent.json")
  if (missingConfig) return { ok: false, reason: missingConfig }

  const parsed = parseOmoConfig(omoConfigPath)
  if (typeof parsed === "string") return { ok: false, reason: parsed }

  const model = resolveReloadModel(parsed)
  if (typeof model === "string") return { ok: false, reason: model }
  return { ok: true, dbPath, providerID: model.providerID, modelID: model.modelID }
}

/**
 * The provider/model pair to reload onto, or the REASON it cannot be resolved.
 *
 * Two failure shapes are collapsed into the string return: `readSisyphusModel` reports its
 * own failures as a message, and a model ref that is not `provider/model` cannot be split.
 * Both are "tell the user why" with no partial result to salvage.
 */
function resolveReloadModel(parsed: unknown): { providerID: string; modelID: string } | string {
  // `parsed` is a JSON document read from a file, so its shape is only known at runtime;
  // the reader guards every field it touches and returns a message on any mismatch.
  const model = readSisyphusModel(parsed as Record<string, unknown>)
  // A string that does not start with the failure prefix is a model id.
  if (isReloadFailure(model)) return model
  const split = splitModelRef(model)
  if (split) return split
  return `Session reload failed: model "${model}" is not in provider/model format`
}

/** The parsed config object, or the failure message. */
function parseOmoConfig(path: string): Record<string, unknown> | string {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return "Session reload failed: could not parse oh-my-openagent.json: " + msg
  }
}

/** The configured sisyphus model id, or the failure message. */
function readSisyphusModel(config: Record<string, unknown>): string {
  const agents = config?.["agents"] as Record<string, { model?: string }> | undefined
  const model = agents?.["sisyphus"]?.["model"]
  if (!model || typeof model !== "string") {
    return "Session reload failed: could not find sisyphus.model in oh-my-openagent.json"
  }
  return model
}

function reloadSessionModel(sessionId: string): string {
  const inputs = readReloadInputs()
  if (!inputs.ok) return inputs.reason

  const { dbPath, providerID, modelID } = inputs
  const oldModel = readCurrentSessionModel(dbPath, sessionId)
  try {
    writeSessionModel(dbPath, sessionId, JSON.stringify({ id: modelID, providerID }))
    return `Session model reloaded: ${oldModel} → ${providerID}/${modelID}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return `Session reload failed: ${msg}`
  }
}

function sessionReloadModelTool() {
  return tool({
    description: "Reload session model from config. After switching provider configs (opencode.json + oh-my-openagent.json via switch-coding-plan.sh), updates the session model in OpenCode DB to match the new config. This ensures restarted sessions use the current provider/model.",
    args: {
      sessionId: z.string().optional().describe("Session ID to reload (defaults to current session)"),
    },
    async execute(args, ctx) {
      return reloadSessionModel(args.sessionId || ctx.sessionID)
    },
  })
}

// Boy Scout (#447): same treatment as reloadSessionModel — logic at module
// scope, execute() is pure wiring.
/** Longest title the OpenCode UI renders without truncating on its own terms. */
const MAX_SESSION_TITLE = 120;

/**
 * Escape a value for a single-quoted SQL literal.
 *
 * Doubling the quote is what SQLite understands as an embedded quote; anything
 * fancier would still have to agree with it.
 */
function sqlLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * The title to use for this rename.
 *
 * `||` rather than `??` on purpose: an explicitly EMPTY title falls back to
 * auto-generation, matching the original if/else. Both "not given" and "given as
 * nothing" mean the caller wants a generated one.
 *
 * @returns the trimmed title, or null when none could be produced
 */
function resolveSessionTitle(dbPath: string, sessionId: string, newTitle?: string): string | null {
  const title = newTitle || generateSessionTitle(dbPath, sessionId)
  if (!title || title.trim().length === 0) return null
  return title.trim().substring(0, MAX_SESSION_TITLE)
}

function renameSession(sessionId: string, newTitle?: string): string {
  const dbPath = join(homedir(), ".local", "share", "opencode", "opencode.db")
  if (!existsSync(dbPath)) {
    return "Session rename failed: OpenCode database not found at " + dbPath
  }

  const trimmed = resolveSessionTitle(dbPath, sessionId, newTitle)
  if (!trimmed) {
    return "Session rename failed: could not generate a title (no user messages found)"
  }

  const sql = `UPDATE session SET title = '${sqlLiteral(trimmed)}', `
    + `time_updated = ${Date.now()} WHERE id = '${sqlLiteral(sessionId)}'`
  try {
    execFileSync("sqlite3", [dbPath, sql], { timeout: SQLITE_TIMEOUT_MS })
    return `Session renamed to: "${trimmed}"`
  } catch (err) {
    return `Session rename failed: ${err instanceof Error ? err.message : String(err)}`
  }
}

function sessionRenameTool() {
  return tool({
    description: "Rename an OpenCode session. When called without newTitle, analyzes the session's recent conversation and auto-generates a descriptive title based on the work done.",
    args: {
      sessionId: z.string().optional().describe("Session ID to rename (defaults to current session)"),
      newTitle: z.string().optional().describe("New session title. If omitted, auto-generate from conversation content."),
    },
    async execute(args, ctx) {
      return renameSession(args.sessionId || ctx.sessionID, args.newTitle)
    },
  })
}

export const XpGatePlugin = async (input: OpenCodePluginInput) => {
  const { directory } = input

  return {
    tool: {
      "gate-check": gateCheckTool(directory),
      "gate-principles": gatePrinciplesTool(directory),
      "gate-arch": gateArchTool(directory),
      "session-reload-model": sessionReloadModelTool(),
      "session-rename": sessionRenameTool(),
    },
    "chat.message": async (_input: { message: string }) => {
      if (!checked) {
        checked = true
        const msg = await runBackgroundUpdates(directory).catch(() => null)
        // Primary notification: upgrade-notice.json → TUI sidebar banner
        // Fallback: stderr for users without TUI panel registered
        if (msg) process.stderr.write(`${msg}\n`)
      }
    },
  }
}

/**
 * The plugin module, shaped for BOTH OpenCode generations (#639).
 *
 * v1 read `server`. v2 validates the default export against a schema that
 * requires `id` plus exactly one of `effect` / `setup`, and rejects anything
 * else outright:
 *
 *   PluginModule.LoadError: Plugin must export a default definition with an id
 *   and an effect or setup function.
 *   (cause: SchemaError(Missing key at ["default"]["effect"] / ["default"]["setup"]))
 *
 * The failure mode is total, not partial: the plugin does not load at all, so
 * `gate-check` / `gate-principles` / `gate-arch` simply vanish from v2 sessions
 * and every startup prints a load error.
 *
 * `setup` and the v1 `server` take the same input and return the same shape, so
 * the same function serves both keys. Both are exported deliberately: dropping
 * `server` would break every v1 user on upgrade, which is a migration nobody
 * asked for. `pluginModule` is not frozen, so this stays a plain object literal
 * that both runtimes can read.
 */
const pluginModule = {
  id: "xp-gate",
  server: XpGatePlugin,
  setup: XpGatePlugin,
}

/**
 * Internals exposed for the test suite.
 *
 * This module had 560 lines and 27 functions with no tests at all, so nothing
 * could be changed safely -- including the CCN=48 update callback. The pure
 * helpers are re-exported here so their behaviour can be pinned (REQ-625)
 * before and after the refactor that brings the complexity down.
 *
 * Not part of the plugin's public surface: the host loads `default`, and nothing
 * here is a tool or a hook.
 */
export const __test = {
  semverLt,
  readCache,
  writeCache,
  extractTitleFromText,
  runCmd,
  runXpGate,
  getUpgradeSuggestion,
  getLocalXpGateVersion,
  checkXpGateUpdate,
  checkPluginUpdate,
  runBackgroundUpdates,
  reloadSessionModel,
  renameSession,
  XP_GATE_CACHE_FILE,
  OPENCODE_CACHE_FILE,
}

export default pluginModule
