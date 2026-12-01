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
  major: "major",
  high: "major",
  minor: "minor",
  low: "minor",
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

/** The `### Findings` section's lines, up to the next heading. */
function findingsSection(report: string): string[] {
  const lines = report.split(/\r?\n/)
  const start = lines.findIndex((line) => /^#{1,3}\s*Findings\s*$/i.test(line))
  if (start === -1) return []
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,3}\s/.test(line))
  return end === -1 ? rest : rest.slice(0, end)
}

/** The table rows in a findings section, skipping headers and separators. */
function tableRows(section: readonly string[]): string[][] {
  const rows = section.filter((line) => line.trim().startsWith("|") && !isSeparator(line)).map(splitRow)
  // A header row names the columns; anything else is data.
  const hasHeader = rows.length > 0 && rows[0].some((cell) => /^id$/i.test(cell))
  return hasHeader ? rows.slice(1) : rows
}

/** `NONE` in any cell, or a lone NONE row, means the seat found nothing. */
function isNoneRow(cells: readonly string[]): boolean {
  if (cells.length === 1 && /^none$/i.test(cells[0])) return true
  return cells.every((cell) => cell === "" || /^none$/i.test(cell))
}

/** Map a seat's severity word onto ours; unknown words fall to `minor`. */
function severityOf(word: string): Severity {
  return SEVERITY_ALIASES[word.trim().toLowerCase()] ?? "minor"
}

/** A cell that names no location cannot be matched across rounds. */
function usableLocation(location: string): boolean {
  return location !== "" && location !== "-" && location !== "—"
}

/** Turn one row into a candidate, or null when it cannot be one. */
function rowToCandidate(row: RawRow, seat: string): CandidateFinding | null {
  if (!usableLocation(row.location)) return null
  if (row.description.trim() === "") return null
  return {
    seat,
    severity: severityOf(row.severity),
    title: row.description.trim(),
    location: row.location.trim(),
    fix: row.fix.trim(),
  }
}

/** Read the five columns positionally, the order the prompt asks for. */
function toRawRow(cells: readonly string[]): RawRow {
  return {
    id: cells[0] ?? "",
    severity: cells[1] ?? "",
    description: cells[2] ?? "",
    location: cells[3] ?? "",
    fix: cells[4] ?? "",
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
  const rows = tableRows(findingsSection(report))
  const candidates: CandidateFinding[] = []
  for (const cells of rows) {
    if (isNoneRow(cells)) continue
    const candidate = rowToCandidate(toRawRow(cells), seat)
    if (candidate !== null) candidates.push(candidate)
  }
  return candidates
}

/** The column order the prompt requires, for error messages and documentation. */
export const FINDINGS_COLUMNS = COLUMNS
