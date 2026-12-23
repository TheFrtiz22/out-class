import type { ApplicantCells, ExportTable } from "@/lib/club-exports"
import { clubExportKinds, clubExportLabels, type ClubExportKind } from "@/lib/club-exports-access"
import { decisionGroups } from "@/lib/application-decisions"
import { applicationStatusLabels } from "@/lib/application-status"
import { dayKeyIn, resolveTimeZone } from "@/lib/time-format"
import { TIMEZONE_NAMES } from "@/lib/timezones"
import type { WorkbookCell, WorkbookColumn, WorkbookSheet } from "@/lib/xlsx"

/**
 * How the "Export several…" Excel workbook is laid out. It only arranges what each export already
 * produced (lib/club-exports.ts): tab order, the shared leading columns of the applicant tabs, row
 * order, column widths, real dates, and a Summary tab counted from the rows in the workbook. It
 * reads no data of its own. The CSV downloads never pass through here.
 */

/** Tab order, whatever order the exports were ticked in. Summary goes first when a recruiting export is included.
 * An export kind added later and not placed here still gets its tab, after these. */
const placedTabs: readonly ClubExportKind[] = ["applicants", "voting-results", "answers", "decision-sheet", "interview-schedule", "interview-results", "reviewer-scores", "decisions", "roster", "attendance", "rsvps"]
export const workbookTabOrder: readonly ClubExportKind[] = [...placedTabs, ...clubExportKinds.filter(kind => !placedTabs.includes(kind))]
/** The applicant tabs. Each starts with `applicantLeadHeader`. */
export const recruitingExportKinds: readonly ClubExportKind[] = ["applicants", "voting-results", "answers", "decision-sheet", "decisions"]
export const applicantLeadHeader = ["Last name", "First name", "Computing ID", "Email", "Round", "Status", "Outcome"] as const
/** The Summary counts come from one tab: the first of these that was ticked. */
const summarySources: { kind: ClubExportKind; label: string }[] = [
  { kind: "applicants", label: "Applicants tab" }, { kind: "answers", label: "Answers tab" },
  { kind: "decision-sheet", label: "Decision sheet tab (applicants waiting for a decision)" },
  { kind: "voting-results", label: "Voting results tab (applicants in a voting session)" },
]

type ColumnType = "name" | "computingId" | "email" | "short" | "text" | "long" | "number" | "date" | "dateTime" | "id"
/** Narrowest and widest a column of each type may be, in characters. Long text wraps at its widest. */
const columnWidths: Record<ColumnType, { min: number; max: number; wrap?: boolean }> = {
  name: { min: 14, max: 26 }, computingId: { min: 14, max: 16 }, email: { min: 24, max: 36 }, short: { min: 12, max: 26 },
  text: { min: 12, max: 40 }, long: { min: 30, max: 60, wrap: true }, number: { min: 10, max: 14 },
  date: { min: 13, max: 13 }, dateTime: { min: 18, max: 18 }, id: { min: 38, max: 38 },
}
const leadTypes: ColumnType[] = ["name", "name", "computingId", "email", "short", "short", "short"]
const fixedTypes: Record<string, ColumnType> = {
  "First name": "name", "Last name": "name", "Computing ID": "computingId", Email: "email", "OutClass ID": "id",
  "Grad year": "number", "Average score": "number", "Reviews submitted": "number",
  Submitted: "date", "Meeting date": "date", "Event date": "date", "Checked in": "dateTime", "RSVP at": "dateTime",
  Exec: "short", "Recruitment cycle": "short", "Final outcome": "short", "Decided without a vote": "short", Note: "long",
}
/** The type of one of a tab's own columns. Answer columns are found by position: a question can be called anything. */
function ownColumnType(kind: ClubExportKind, header: string, position: number): ColumnType {
  if (kind === "answers") return position === 0 ? "id" : "long"
  if (kind === "voting-results") return /^Pass \d+: (Pass|Not pass|Hold)$/.test(header) ? "number" : /^Pass \d+: Outcome$/.test(header) ? "short" : fixedTypes[header] ?? "text"
  return fixedTypes[header] ?? "text"
}

