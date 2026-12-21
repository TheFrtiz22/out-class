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

/** Reads a sign-in sheet. Name columns are shown back for checking, never used to match. */
export function parseAttendanceSheet(text: string): AttendanceInputRow[] {
  const records = parseCsvRecords(text, { maxBytes: ATTENDANCE_SHEET_MAX_BYTES, maxRows: ATTENDANCE_SHEET_MAX_ROWS, maxColumns: 30,
    tooManyColumns: "The sheet has too many columns. Keep a Computing ID or Email column, and names if you like." })
  const headers = records.shift()
  if (!headers) throw new ActionError("The sheet is empty.")
  const columns = headers.map(header => aliases[header.trim().toLowerCase().replace(/\(.*\)/g, "").replace(/[ _.-]/g, "")] ?? null)
  if (!columns.includes("computingId") && !columns.includes("email")) throw new ActionError("The sheet needs a Computing ID or Email column to match people.")
  const ids = columns.filter(c => c === "computingId" || c === "email")
  if (new Set(ids).size !== ids.length) throw new ActionError("The sheet has the same column twice. Keep one of each.")
  if (!records.length) throw new ActionError("The sheet has no rows.")
  return records.map((values, index) => {
    const row: AttendanceInputRow = { rowNumber: index + 2, computingId: "", email: "", name: "" }
    columns.forEach((column, i) => {
      const value = (values[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "")
      if (column === "name") row.name = [row.name, value].filter(Boolean).join(" ")
      else if (column) row[column] = value
    })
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
}
export type AttendanceContext = {
  /** Accounts by lower-cased computing ID and by lower-cased sign-in email. */
  byComputingId: ReadonlyMap<string, AttendancePerson>
  byEmail: ReadonlyMap<string, AttendancePerson>
}
/** A row as the server classifies it. Only `AttendanceSheetRow` (no account ID) goes to the browser. */
export type AttendancePreviewRow = { rowNumber: number; status: AttendanceRowStatus; message: string; written: string; userId: string | null }
export type AttendanceSheetRow = Omit<AttendancePreviewRow, "userId">
/** The preview shows back only what the sheet said: never a profile name, membership or review status,
 * so an upload is not a way to look people up. */
export const attendanceSheetRows = (rows: readonly AttendancePreviewRow[]): AttendanceSheetRow[] => rows.map(({ userId: _userId, ...row }) => row)

export function classifyAttendanceSheet(rows: readonly AttendanceInputRow[], ctx: AttendanceContext): AttendancePreviewRow[] {
  const seen = new Map<string, number>()
  return rows.map(row => {
    const written = row.name || row.computingId || row.email || `Row ${row.rowNumber}`
    const out = (status: AttendanceRowStatus, message: string, userId: string | null = null): AttendancePreviewRow => ({ rowNumber: row.rowNumber, status, message, written, userId })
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
    return out("READY", "", person.userId)
  })
}

export function attendanceSheetSummary(rows: readonly AttendancePreviewRow[]) {
  return {
    ready: rows.filter(r => r.status === "READY").length, already: rows.filter(r => r.status === "ALREADY").length,
    skipped: rows.filter(r => r.status === "SKIPPED").length, problems: rows.filter(r => ["NOT_FOUND", "DUPLICATE", "NOT_ALLOWED"].includes(r.status)).length,
  }
}
/** What confirm must find unchanged: exactly the people it will mark present (hashed by the action
 * before it reaches the browser). */
export const attendanceSheetPlanKey = (rows: readonly AttendancePreviewRow[]) =>
  JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.userId]))
