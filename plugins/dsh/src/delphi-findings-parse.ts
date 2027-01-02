/**
 * Read the findings a seat reported, out of its markdown `### Findings` table.
 *
 * The table already exists -- the prompt has always asked for
 * `ID | Severity | Description | Location | Fix` -- but nothing ever parsed it,
 * so every round re-derived its problems from prose and threw the table away.
 * This turns that table into the ledger's input.
 *
 * Parsing is deliberately forgiving about FORMAT and unforgiving about
 * MEANING: an unreadable row is dropped rather than guessed at, because a
 * finding invented by a parser is worse than one the seat never raised.
 *
 * @test REQ-DSH-016
 * @intent 把席位已经写在 Findings 表里的问题解析成结构化条目，
 *         让后续轮次能说"这条已关闭"而不是"我仍然反对"。
 * @covers AC-DSH-016-03
 */

import type { CandidateFinding, Severity } from "./delphi-finding.js"

/** One row of the seat's table, before it gets an identity. */
interface RawRow {
  readonly id: string
  readonly severity: string
  readonly description: string
  readonly location: string
  readonly fix: string
}

/** Column order the prompt asks for; a header may also be read by name. */
const COLUMNS = ["id", "severity", "description", "location", "fix"] as const

/** Severities as the seats spell them, mapped onto ours. */
const SEVERITY_ALIASES: Readonly<Record<string, Severity>> = {
  critical: "critical",
  blocker: "critical",
  fatal: "critical",
  "严重": "critical",
  "致命": "critical",
  major: "major",
  high: "major",
  minor: "minor",
  low: "minor",
  nit: "minor",
  info: "minor",
  trivial: "minor",
  "轻微": "minor",
  "次要": "minor",
}

/** Split a markdown table row into trimmed cells, dropping the empty edges. */
function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())
}

/** A separator row looks like `|---|---|` and carries no data. */
function isSeparator(line: string): boolean {
  return /^\|?\s*:?-{2,}/.test(line.trim())
}

const SECTION_HEADING = /^#{1,3}\s*(?:Findings|Remaining blocking issues)\s*$/i

/** Every protocol finding section (round 1: Findings; later rounds: Remaining blocking issues). */
function findingsSections(report: string): string[][] {
  const lines = report.split(/\r?\n/)
  const sections: string[][] = []
  let current: string[] | null = null
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) {
      if (current !== null) sections.push(current)
      current = SECTION_HEADING.test(line) ? [] : null
      continue
    }
    if (current !== null) current.push(line)
  }
  if (current !== null) sections.push(current)
  return sections
}

type Column = "id" | "severity" | "description" | "location" | "fix"
type ColumnMap = Record<Column, number>

const COLUMN_ALIASES: Readonly<Record<Column, readonly string[]>> = {
  id: ["id"],
  severity: ["severity", "严重度", "级别"],
  description: ["description", "描述"],
  location: ["location", "位置"],
  fix: ["fix", "修复"],
}

const POSITIONAL_COLUMNS: ColumnMap = { id: 0, severity: 1, description: 2, location: 3, fix: 4 }

/**
 * Map a header row to column indices by name, or null when the row is not a header.
 * A `State` column (used by later-round tables) is recognised and ignored, so it
 * cannot shift Description/Location into the wrong field.
 */
function headerMapping(cells: readonly string[]): ColumnMap | null {
  const mapping: ColumnMap = { id: -1, severity: -1, description: -1, location: -1, fix: -1 }
  let matched = false
  cells.forEach((cell, index) => {
    const word = cell.trim().toLowerCase()
    if (word === "state" || word === "状态") {
      matched = true
      return
    }
    for (const field of Object.keys(COLUMN_ALIASES) as Column[]) {
      if (COLUMN_ALIASES[field].includes(word)) {
        mapping[field] = index
        matched = true
      }
    }
  })
  return matched ? mapping : null
}

/** The table rows in a findings section, each paired with its column mapping. */
function tableRows(section: readonly string[]): Array<{ cells: string[]; map: ColumnMap }> {
  const rows = section.filter((line) => line.trim().startsWith("|") && !isSeparator(line)).map(splitRow)
  if (rows.length === 0) return []
  const header = headerMapping(rows[0])
  if (header !== null) return rows.slice(1).map((cells) => ({ cells, map: header }))
  return rows.map((cells) => ({ cells, map: POSITIONAL_COLUMNS }))
}

/**
 * Whether a row says "the seat found nothing".
 *
 * The row must SAY so: at least one cell is the literal `NONE`. An all-empty row
 * is not a NONE row -- it is a malformed data row, and treating it as "no
 * findings" would swallow a real problem silently, which is the failure this
 * whole module exists to prevent.
 */
function isNoneRow(cells: readonly string[]): boolean {
  const named = cells.filter((cell) => /^none$/i.test(cell.trim()))
  if (named.length === 0) return false
  return cells.every((cell) => cell.trim() === "" || /^none$/i.test(cell.trim()))
}

/**
 * Map a seat's severity word onto ours.
 *
 * Unknown words fail SAFE: a word this parser does not recognise is treated as
 * MAJOR, not minor. Defaulting to minor let a report escape blocking by spelling
 * "critical" in a way the table does not know, and the whole point of the ledger
 * is that a reported problem cannot be quietly downgraded. Defaulting to critical
 * would also be wrong -- one unrecognised word would block consensus outright.
 */
export function severityOf(word: string): Severity {
  return SEVERITY_ALIASES[word.trim().toLowerCase()] ?? UNKNOWN_SEVERITY
}

/** What an unrecognised severity word counts as; see `severityOf`. */
const UNKNOWN_SEVERITY: Severity = "major"

/** A cell that names no location cannot be matched across rounds. */
function usableLocation(location: string): boolean {
  return location !== "" && location !== "-" && location !== "—"
}

/** Turn one row into a candidate, or null when it cannot be one. */
/** A row without a location or a description cannot become a finding. */
function isUsableRow(row: RawRow): boolean {
  return usableLocation(row.location) && row.description.trim() !== ""
}

function rowToCandidate(row: RawRow, seat: string): CandidateFinding | null {
  if (!isUsableRow(row)) return null
  return {
    seat,
    severity: severityOf(row.severity),
    title: row.description.trim(),
    location: row.location.trim(),
    fix: row.fix.trim(),
  }
}

/** Read the columns through the header mapping (or the prompt's positional order). */
function toRawRow(cells: readonly string[], map: ColumnMap): RawRow {
  const at = (field: Column): string => {
    const index = map[field]
    return index >= 0 ? (cells[index] ?? "") : ""
  }
  return {
    id: at("id"),
    severity: at("severity"),
    description: at("description"),
    location: at("location"),
    fix: at("fix"),
  }
}

/**
 * The candidates a seat's report contains.
 *
 * Returns an empty array both for "the seat reported NONE" and for "there was no
 * table at all" -- the caller must not read either as approval, and
 * `parseVerdict` remains the only thing that decides a verdict.
 */
export function parseFindings(report: string, seat: string): CandidateFinding[] {
  const candidates: CandidateFinding[] = []
  for (const section of findingsSections(report)) {
    for (const { cells, map } of tableRows(section)) {
      if (isNoneRow(cells)) continue
      const candidate = rowToCandidate(toRawRow(cells, map), seat)
      if (candidate !== null) candidates.push(candidate)
    }
  }
  return candidates
}

/** The column order the prompt requires, for error messages and documentation. */
export const FINDINGS_COLUMNS = COLUMNS
