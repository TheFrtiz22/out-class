import { signInNameDiffers, type AttendanceInputRow } from "@/lib/attendance-sheet"

/**
 * RSVPs from another sign-up list (a Google Form, Partiful): a leader with "rsvps.import" uploads the list
 * for one published campus event. Rows are read exactly like a sign-in sheet (parseAttendanceSheet: a
 * Computing ID or Email column, names optional and never used to match). Owner decision (Dec 29): an
 * imported RSVP counts only on the club's side (RSVP list, headcount, capacity, export), marked imported,
 * and never reaches the student's calendar or RSVP emails (ImportedEventRsvp, not EventRsvp). Preview and
 * approve happen in one dialog. Rows past the event's capacity show as full, in sheet order.
 * Pure rules for the action and the tests.
 */
export { ATTENDANCE_SHEET_MAX_BYTES as RSVP_SHEET_MAX_BYTES, parseAttendanceSheet as parseRsvpSheet } from "@/lib/attendance-sheet"

export type RsvpRowStatus = "READY" | "ALREADY" | "SKIPPED" | "NOT_FOUND" | "DUPLICATE" | "NOT_ALLOWED" | "FULL"
export const rsvpStatusLabels: Record<RsvpRowStatus, string> = {
  READY: "Will be added", ALREADY: "Already RSVP’d", SKIPPED: "Blank row", NOT_FOUND: "Not found", DUPLICATE: "Listed twice", NOT_ALLOWED: "Can’t RSVP", FULL: "Event full",
}
export type RsvpPerson = {
  userId: string
  /** Already RSVP'd in OutClass, or already imported, for this event. */
  rsvped: boolean
  /** Why they can't have an RSVP for this event, if they can't. */
  refusal: string | null
  /** The account's name, for signInNameDiffers only. It never leaves the server. */
  name?: { first: string; last: string } | null
}
export type RsvpContext = {
  byComputingId: ReadonlyMap<string, RsvpPerson>
  byEmail: ReadonlyMap<string, RsvpPerson>
  /** Seats left before this upload (capacity minus every RSVP, imported ones included), or null for no limit. */
  seatsLeft: number | null
}

/** A row as the server classifies it. Only `RsvpSheetRow` (no account ID) goes to the browser. */
export type RsvpPreviewRow = { rowNumber: number; status: RsvpRowStatus; message: string; written: string; typedId: string; checkName: boolean; userId: string | null }
export type RsvpSheetRow = Omit<RsvpPreviewRow, "userId">
/** The preview shows back only what the sheet said: never a profile name or status, so an upload is not a way to look people up. */
export const rsvpSheetRows = (rows: readonly RsvpPreviewRow[]): RsvpSheetRow[] => rows.map(({ userId: _userId, ...row }) => row)

export function classifyRsvpSheet(rows: readonly AttendanceInputRow[], ctx: RsvpContext): RsvpPreviewRow[] {
  const seen = new Map<string, number>()
  let seats = ctx.seatsLeft
  return rows.map(row => {
    const written = row.name || row.computingId || row.email || `Row ${row.rowNumber}`
    const typedId = row.name ? [row.computingId, row.email].filter(Boolean).join(" · ") : ""
    const out = (status: RsvpRowStatus, message: string, userId: string | null = null, checkName = false): RsvpPreviewRow => ({ rowNumber: row.rowNumber, status, message, written, typedId, checkName, userId })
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
    if (person.rsvped) return out("ALREADY", "Already on this event’s RSVP list.", person.userId)
    // Capacity counts imported RSVPs too (owner decision): rows past it are full, in sheet order.
    if (seats !== null && seats <= 0) return out("FULL", "The event is at capacity. Raise the capacity to add them.", person.userId)
    if (seats !== null) seats -= 1
    if (signInNameDiffers(row.name, person.name)) return out("READY", `Check this row. The name doesn’t match the account with this ${byId ? "computing ID" : "email"}.`, person.userId, true)
    return out("READY", "", person.userId)
  })
}

export function rsvpSheetSummary(rows: readonly RsvpPreviewRow[]) {
  return {
    ready: rows.filter(r => r.status === "READY").length, already: rows.filter(r => r.status === "ALREADY").length,
    full: rows.filter(r => r.status === "FULL").length, checkNames: rows.filter(r => r.checkName).length,
    skipped: rows.filter(r => r.status === "SKIPPED").length, problems: rows.filter(r => ["NOT_FOUND", "DUPLICATE", "NOT_ALLOWED"].includes(r.status)).length,
  }
}
/** What approve must find unchanged: exactly the people it will add (hashed by the action before it reaches the browser). */
export const rsvpSheetPlanKey = (rows: readonly RsvpPreviewRow[]) =>
  JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.userId]))
