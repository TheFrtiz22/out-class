import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"

/**
 * Attendance from a sign-in sheet: a meeting where people signed paper (or a shared form) instead of
 * scanning the QR code. A leader with "meetings.attendance" uploads the typed-up list; each row is
 * matched to an OutClass account by computing ID, then email, never by name. Ready rows are marked
 * present exactly as a QR check-in would (EventAttendance), under check-in's own eligibility rule.
 * Pure rules for the action and the tests.
 */
export const ATTENDANCE_SHEET_MAX_BYTES = 512 * 1024
export const ATTENDANCE_SHEET_MAX_ROWS = 1000

export type AttendanceInputRow = { rowNumber: number; computingId: string; email: string; name: string }
type Column = Exclude<keyof AttendanceInputRow, "rowNumber">
const aliases: Record<string, Column> = {
  computingid: "computingId", uvaid: "computingId", netid: "computingId", userid: "computingId",
  email: "email", emailaddress: "email", uvaemail: "email",
  name: "name", fullname: "name", firstname: "name", lastname: "name",
}
/** Other headings clubs type, by headingKey. They only fill in a kind the sheet has no exact heading for. */
const looseAliases: Record<string, Column> = {
  ...aliases,
  compid: "computingId", uvacomputingid: "computingId", uvacompid: "computingId", studentcomputingid: "computingId",
  computingidoremail: "computingId", computingidemail: "computingId", emailorcomputingid: "computingId", emailcomputingid: "computingId",
  uvaemailaddress: "email", studentemail: "email", studentemailaddress: "email", schoolemail: "email", schoolemailaddress: "email",
  universityemail: "email", virginiaemail: "email", youremail: "email", youruvaemail: "email",
}
/** Often a response number or a handle on another site, so read only when nothing else identifies people. */
const lastResort = new Set(["id", "username"])
/** A title or date may sit above the headings; they must start within this many lines. */
const HEADING_ROWS = 10
const headingKey = (header: string) => header.toLowerCase().replace(/\(.*\)/g, "").replace(/[^a-z0-9]/g, "")
const identifies = (column: Column | null) => column === "computingId" || column === "email"

const exactColumns = (headers: readonly string[]): (Column | null)[] =>
  headers.map(header => aliases[header.trim().toLowerCase().replace(/\(.*\)/g, "").replace(/[ _.-]/g, "")] ?? null)
/** Exact headings as they are, plus at most one looser heading for each kind that has none. A looser
 * heading never makes a sheet fail that its exact headings can read. */
function headingColumns(headers: readonly string[]): (Column | null)[] {
  const columns = exactColumns(headers), keys = headers.map(headingKey)
  const fill = (kind: Column, i: number) => { if (i >= 0 && !columns.includes(kind)) columns[i] = kind }
  for (const kind of ["computingId", "email", "name"] as const) fill(kind, keys.findIndex((key, i) => !columns[i] && looseAliases[key] === kind))
  if (!columns.some(identifies)) fill("computingId", keys.findIndex(key => lastResort.has(key)))
  return columns
}
/** The first line with a heading that identifies people; lines above it are a title. A line with only
 * "ID" or "Username" counts when no line has a clearer one. A later line never replaces a clear heading, so
 * someone's answer of "Email" in the rows isn't taken for the headings. */
function findHeadings(records: readonly string[][]) {
  const top = records.slice(0, HEADING_ROWS)
  const clear = top.findIndex(record => record.some((cell, i) => identifies(looseAliases[headingKey(cell)] ?? null) || identifies(exactColumns(record)[i])))
  return clear >= 0 ? clear : top.findIndex(record => headingColumns(record).some(identifies))
}

/** What the sheet has instead, from its fullest line near the top, so the leader knows what to rename. */
function noColumnMessage(records: readonly string[][]) {
  const cells = records.slice(0, HEADING_ROWS).map(record => record.map(cell => cell.trim()).filter(Boolean))
  const line = cells.reduce((best, next) => next.length > best.length ? next : best, [] as string[])
  const seen = line.slice(0, 5).map(cell => `“${cell.length > 30 ? `${cell.slice(0, 30)}…` : cell}”`)
  return `The sheet needs a Computing ID or Email column to match people.${seen.length ? ` Its headings look like ${seen.join(", ")}. Name the column with their IDs “Computing ID”.` : ""}`
}

