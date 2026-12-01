/**
 * The finding ledger: how a review's problems stop being written in prose.
 *
 * A Delphi review's cost is in its ROUNDS, and a round is wasted when a seat that
 * already reported a real problem keeps voting REQUEST_CHANGES after the problem
 * was fixed -- the binary verdict cannot say "still the same five issues, all
 * resolved". `parseVerdict` only knows two words, so the itemization lives here:
 * each problem is a finding with a stable identity, and identity is what lets a
 * later round say "this one is closed" instead of "I still disapprove".
 *
 * Why identity is not a hash of the title: the title is natural language, and
 * Chinese wording, punctuation and code snippets change between rounds. A hash
 * that moves takes the freeze with it -- silently, because nothing errors; the
 * review merely grows a round. So identity is a DETERMINISTIC MATCHER, pinned by
 * tests, not a hope that the model says it the same way twice.
 *
 * @test REQ-DSH-016
 * @intent 让"问题已修好"变成可判定的状态（条目已关闭），而不是靠席位改变措辞；
 *         并把字面稳定性从"模型措辞稳定"转移到"确定性匹配器"。
 * @covers AC-DSH-016-03
 */

import type { FindingEvidence } from "./delphi-evidence.js"

export type { FindingEvidence } from "./delphi-evidence.js"
export { validateEvidence } from "./delphi-evidence.js"
export type { EvidenceVerdict } from "./delphi-evidence.js"

/** How bad a finding is. Only critical and major block; minor never does. */
export type Severity = "critical" | "major" | "minor"

/**
 * Where a finding is in its life.
 *
 * `disproved` has no way back to `open` on purpose: disproving rests on a
 * measured command or a system-verified code fact, reopening rests on an
 * assertion, and an assertion must not overwrite a measurement. `resolved` CAN
 * reopen, because a fix can be reverted.
 */
export type FindingStatus = "open" | "resolved" | "disproved"

interface Scored {
  readonly finding: Finding
  readonly score: number
}

/** One problem reported by a seat, tracked across rounds. */
export interface Finding {
  /** Assigned by the matcher, never by the model. */
  readonly id: string
  /** The seat that raised it, or `"multi"` once two seats reported the same one. */
  readonly seat: string
  readonly severity: Severity
  readonly title: string
  /** Normalized file path, WITHOUT a line number: line numbers drift. */
  readonly location: string
  /** Lower-cased ASCII identifiers and backticked fragments; the secondary key. */
  readonly keywords: readonly string[]
  readonly fix: string
  readonly status: FindingStatus
  readonly evidence?: FindingEvidence
  readonly statusChangedAtRound: number
  /**
   * Every seat that raised this finding, in the order they did.
   *
   * `seat` alone collapses to "multi" once a second seat agrees, and "multi"
   * equals no role -- so a shared finding became impossible to settle and blocked
   * consensus forever. The owner SET is what the ledger closes against.
   */
  readonly raisedBy?: readonly string[]
  /**
   * Set when a candidate fell in the uncertain band next to a settled entry: it
   * got a NEW id (never merged on a guess) but names what it may belong to, so a
   * human can join them deliberately.
   */
  readonly candidateOf?: string
}

/** A finding the matcher is asked to identify, before an id has been decided. */
export interface CandidateFinding {
  readonly seat: string
  readonly severity: Severity
  readonly title: string
  readonly location: string
  readonly fix: string
}

/**
 * Outcome of matching one candidate against the ledger.
 *
 * `matchingDisproved` names the settled entry a candidate resembles closely
 * enough that minting a new id for it would be re-filing a disproved defect
 * under another path -- the caller must see it before treating the new id as
 * legitimate (design §2.2).
 */
export interface MatchOutcome {
  readonly finding: Finding
  readonly reused: boolean
  readonly matchingDisproved?: Finding
}

/** Identifiers shorter than this are noise (`if`, `for`, common locals). */
const MIN_KEYWORD_LEN = 4

/** Jaccard overlap at or above this on the SAME path means "the same finding". */
const SAME_ITEM_JACCARD = 0.5

/** Dice overlap that marks a no-keyword-overlap restatement of one defect. */
const REPHRASE_DICE = 0.75

/** Below two keywords, overlap carries no information. */
const MIN_KEYWORDS_FOR_MATCHING = 2

/** Near-identical wording across a MOVED path names the same defect. */
const CROSS_PATH_DICE = 0.9

/** Lower edge of the "uncertain" band: below the same-item bar, above noise. */
const UNCERTAIN_JACCARD = 0.4

/** Lower edge of the uncertain Dice band. */
const UNCERTAIN_DICE = 0.65