const byName = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" })
/** Last name, then first name. A row without a last name goes after the named ones; a blind-round row sorts by its anonymous label. */
function comparePeople(a: { lastName: string; firstName: string }, b: { lastName: string; firstName: string }) {
  if (!a.lastName !== !b.lastName) return a.lastName ? -1 : 1
  return byName(a.lastName, b.lastName) || byName(a.firstName, b.firstName)
}
/** Sorted by `key`, keeping the export's own order between equal names. */
function sortRows<T>(rows: T[], key: (row: T) => { lastName: string; firstName: string }) {
  return rows.map((row, index) => ({ row, index })).sort((a, b) => comparePeople(key(a.row), key(b.row)) || a.index - b.index).map(entry => entry.row)
}

/** The wall-clock time of an instant in a zone, as a Date whose UTC fields hold it (what lib/xlsx.ts writes). */
function wallClock(value: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(value).map(part => [part.type, Number(part.value)]))
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second))
}
/** Text the exports write for a day ("2026-12-18") or an instant (ISO) becomes a real date; anything else is left as written. */
function typedCell(value: WorkbookCell, type: ColumnType, timeZone: string): WorkbookCell {
  if (typeof value !== "string" || !value) return value
  if (type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) { const day = new Date(`${value}T00:00:00Z`); return Number.isFinite(day.getTime()) ? day : value }
  if (type === "dateTime" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)) { const at = new Date(value); return Number.isFinite(at.getTime()) ? wallClock(at, timeZone) : value }
  return value
}
/** Wide enough for the header and the longest line, within the limits of the column's type. */
function column(type: ColumnType, header: string, cells: WorkbookCell[]): WorkbookColumn {
  const { min, max, wrap } = columnWidths[type]
  let longest = header.length
  if (type !== "date" && type !== "dateTime") for (const value of cells) {
    if (longest >= max) break
    if (typeof value === "string") for (const line of value.split("\n")) longest = Math.max(longest, line.length)
    else if (typeof value === "number") longest = Math.max(longest, String(value).length)
  }
  return { width: Math.min(max, Math.max(min, longest + 2)), ...(wrap ? { wrap } : {}), ...(type === "date" || type === "dateTime" ? { format: type } : {}) }
}
/** A table tab from typed columns: converts date text, then sizes each column. */
function tableSheet(name: string, columns: { header: string; type: ColumnType }[], rows: WorkbookCell[][], timeZone: string): WorkbookSheet {
  const typed = rows.map(row => row.map((value, c) => typedCell(value, columns[c]?.type ?? "text", timeZone)))
  return { name, header: columns.map(c => c.header), rows: typed, columns: columns.map((c, index) => column(c.type, c.header, typed.map(row => row[index]))) }
}

/** An applicant tab: the shared columns, then the export's remaining columns in their own order; rows by last name, then first name. */
function applicantSheet(kind: ClubExportKind, table: ExportTable, timeZone: string) {
  const people = table.applicants ?? [], shared = new Set(table.shared ?? [])
  const own = table.header.map((header, index) => ({ header, index })).filter(c => !shared.has(c.index))
  const rows = sortRows(table.rows.map((row, r) => ({ row, person: people[r] })), entry => entry.person ?? { lastName: "", firstName: "" })
    .map(({ row, person }) => [person?.lastName ?? "", person?.firstName ?? "", person?.computingId ?? "", person?.email ?? "", person?.round ?? "", person?.status ?? "", person?.outcome ?? "",
      ...own.map(c => row[c.index])])
  return tableSheet(clubExportLabels[kind], [
    ...applicantLeadHeader.map((header, c) => ({ header, type: leadTypes[c] })),
    ...own.map((c, position) => ({ header: c.header, type: ownColumnType(kind, c.header, position) })),
  ], rows, timeZone)
}