/** Reads a sign-in sheet. Name columns are shown back for checking, never used to match. */
export function parseAttendanceSheet(text: string): AttendanceInputRow[] {
  const records = parseCsvRecords(text, { maxBytes: ATTENDANCE_SHEET_MAX_BYTES, maxRows: ATTENDANCE_SHEET_MAX_ROWS, maxColumns: 30,
    tooManyColumns: "The sheet has too many columns. Keep a Computing ID or Email column, and names if you like." })
  if (!records.length) throw new ActionError("The sheet is empty.")
  const headingRow = findHeadings(records)
  if (headingRow < 0) throw new ActionError(noColumnMessage(records))
  const columns = headingColumns(records[headingRow])
  records.splice(0, headingRow + 1)
  const ids = columns.filter(identifies)
  if (new Set(ids).size !== ids.length) throw new ActionError("The sheet has the same column twice. Keep one of each.")
  if (!records.length) throw new ActionError("The sheet has no rows.")
  return records.map((values, index) => {
    const row: AttendanceInputRow = { rowNumber: headingRow + index + 2, computingId: "", email: "", name: "" }
    columns.forEach((column, i) => {
      const value = (values[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "")
      if (column === "name") row.name = [row.name, value].filter(Boolean).join(" ")
      else if (column) row[column] = value
    })
    // An email typed under Computing ID, or an ID typed under Email, is read as what it is.
    if (row.computingId.includes("@") && !row.email.includes("@")) [row.computingId, row.email] = [row.email, row.computingId]
    else if (row.email && !row.email.includes("@") && !row.computingId) { row.computingId = row.email; row.email = "" }
    return row
  })
}

export type AttendanceRowStatus = "READY" | "ALREADY" | "SKIPPED" | "NOT_FOUND" | "DUPLICATE" | "NOT_ALLOWED"
export const attendanceStatusLabels: Record<AttendanceRowStatus, string> = {
  READY: "Will be marked present", ALREADY: "Already checked in", SKIPPED: "Blank row", NOT_FOUND: "Not found", DUPLICATE: "Listed twice", NOT_ALLOWED: "Can’t attend",
}
export type AttendancePerson = {
  userId: string
  attended: boolean
  /** Why check-in would refuse them at this meeting, if it would. */
  refusal: string | null
  /** The account's name, for signInNameDiffers only. It never leaves the server. */
  name?: { first: string; last: string } | null
}
export type AttendanceContext = {
  /** Accounts by lower-cased computing ID and by lower-cased sign-in email. */
  byComputingId: ReadonlyMap<string, AttendancePerson>
  byEmail: ReadonlyMap<string, AttendancePerson>
}
const NAME_WORDS = 8
const nameWords = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean)
/**
 * Whether the name typed on the sheet clearly isn't the matched account's: the sign of a mistyped computing
 * ID that belongs to someone else. Only a hint for the leader, never a reason to refuse. A shared last name
 * is enough to agree (people sign with nicknames); so is every typed word fitting, as in "Mia" or "Mia C."
 * Text too long to be one name isn't compared.
 */
export function signInNameDiffers(typed: string, account: { first: string; last: string } | null | undefined): boolean {
  const words = nameWords(typed), last = account ? nameWords(account.last) : [], known = account ? [...nameWords(account.first), ...last] : []
  if (!words.length || words.length > NAME_WORDS || !known.length) return false
  if (words.some(word => word.length > 1 && last.includes(word))) return false
  return !words.every(word => known.some(k => k.startsWith(word) || k.length > 2 && word.startsWith(k)))
}

/** A row as the server classifies it. Only `AttendanceSheetRow` (no account ID) goes to the browser.
 * `typedId` is the ID or email from the sheet when a name is shown in its place. */
export type AttendancePreviewRow = { rowNumber: number; status: AttendanceRowStatus; message: string; written: string; typedId: string; checkName: boolean; userId: string | null }
export type AttendanceSheetRow = Omit<AttendancePreviewRow, "userId">
/** The preview shows back only what the sheet said: never a profile name, membership or review status,
 * so an upload is not a way to look people up. */
export const attendanceSheetRows = (rows: readonly AttendancePreviewRow[]): AttendanceSheetRow[] => rows.map(({ userId: _userId, ...row }) => row)

export function classifyAttendanceSheet(rows: readonly AttendanceInputRow[], ctx: AttendanceContext): AttendancePreviewRow[] {
  const seen = new Map<string, number>()
  return rows.map(row => {
    const written = row.name || row.computingId || row.email || `Row ${row.rowNumber}`
    const typedId = row.name ? [row.computingId, row.email].filter(Boolean).join(" · ") : ""
    const out = (status: AttendanceRowStatus, message: string, userId: string | null = null, checkName = false): AttendancePreviewRow => ({ rowNumber: row.rowNumber, status, message, written, typedId, checkName, userId })
    if (!row.computingId && !row.email) return out("SKIPPED", row.name ? "Add their computing ID or email; names aren’t used to match." : "")
    const byId = row.computingId ? ctx.byComputingId.get(row.computingId.toLowerCase()) : undefined
    const byEmail = row.email ? ctx.byEmail.get(row.email.toLowerCase()) : undefined
    if (byId && byEmail && byId.userId !== byEmail.userId) return out("NOT_FOUND", "The computing ID and email belong to different accounts. Check this row.")
    const person = byId ?? byEmail
    if (!person) return out("NOT_FOUND", "No OutClass account has this computing ID or email. They may not have signed up yet.")
    const first = seen.get(person.userId)
    if (first) return out("DUPLICATE", `Same person as row ${first}.`, person.userId)
    seen.set(person.userId, row.rowNumber)
    if (person.refusal) return out("NOT_ALLOWED", person.refusal, person.userId)
    if (person.attended) return out("ALREADY", "Already marked present.", person.userId)
    // Asked only about people this button would mark present, and the answer is only yes or no.
    if (signInNameDiffers(row.name, person.name)) return out("READY", `Check this row. The name doesn’t match the account with this ${byId ? "computing ID" : "email"}.`, person.userId, true)
    return out("READY", "", person.userId)
  })
}

export function attendanceSheetSummary(rows: readonly AttendancePreviewRow[]) {
  return {
    ready: rows.filter(r => r.status === "READY").length, already: rows.filter(r => r.status === "ALREADY").length,
    checkNames: rows.filter(r => r.checkName).length,
    skipped: rows.filter(r => r.status === "SKIPPED").length, problems: rows.filter(r => ["NOT_FOUND", "DUPLICATE", "NOT_ALLOWED"].includes(r.status)).length,
  }
}
/** What confirm must find unchanged: exactly the people it will mark present (hashed by the action
 * before it reaches the browser). */
export const attendanceSheetPlanKey = (rows: readonly AttendancePreviewRow[]) =>
  JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.userId]))