/** Width of the zero-padded numeric suffix in an id, e.g. `TC-01`. */
const ID_PAD = 2

/** Severity rank; higher blocks harder. */
const SEVERITY_RANK: Readonly<Record<Severity, number>> = { minor: 0, major: 1, critical: 2 }

/** Words that appear in every review and therefore identify nothing. */
const STOPWORDS = new Set([
  "the", "and", "that", "this", "with", "from", "when", "then", "than", "into",
  "does", "doesn", "should", "would", "could", "must", "cannot", "fail", "fails",
  "will", "have", "been", "also", "only", "case", "code", "file", "test", "tests",
])

/** Two upper-case letters naming the seat; unknown seats get `XX`. */
const SEAT_PREFIXES: Readonly<Record<string, string>> = {
  architecture: "AR",
  technical: "TC",
  feasibility: "FC",
}

/** What a brand-new entry starts as. */
const FRESH: Pick<Finding, "status" | "statusChangedAtRound"> = {
  status: "open",
  statusChangedAtRound: 0,
}

/**
 * Every fragment a title offers as a keyword candidate, lower-cased.
 *
 * Backticks are read first, then bare identifiers, so `restorePyproject(path)`
 * contributes both the whole fragment and its identifier.
 */
function keywordCandidates(title: string): string[] {
  const fragments = [...title.matchAll(/`([^`]+)`/g)].map((m) => m[1].toLowerCase())
  const identifiers = [...title.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map((m) => m[0].toLowerCase())
  return [...fragments, ...identifiers]
}

/** Whether a lower-cased fragment is specific enough to identify anything. */
function isDistinctive(word: string): boolean {
  return word.length >= MIN_KEYWORD_LEN && !STOPWORDS.has(word)
}

/**
 * The identifiers and backticked fragments in a title, lower-cased and deduped.
 *
 * ASCII only, deliberately: Chinese word segmentation is itself unstable, and an
 * unstable key on the secondary index reproduces the drift a hash would have.
 */
export function extractKeywords(title: string): string[] {
  return [...new Set(keywordCandidates(title).filter(isDistinctive))].sort()
}

/** Collapse the path forms that name one file into a single comparable string. */
function collapsePathForms(location: string): string {
  return location.replace(/^\.\//, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "")
}

/**
 * A location without its line number.
 *
 * Line numbers move when an unrelated line is inserted above, which would make
 * one finding look like two and defeat the freeze. The path is the stable part.
 */
export function normalizeLocation(location: string): string {
  return collapsePathForms(location.replace(/:\d+(?::\d+)?$/, ""))
}

/** Whether two keyword sets are both large enough for a ratio to mean anything. */
function comparable(a: readonly string[], b: readonly string[]): boolean {
  return a.length >= MIN_KEYWORDS_FOR_MATCHING && b.length >= MIN_KEYWORDS_FOR_MATCHING
}

/** How many of `b`'s words also appear in `a`. */
function sharedCount(a: readonly string[], b: readonly string[]): number {
  const left = new Set(a)
  return b.filter((word) => left.has(word)).length
}

/**
 * Jaccard overlap of two keyword sets (|intersection| / |union|).
 *
 * Returns 0 below the keyword minimum. The guard lives HERE, not only in the
 * caller: a one-keyword set has Jaccard 0 or 1 and nothing between, so a public
 * score reporting 1.0 for two identical single words invites exactly the caller
 * that merges on it.
 */
export function keywordOverlap(a: readonly string[], b: readonly string[]): number {
  if (!comparable(a, b)) return 0
  return sharedCount(a, b) / new Set([...a, ...b]).size
}

/** Dice coefficient of two keyword sets; the rephrase detector. */
/**
 * Dice overlap of two keyword sets; the rephrase detector.
 *
 * Refuses below the keyword minimum for the same reason `keywordOverlap` does:
 * one shared keyword gives Dice 2*1/(1+1) = 1.0, which clears every bar this
 * module has. Measured -- without this guard, EVERY single-keyword finding looked
 * like a re-filing of every disproved one, and the freeze could not be trusted.
 */
function keywordDice(a: readonly string[], b: readonly string[]): number {
  if (!comparable(a, b)) return 0
  const total = new Set(a).size + new Set(b).size
  return total === 0 ? 0 : (2 * sharedCount(a, b)) / total
}

/** Whether a candidate and an entry name the same file. */
function samePath(candidate: CandidateFinding, existing: Finding): boolean {
  return normalizeLocation(candidate.location) === existing.location
}

/** Keywords for a candidate; a pure function of the title. */
function keywordsOf(candidate: CandidateFinding): string[] {
  return extractKeywords(candidate.title)
}

/** Same path and overlapping keywords at or above the same-item bar. */
function isSameItem(candidate: CandidateFinding, existing: Finding): boolean {
  const keys = keywordsOf(candidate)
  if (!comparable(keys, existing.keywords)) return false
  return samePath(candidate, existing) && keywordOverlap(keys, existing.keywords) >= SAME_ITEM_JACCARD
}

/** Same path, worded as a restatement of the same identifiers. */
function isRephrase(candidate: CandidateFinding, existing: Finding): boolean {
  const keys = keywordsOf(candidate)
  if (!comparable(keys, existing.keywords)) return false
  return samePath(candidate, existing) && keywordDice(keys, existing.keywords) >= REPHRASE_DICE
}

/** A settled-by-disproof entry this candidate may be re-filing elsewhere. */
function resemblesDisproved(candidate: CandidateFinding, ledger: readonly Finding[]): Finding | undefined {
  const keys = keywordsOf(candidate)
  return ledger.find(
    (e) => e.status === "disproved" && keywordDice(keys, e.keywords) >= CROSS_PATH_DICE,
  )
}

/**
 * The settled entry a candidate sits NEXT TO without clearing either bar.
 *
 * Returning it (instead of merging) is the "uncertain" outcome: a guess must not
 * join two findings, but a human should be told they may be the same.
 */
/** One entry's similarity to a candidate, or null when it clears neither bar. */
function uncertainScore(keys: readonly string[], entry: Finding): number | null {
  const jaccard = keywordOverlap(keys, entry.keywords)
  const dice = keywordDice(keys, entry.keywords)
  if (jaccard < UNCERTAIN_JACCARD && dice < UNCERTAIN_DICE) return null
  return Math.max(jaccard, dice)
}

/** Higher score wins; equal scores break on id so the choice is ledger-order independent. */
function isBetterMatch(score: number, finding: Finding, best: Scored | undefined): boolean {
  if (best === undefined) return true
  if (score !== best.score) return score > best.score
  return finding.id < best.finding.id
}

/**
 * The settled entry a candidate sits NEXT TO without clearing either merge bar.
 *
 * The BEST match wins, not the first one found: `candidateOf` is a hint a human
 * acts on, and pointing it at an arbitrary earlier entry makes the hint depend on
 * ledger order rather than on the code.
 */
function nearestUncertain(candidate: CandidateFinding, ledger: readonly Finding[]): Finding | undefined {
  const keys = keywordsOf(candidate)
  return ledger
    .filter((entry) => samePath(candidate, entry))
    .map((entry) => ({ finding: entry, score: uncertainScore(keys, entry) }))
    .reduce<Scored | undefined>(
      (best, row) => (row.score !== null && isBetterMatch(row.score, row.finding, best) ? { finding: row.finding, score: row.score } : best),
      undefined,
    )?.finding
}

/** Whether an id already belongs to this seat's prefix. */
function ownsPrefix(finding: Finding, prefix: string): boolean {
  return finding.id.startsWith(`${prefix}-`)
}

/** The numeric suffix of an id, or 0 when it has none. */
function idSuffix(finding: Finding): number {
  const parsed = Number(finding.id.split("-")[1])
  return Number.isFinite(parsed) ? parsed : 0
}

/** The next free id for a seat, e.g. `TC-01`. */
/**
 * The next free id for a seat, e.g. `TC-01`.
 *
 * Reduced rather than spread: `Math.max(0, ...ids)` passes one argument per
 * entry, and a long review (or a reused ledger) hits the engine's argument limit
 * as a RangeError at the one moment ids must still be assigned.
 */
function nextId(seat: string, ledger: readonly Finding[]): string {
  const prefix = SEAT_PREFIXES[seat] ?? "XX"
  const highest = ledger
    .filter((f) => ownsPrefix(f, prefix))
    .reduce((max, f) => Math.max(max, idSuffix(f)), 0)
  return `${prefix}-${String(highest + 1).padStart(ID_PAD, "0")}`
}

/** Only escalate: lowering a severity needs evidence, raising it does not. */
function highestSeverity(left: Severity | undefined, right: Severity): Severity {
  if (left === undefined) return right
  return SEVERITY_RANK[left] >= SEVERITY_RANK[right] ? left : right
}

/** Widest keyword set, so a later restatement still overlaps. */
function unionKeywords(candidate: CandidateFinding, reuse: Finding | undefined): string[] {
  if (reuse === undefined) return keywordsOf(candidate)
  return [...new Set([...reuse.keywords, ...keywordsOf(candidate)])].sort()
}

/**
 * The owner set after `seat` joins it: existing contributors, plus this one.
 *
 * A legacy entry without `raisedBy` falls back to its single `seat`, so a ledger
 * recorded before this field existed still closes correctly.
 */
function unionSeats(reuse: Finding, seat: string): string[] {
  const existing = reuse.raisedBy ?? (reuse.seat === "multi" ? [] : [reuse.seat])
  return [...new Set([...existing, seat])]
}

/** Whether a second, different seat has now reported the same finding. */
function reportedByOther(candidate: CandidateFinding, reuse: Finding | undefined): boolean {
  if (reuse === undefined || reuse.seat === "multi") return false
  return reuse.seat !== candidate.seat
}

/** `multi` once two seats agree on one id; otherwise the seat that owns it. */
function seatFor(candidate: CandidateFinding, reuse: Finding | undefined): string {
  if (reuse === undefined) return candidate.seat
  return reportedByOther(candidate, reuse) ? "multi" : reuse.seat
}

/** Status and history, deliberately carrying NO severity (see `buildFinding`). */
function historyOf(reuse: Finding | undefined): Pick<Finding, "status" | "statusChangedAtRound"> {
  if (reuse === undefined) return FRESH
  const { status, statusChangedAtRound } = reuse
  return { status, statusChangedAtRound }
}

/** The report fields: what the seat said, independent of any previous round. */
function reportFields(candidate: CandidateFinding): Pick<Finding, "title" | "location" | "fix"> {
  return {
    title: candidate.title,
    location: normalizeLocation(candidate.location),
    fix: candidate.fix,
  }
}

/** The fields that describe the finding itself, in both cases. */
function identityOf(candidate: CandidateFinding, reuse: Finding | undefined): Pick<Finding, "seat" | "title" | "location" | "keywords" | "fix"> {
  return {
    seat: seatFor(candidate, reuse),
    title: candidate.title,
    location: normalizeLocation(candidate.location),
    keywords: unionKeywords(candidate, reuse),
    fix: candidate.fix,
  }
}

/**
 * Build the entry for a candidate that reused `reuse`.
 *
 * `severity` is set from `highestSeverity` and NOT carried through `historyOf`:
 * a stored severity riding along with the status once made a "minor -> critical"
 * upgrade silently stay major.
 */
function restate(candidate: CandidateFinding, reuse: Finding): Finding {
  return {
    id: reuse.id,
    raisedBy: unionSeats(reuse, candidate.seat),
    ...identityOf(candidate, reuse),
    ...historyOf(reuse),
    severity: highestSeverity(reuse.severity, candidate.severity),
  }
}

/** The report half of a brand-new entry. */
function freshReport(candidate: CandidateFinding): Pick<Finding, "seat" | "title" | "location" | "keywords" | "fix"> {
  return {
    seat: candidate.seat,
    title: candidate.title,
    location: normalizeLocation(candidate.location),
    keywords: keywordsOf(candidate),
    fix: candidate.fix,
  }
}

/** Build the entry for a brand-new candidate. */
function fresh(candidate: CandidateFinding, ledger: readonly Finding[]): Finding {
  return {
    id: nextId(candidate.seat, ledger),
    ...freshReport(candidate),
    raisedBy: [candidate.seat],
    severity: candidate.severity,
    status: FRESH.status,
    statusChangedAtRound: FRESH.statusChangedAtRound,
  }
}

/** The new entry, annotated with the settled entry it may belong to. */
function withCandidateOf(finding: Finding, uncertain: Finding | undefined): Finding {
  if (uncertain === undefined) return finding
  return { ...finding, candidateOf: uncertain.id }
}

/**
 * Give a candidate its identity, reusing an existing id when it is the same
 * finding.
 *
 * The model's own `id` is never consulted: it is a hint for humans, and letting
 * it be authoritative would let a drifting model reset a frozen id by renaming
 * it.
 */
export function matchFinding(candidate: CandidateFinding, ledger: readonly Finding[]): MatchOutcome {
  const matched = ledger.find((e) => isSameItem(candidate, e) || isRephrase(candidate, e))
  if (matched) return { finding: restate(candidate, matched), reused: true }

  const settled = resemblesDisproved(candidate, ledger)
  const finding = withCandidateOf(fresh(candidate, ledger), nearestUncertain(candidate, ledger))
  if (settled === undefined) return { finding, reused: false }
  return { finding, reused: false, matchingDisproved: settled }
}

export type { SeatState } from "./delphi-seats.js"
export { blockingFindings, releaseSeats } from "./delphi-seats.js"