/** The roster: the same person columns first, then its own; rows by last name, then first name. */
function rosterSheet(table: ExportTable, timeZone: string) {
  const lead = ["Last name", "First name", "Computing ID", "Email"].map(header => table.header.indexOf(header)).filter(index => index >= 0)
  const order = [...lead, ...table.header.map((_, index) => index).filter(index => !lead.includes(index))]
  const last = table.header.indexOf("Last name"), first = table.header.indexOf("First name")
  const rows = sortRows(table.rows, row => ({ lastName: String(row[last] ?? ""), firstName: String(row[first] ?? "") })).map(row => order.map(index => row[index]))
  return tableSheet(clubExportLabels.roster, order.map(index => ({ header: table.header[index], type: fixedTypes[table.header[index]] ?? "text" })), rows, timeZone)
}

/** A tab kept exactly as its export wrote it, columns and order: the interview schedule is a sheet the
 * club fills in and uploads back, so its date and time cells stay the text the upload reads. */
function plainSheet(kind: ClubExportKind, table: ExportTable, timeZone: string) {
  return tableSheet(clubExportLabels[kind], table.header.map(header => {
    const type = fixedTypes[header] ?? "text"
    return { header, type: type === "date" || type === "dateTime" || type === "number" ? "text" as const : type }
  }), table.rows, timeZone)
}

/** Interview results keep their order (round, applicant, then when each review was submitted); the submitted time is in the reader's zone, named in the header. */
const interviewResultTypes: ColumnType[] = ["id", "computingId", "name", "name", "short", "name", "dateTime", "short", "long", "long", "long"]
function interviewResultsSheet(table: ExportTable, timeZone: string) {
  const zone = TIMEZONE_NAMES[timeZone]?.generic ?? timeZone
  return tableSheet(clubExportLabels["interview-results"], table.header.map((header, c) => {
    const type = interviewResultTypes[c] ?? "text"
    return { header: type === "dateTime" ? `${header} (${zone})` : header, type }
  }), table.rows, timeZone)
}

/** Reviewer scores keep their order (round, applicant, then when each review was submitted): the fixed columns, one
 * number column per grading category, then the note. The submitted time is in the reader's zone, named in the header. */
const reviewerScoreTypes: ColumnType[] = ["id", "computingId", "name", "name", "short", "name", "dateTime", "short"]
function reviewerScoresSheet(table: ExportTable, timeZone: string) {
  const zone = TIMEZONE_NAMES[timeZone]?.generic ?? timeZone, last = table.header.length - 1
  return tableSheet(clubExportLabels["reviewer-scores"], table.header.map((header, c) => {
    const type: ColumnType = c === last ? "long" : reviewerScoreTypes[c] ?? "short"
    return { header: type === "dateTime" ? `${header} (${zone})` : header, type }
  }), table.rows, timeZone)
}

/** Attendance and RSVPs keep their order (by meeting, then time). Times are in the reader's zone, named in the header. */
function eventSheet(kind: ClubExportKind, table: ExportTable, timeZone: string) {
  const zone = TIMEZONE_NAMES[timeZone]?.generic ?? timeZone
  return tableSheet(clubExportLabels[kind], table.header.map(header => {
    const type = fixedTypes[header] ?? "text"
    return { header: type === "dateTime" ? `${header} (${zone})` : header, type }
  }), table.rows, timeZone)
}

function countBy(values: string[], order: readonly string[]) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  const known = order.filter(value => counts.has(value))
  return [...known, ...[...counts.keys()].filter(value => !known.includes(value)).sort(byName)].map(value => [value, counts.get(value)!] as [string, number])
}
const statusOrder = ["SUBMITTED", "IN_REVIEW", "INTERVIEWING", "WAITLISTED", "ACCEPTED", "REJECTED"].map(code => applicationStatusLabels[code])

/** Club, round, export date, then how many applicants by round, by outcome and by status, counted from one tab's rows. */
function summarySheet(input: { clubName: string; round: string | null; exportedOn: string; source: { label: string; applicants: ApplicantCells[] }; roundOrder: readonly string[] }): WorkbookSheet {
  // A voting tab lists an applicant once per session: count each applicant once.
  const applicants = [...new Map(input.source.applicants.map(a => [a.id, a])).values()]
  const hidden = "Not shown"
  const rows: WorkbookCell[][] = [
    ["Export summary"],
    ["Club", input.clubName],
    ["Round", input.round ?? "All rounds"],
    ["Exported", new Date(`${input.exportedOn}T00:00:00Z`)],
    ["Applicants", applicants.length],
    ["Counted from", input.source.label],
  ]
  const headingRows: number[] = []
  const section = (title: string, counts: [string, number][]) => {
    rows.push([]); headingRows.push(rows.length); rows.push([title, "Applicants"])
    for (const [label, count] of counts) rows.push([label, count])
  }
  section("Round", countBy(applicants.map(a => a.round || "No round"), input.roundOrder))
  // Every decision group is listed, so a zero is visible.
  const outcomes = countBy(applicants.map(a => a.group || hidden), [])
  section("Outcome", [...decisionGroups.map(g => [g.label, outcomes.find(([label]) => label === g.label)?.[1] ?? 0] as [string, number]), ...outcomes.filter(([label]) => label === hidden)])
  section("Status", countBy(applicants.map(a => a.status || hidden), statusOrder))
  const widest = Math.max(...rows.map(row => typeof row[1] === "string" ? row[1].length : 0))
  return { name: "Summary", rows, titleRow: 0, headingRows, columns: [{ width: 28 }, { width: Math.min(60, Math.max(16, widest + 2)), format: "date" }] }
}

export type WorkbookExport = { kind: ClubExportKind; table: ExportTable }
/** Every tab of the workbook, in order. `round` is the round the recruiting tabs were narrowed to, if any. */
export function exportWorkbookSheets(input: { exports: WorkbookExport[]; clubName: string; round?: string | null; roundOrder?: readonly string[]; timeZone?: string | null; now?: Date }): WorkbookSheet[] {
  const timeZone = resolveTimeZone(input.timeZone), now = input.now ?? new Date()
  const chosen = workbookTabOrder.flatMap(kind => input.exports.filter(e => e.kind === kind))
  const sheets = chosen.map(({ kind, table }) => recruitingExportKinds.includes(kind) ? applicantSheet(kind, table, timeZone)
    : kind === "roster" ? rosterSheet(table, timeZone) : kind === "attendance" || kind === "rsvps" ? eventSheet(kind, table, timeZone)
    : kind === "interview-results" ? interviewResultsSheet(table, timeZone)
    : kind === "reviewer-scores" ? reviewerScoresSheet(table, timeZone) : plainSheet(kind, table, timeZone))
  const source = summarySources.map(s => ({ label: s.label, table: chosen.find(e => e.kind === s.kind)?.table })).find(s => s.table)
  if (!source) return sheets
  return [summarySheet({ clubName: input.clubName, round: input.round ?? null, exportedOn: dayKeyIn(now, timeZone),
    source: { label: source.label, applicants: source.table!.applicants ?? [] }, roundOrder: input.roundOrder ?? [] }), ...sheets]
}

/** One part of a file name: plain letters, digits and a few marks, so it is safe on Windows, macOS and in a download header. */
function fileNamePart(value: string, fallback: string) {
  const safe = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 _.()&'-]+/g, " ").replace(/\s+/g, " ")
    .slice(0, 50).replace(/^[ .'-]+|[ .'-]+$/g, "")
  return safe || fallback
}
/** "<club> - <round> - export - <date>.xlsx". The round ("All rounds" without a filter) is named only when a tab that takes a round is included. */
export function workbookFilename(input: { clubName: string; kinds: readonly ClubExportKind[]; round?: string | null; timeZone?: string | null; now?: Date }) {
  const recruiting = input.kinds.some(kind => recruitingExportKinds.includes(kind) || kind === "interview-schedule" || kind === "interview-results" || kind === "reviewer-scores")
  return [fileNamePart(input.clubName, "Club"), ...(recruiting ? [fileNamePart(input.round ?? "All rounds", "Round")] : []), "export",
    dayKeyIn(input.now ?? new Date(), resolveTimeZone(input.timeZone))].join(" - ") + ".xlsx"
}
