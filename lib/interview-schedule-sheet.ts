import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
import { zonedInstant } from "@/lib/interview-rooms"
import { isTimeZone } from "@/lib/time-format"

/**
 * Interview schedule sheet: for clubs that schedule interviews outside OutClass (Calendly, When2meet,
 * email). The leader downloads the sheet for an interview round, fills in each applicant's time, room
 * and interviewers, and uploads it. Each ready row books the applicant into an OutClass interview room
 * whose panel is the row's interviewers, so the interview room works exactly as if they had booked it.
 * Members granted "interviews.import" upload it as pending; nothing is booked or sent until one of them
 * presses Approve new times. Applicants then get the usual booking notice and interviewers the usual
 * assignment notice; an owner's approval also approves the panels (actions/interview-schedule.ts).
 * A later upload that only changes an applicant's time (same room, location and panel) moves the booking
 * within its room: access carries over and the applicant and panel each get one "time changed" notice.
 * Pure rules for the export, the actions and the tests.
 */
export const SCHEDULE_SHEET_MAX_BYTES = 1024 * 1024
/** One approval books every row under the booking locks, so a sheet stays well under a minute's work. */
export const SCHEDULE_SHEET_MAX_ROWS = 400
export const SCHEDULE_MAX_INTERVIEWERS = 10
/** Audit action on each imported booking: how a later upload tells its own bookings from ones applicants made. */
export const SCHEDULE_IMPORT_BOOKING_ACTION = "interview.schedule-import.booking"
export const SCHEDULE_IMPORT_ROOM_ACTION = "interview.schedule-import.room"
/** Event keys of the notices an uploader gets when someone else discards or replaces their pending schedule. */
export const scheduleImportNotificationPrefix = "interview-schedule-import:"

export const SCHEDULE_SHEET_HEADER = ["OutClass ID", "Computing ID", "First name", "Last name", "Round", "Date", "Start", "End", "Time zone", "Room", "Location", "Interviewers"] as const

export type ScheduleInputRow = {
  rowNumber: number; outclassId: string; computingId: string; round: string
  date: string; start: string; end: string; timezone: string; room: string; location: string; interviewers: string
}
type Column = Exclude<keyof ScheduleInputRow, "rowNumber">
const aliases: Record<string, Column> = {
  outclassid: "outclassId", applicationid: "outclassId", computingid: "computingId",
  round: "round", currentround: "round", date: "date", day: "date",
  start: "start", starttime: "start", begins: "start", from: "start", end: "end", endtime: "end", ends: "end", to: "end",
  timezone: "timezone", zone: "timezone", tz: "timezone",
  room: "room", roomname: "room", location: "location", place: "location", meetinglink: "location", link: "location", zoomlink: "location", zoom: "location", meetingurl: "location", url: "location",
  interviewers: "interviewers", interviewer: "interviewers", panel: "interviewers", intervieweremails: "interviewers",
}
const unprotect = (value: string) => /^'[=+\-@]/.test(value) ? value.slice(1) : value

/** Reads a schedule sheet. Unknown columns (names, a club's own notes) are ignored. */
export function parseScheduleSheet(text: string): ScheduleInputRow[] {
  const records = parseCsvRecords(text, { maxBytes: SCHEDULE_SHEET_MAX_BYTES, maxRows: SCHEDULE_SHEET_MAX_ROWS, maxColumns: 40,
    tooManyColumns: "The sheet has too many columns. Keep the columns from the downloaded schedule sheet." })
  const headers = records.shift()
  if (!headers) throw new ActionError("The sheet is empty.")
  const columns = headers.map(header => aliases[header.trim().toLowerCase().replace(/\(.*\)/g, "").replace(/[ _-]/g, "")] ?? null)
  const known = columns.filter((column): column is Column => column !== null)
  if (new Set(known).size !== known.length) throw new ActionError("The sheet has the same column twice. Keep one of each.")
  if (!known.includes("outclassId") && !known.includes("computingId")) throw new ActionError("The sheet needs an OutClass ID or Computing ID column to match applicants.")
  for (const [column, label] of [["start", "Start"], ["end", "End"], ["room", "Room"], ["interviewers", "Interviewers"]] as const)
    if (!known.includes(column)) throw new ActionError(`The sheet needs a ${label} column. Download the schedule sheet to start from the right columns.`)
  if (!records.length) throw new ActionError("The sheet has no applicant rows.")
  return records.map((values, index) => {
    const row: ScheduleInputRow = { rowNumber: index + 2, outclassId: "", computingId: "", round: "", date: "", start: "", end: "", timezone: "", room: "", location: "", interviewers: "" }
    columns.forEach((column, i) => { if (column) row[column] = unprotect((values[i] ?? "").trim()) })
    return row
  })
}

// ---- Dates and times, read in the row's time zone (the uploader's saved zone when blank) ----

const pad = (n: number) => String(n).padStart(2, "0")
/** 2027-02-03, 2/3/2027, 2/3/27, Feb 3 2027, 3 Feb 2027 (US month-first for slashes). */
export function parseSheetDate(value: string): string | null {
  const v = value.trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, "")
  let y: number, m: number, d: number
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v)
  if (match) [y, m, d] = [+match[1], +match[2], +match[3]]
  else if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(v))) [m, d, y] = [+match[1], +match[2], match[3].length === 2 ? 2000 + +match[3] : +match[3]]
  else {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    const named = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(v) ?? null
    const dayFirst = named ? null : /^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})$/i.exec(v)
    if (named) [m, d, y] = [months.indexOf(named[1].toLowerCase()) + 1, +named[2], +named[3]]
    else if (dayFirst) [d, m, y] = [+dayFirst[1], months.indexOf(dayFirst[2].toLowerCase()) + 1, +dayFirst[3]]
    else return null
  }
  const iso = `${y}-${pad(m)}-${pad(d)}`
  const check = new Date(`${iso}T00:00:00Z`)
  return m >= 1 && m <= 12 && !Number.isNaN(+check) && check.toISOString().slice(0, 10) === iso ? iso : null
}
const isRealDate = (iso: string) => !Number.isNaN(+new Date(`${iso}T00:00:00Z`)) && new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso
/** 18:30, 6:30 PM, 6:30pm, 6 PM, 18.30. */
export function parseSheetTime(value: string): string | null {
  const match = /^(\d{1,2})(?:[:.](\d{2}))?(?::\d{2})?\s*([ap])?\.?\s*m?\.?$/i.exec(value.trim())
  if (!match) return null
  let hour = +match[1]; const minute = match[2] ? +match[2] : 0, half = match[3]?.toLowerCase()
  if (!half && !match[2]) return null // a bare "6" is ambiguous
  if (half) { if (hour < 1 || hour > 12) return null; hour = hour % 12 + (half === "p" ? 12 : 0) }
  return hour <= 23 && minute <= 59 ? `${pad(hour)}:${pad(minute)}` : null
}
/** A Start or End cell: a time (with the Date column) or a date and time together. */
function splitDateTime(value: string): { date: string | null; time: string | null } {
  const v = value.trim().replace(/T/, " ")
  const time = parseSheetTime(v)
  if (time) return { date: null, time }
  const at = v.search(/\s\d{1,2}(?:[:.]\d{2})?(?::\d{2})?\s*([ap]\.?m?\.?)?$/i)
  if (at < 0) return { date: null, time: null }
  return { date: parseSheetDate(v.slice(0, at).replace(/,$/, "")), time: parseSheetTime(v.slice(at + 1)) }
}
export function readScheduleTimes(row: Pick<ScheduleInputRow, "date" | "start" | "end" | "timezone">, fallbackZone: string):
  { start: Date; end: Date; timezone: string } | { error: string } {
  const timezone = row.timezone.trim() || fallbackZone
  if (!isTimeZone(timezone)) return { error: `Time zone “${row.timezone}” isn’t one OutClass knows. Use a name like America/New_York, or leave it blank.` }
  const date = row.date.trim() ? parseSheetDate(row.date) : null
  if (row.date.trim() && !date) return { error: `Can’t read the date “${row.date}”. Use 2027-02-03 or 2/3/2027.` }
  const start = splitDateTime(row.start), end = splitDateTime(row.end)
  const startDate = start.date ?? date, endDate = end.date ?? startDate
  if (!start.time || (!startDate && !date)) return { error: `Can’t read the start “${row.start}”${row.date.trim() ? "" : " without a date"}. Use 6:30 PM with a Date, or 2/3/2027 6:30 PM.` }
  if (!end.time || !endDate) return { error: `Can’t read the end “${row.end}”. Use a time like 7:00 PM.` }
  try {
    const startAt = zonedInstant(startDate!, start.time, timezone), endAt = zonedInstant(endDate, end.time, timezone)
    if (+endAt <= +startAt) return { error: "The end is before the start." }
    if (+endAt - +startAt > 4 * 3600000) return { error: "An interview can be at most 4 hours long." }
    if (+endAt - +startAt < 5 * 60000) return { error: "An interview must be at least 5 minutes long." }
    return { start: startAt, end: endAt, timezone }
  } catch {
    // zonedInstant refuses a date that doesn't exist and a time a daylight-saving change skips or repeats.
    return { error: startDate && endDate && isRealDate(startDate) && isRealDate(endDate)
      ? "This time crosses a daylight-saving change. Choose another time."
      : "Can’t read that date. Use 2027-02-03 or 2/3/2027." }
  }
}
export function splitInterviewers(value: string) {
  return [...new Set(value.split(/[;,\s]+/).map(v => v.trim().toLowerCase().replace(/^mailto:/, "")).filter(Boolean))]
}

// ---- Classification ----

export type ScheduleRowStatus = "READY" | "MOVE" | "UNCHANGED" | "SKIPPED" | "INVALID" | "NOT_FOUND" | "DUPLICATE" | "NOT_INTERVIEWING" | "CHANGED" | "BOOKED_IN_OUTCLASS" | "STARTED" | "CONFLICT"
/** Rows that change something when the upload is confirmed. */
export const scheduleWrites: readonly ScheduleRowStatus[] = ["READY", "MOVE"]
export const scheduleStatusLabels: Record<ScheduleRowStatus, string> = {
  READY: "Ready", MOVE: "New time", UNCHANGED: "No change", SKIPPED: "No time given", INVALID: "Needs fixing", NOT_FOUND: "Not found",
  DUPLICATE: "Listed twice", NOT_INTERVIEWING: "Not interviewing", CHANGED: "Changed since download", BOOKED_IN_OUTCLASS: "Booked in OutClass",
  STARTED: "Already started", CONFLICT: "Time conflict",
}

export type ScheduleCandidate = {
  id: string; status: string; roundId: string; roundName: string
  roundType: string; roundAnonymous: boolean; roundArchived: boolean
  label: string; computingId: string | null; studentId: string
  /** The applicant's booking in their current round, if any. */
  booking: { id: string; slotId: string; roomId: string | null; start: Date; end: Date; imported: boolean; roomKey: string | null } | null
}
export type ScheduleMember = { id: string; userId: string; email: string; name: string; eligible: boolean }
/** Someone's or something's other commitment in the uploaded time range. */
export type ScheduleBusy = { who: string; start: Date; end: Date; label: string; bookingId?: string
  /** An imported slot this upload may reuse: a row planned into the same slot shares it (a group interview). */
  slotKey?: string
  /** An open interview time nobody has booked: never a conflict, only a note naming its room (null: another club's, never described). */
  open?: { room: string | null } }
export type ScheduleContext = {
  candidates: readonly ScheduleCandidate[]
  /** Active club members by lower-cased sign-in email. */
  members: ReadonlyMap<string, ScheduleMember>
  /** Other commitments: `user:<userId>` (interviewers and applicants) and `location:<lower-cased>` (this club's rooms). */
  busy: readonly ScheduleBusy[]
  importerZone: string
  now: number
}

export type SchedulePlan = {
  roundId: string; roomName: string; location: string; memberIds: string[]
  start: string; end: string; timezone: string
  /** The rows sharing one room, panel and time become one slot (a group interview). */
  roomKey: string; slotKey: string
}
export type SchedulePreviewRow = {
  rowNumber: number; status: ScheduleRowStatus; message: string; warnings: string[]
  applicationId: string | null; applicant: string
  /** Shown in the preview, in the uploader's zone. */
  when: string; room: string; interviewers: string[]
  plan: SchedulePlan | null
  /** The applicant's current booking and slot (for READY: none; for MOVE: the one replaced). */
  expectedBookingId: string | null; expectedRoundId: string | null; expectedStatus: string | null
}

/** Room identity across uploads: round, room name, location and panel. */
export function scheduleRoomKey(roundId: string, roomName: string, location: string, memberIds: readonly string[]) {
  return JSON.stringify([roundId, roomName.trim().toLowerCase(), location.trim().toLowerCase(), [...memberIds].sort()])
}
const overlaps = (a: { start: Date; end: Date }, b: { start: Date; end: Date }) => +a.start < +b.end && +b.start < +a.end
const fmt = (d: Date, zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(d)
export const scheduleWhen = (start: Date, end: Date, zone: string) =>
  `${fmt(start, zone)} – ${new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(end)}`

/** Matches each row to one application and works out what the upload would book. Nothing is written. */
export function classifyScheduleSheet(rows: readonly ScheduleInputRow[], ctx: ScheduleContext): SchedulePreviewRow[] {
  const byId = new Map(ctx.candidates.map(c => [c.id.toLowerCase(), c]))
  const byComputingId = new Map<string, ScheduleCandidate[]>()
  for (const c of ctx.candidates) if (c.computingId) byComputingId.set(c.computingId.toLowerCase(), [...(byComputingId.get(c.computingId.toLowerCase()) ?? []), c])
  const out = rows.map((row): SchedulePreviewRow => {
    const base: SchedulePreviewRow = { rowNumber: row.rowNumber, status: "INVALID", message: "", warnings: [], applicationId: null,
      applicant: row.computingId || row.outclassId || `Row ${row.rowNumber}`, when: "", room: row.room, interviewers: [], plan: null,
      expectedBookingId: null, expectedRoundId: null, expectedStatus: null }
    const fail = (status: ScheduleRowStatus, message: string) => ({ ...base, status, message })
    // Match: OutClass ID first, then computing ID; never by name.
    let candidate: ScheduleCandidate | undefined
    if (row.outclassId) candidate = byId.get(row.outclassId.toLowerCase())
    if (!candidate && row.computingId) {
      const matches = (byComputingId.get(row.computingId.toLowerCase()) ?? []).filter(c => !c.roundAnonymous)
      if (matches.length > 1) return fail("NOT_FOUND", "More than one application has this computing ID. Use the OutClass ID column.")
      candidate = matches[0]
    }
    if (!candidate) return fail("NOT_FOUND", row.outclassId || row.computingId ? "No application in this club matches this row." : "Add an OutClass ID or computing ID.")
    base.applicationId = candidate.id; base.applicant = candidate.label
    base.expectedRoundId = candidate.roundId; base.expectedStatus = candidate.status; base.expectedBookingId = candidate.booking?.id ?? null
    if (!row.start.trim() && !row.end.trim() && !row.date.trim()) return { ...base, status: "SKIPPED", message: "Left as it is." }
    if (candidate.status !== "INTERVIEWING") return fail("NOT_INTERVIEWING", "Only applicants invited to interview can be scheduled. Move them to an interview round first.")
    if (!["INTERVIEW", "GROUP_INTERVIEW"].includes(candidate.roundType)) return fail("NOT_INTERVIEWING", `${candidate.roundName} isn’t an interview round.`)
    // Only an applicant who is in an interview round can have moved since the download; anyone else was never invited.
    if (row.round.trim() && row.round.trim().toLowerCase() !== candidate.roundName.trim().toLowerCase())
      return fail("CHANGED", `This applicant is now in ${candidate.roundName}, not ${row.round}. Download the sheet again.`)
    if (candidate.roundAnonymous) return fail("NOT_INTERVIEWING", `${candidate.roundName} is anonymous, so interviews can’t be booked by name.`)
    if (candidate.roundArchived) return fail("NOT_INTERVIEWING", `${candidate.roundName} is archived.`)
    const times = readScheduleTimes(row, ctx.importerZone)
    if ("error" in times) return fail("INVALID", times.error)
    base.when = scheduleWhen(times.start, times.end, ctx.importerZone)
    if (+times.start <= ctx.now) return fail("INVALID", "This time has already passed.")
    const roomName = row.room.trim()
    if (!roomName) return fail("INVALID", "Add a room name (any label, like “Room A” or “Zoom 1”).")
    if (roomName.length > 60) return fail("INVALID", "Room names can be at most 60 characters.")
    if (row.location.length > 2000) return fail("INVALID", "The location is too long.")
    const emails = splitInterviewers(row.interviewers)
    if (!emails.length) return fail("INVALID", "Add at least one interviewer’s email.")
    if (emails.length > SCHEDULE_MAX_INTERVIEWERS) return fail("INVALID", `A panel can have at most ${SCHEDULE_MAX_INTERVIEWERS} interviewers.`)
    const panel: ScheduleMember[] = []
    for (const email of emails) {
      const member = ctx.members.get(email)
      if (!member) return fail("INVALID", `${email} isn’t an active member of this club. Use the email they sign in with.`)
      if (!member.eligible) return fail("INVALID", `${member.name} can’t interview: they need interview access with applicant names.`)
      if (member.userId === candidate.studentId) return fail("INVALID", "An applicant can’t be on their own panel.")
      panel.push(member)
    }
    base.interviewers = panel.map(m => m.name)
    const location = row.location.trim() || roomName
    const memberIds = panel.map(m => m.id).sort()
    const roomKey = scheduleRoomKey(candidate.roundId, roomName, location, memberIds)
    const plan: SchedulePlan = { roundId: candidate.roundId, roomName, location, memberIds, start: times.start.toISOString(), end: times.end.toISOString(), timezone: times.timezone,
      roomKey, slotKey: JSON.stringify([roomKey, times.start.toISOString(), times.end.toISOString()]) }
    const booking = candidate.booking
    if (booking && !booking.imported && +booking.start === +times.start && +booking.end === +times.end) return { ...base, status: "UNCHANGED", message: "Booked this time in OutClass.", plan }
    if (booking && !booking.imported) return { ...fail("BOOKED_IN_OUTCLASS", `Booked ${scheduleWhen(booking.start, booking.end, ctx.importerZone)} in OutClass. They change it there.`), plan: null }
    if (booking && booking.roomKey === roomKey && +booking.start === +times.start && +booking.end === +times.end) return { ...base, status: "UNCHANGED", message: "Already booked at this time.", plan }
    if (booking && +booking.start <= ctx.now) return fail("STARTED", "Their current interview has already started, so it can’t be moved.")
    return { ...base, status: booking ? "MOVE" : "READY", message: booking ? `Moves from ${scheduleWhen(booking.start, booking.end, ctx.importerZone)}.` : "", plan }
  })
  markDuplicates(out)
  markConflicts(out, ctx)
  return out
}

/**
 * An applicant listed more than once is ambiguous: every one of their rows needs attention and none is booked,
 * whatever each row would have been alone. The time stays on the row so the leader can choose between them.
 */
function markDuplicates(rows: SchedulePreviewRow[]) {
  const byApplicant = new Map<string, SchedulePreviewRow[]>()
  for (const row of rows) if (row.applicationId) byApplicant.set(row.applicationId, [...(byApplicant.get(row.applicationId) ?? []), row])
  for (const listed of byApplicant.values()) {
    if (listed.length < 2) continue
    for (const row of listed) {
      const others = listed.filter(r => r !== row).map(r => r.rowNumber)
      const where = others.length === 1 ? `row ${others[0]}` : `rows ${others.slice(0, -1).join(", ")} and ${others.at(-1)}`
      Object.assign(row, { status: "DUPLICATE", plan: null, warnings: [],
        message: `This applicant is also on ${where}. Keep the row with the right time and delete the other${others.length === 1 ? "" : "s"}.` })
    }
  }
}

/**
 * Conflicts among the rows to write, and with everything else on those people's and places' calendars.
 * Kept imported bookings stay busy; a booking this upload moves frees its old time.
 * Only booked interviews clash: an open time nobody has booked is a note on the row, not a conflict.
 */
function markConflicts(rows: SchedulePreviewRow[], ctx: ScheduleContext) {
  const moving = new Set(rows.filter(r => r.status === "MOVE" || r.status === "UNCHANGED").map(r => r.expectedBookingId))
  const students = new Map(ctx.candidates.map(c => [c.id, c.studentId]))
  const byMember = new Map([...ctx.members.values()].map(m => [m.id, m]))
  const planned = rows.filter(r => r.plan && (scheduleWrites.includes(r.status) || r.status === "UNCHANGED"))
  type Claim = { who: string; kind: "applicant" | "interviewer" | "location"; name: string; start: Date; end: Date }
  const claimsOf = new Map(planned.map((r): [SchedulePreviewRow, Claim[]] => {
    const p = r.plan!, at = { start: new Date(p.start), end: new Date(p.end) }
    return [r, [
      { who: `user:${students.get(r.applicationId!)}`, kind: "applicant", name: r.applicant, ...at },
      ...p.memberIds.map((id): Claim => ({ who: `user:${byMember.get(id)?.userId}`, kind: "interviewer", name: byMember.get(id)?.name ?? "An interviewer", ...at })),
      { who: `location:${p.location.toLowerCase()}`, kind: "location", name: p.location, ...at },
    ]]
  }))
  for (const row of rows) {
    if (!scheduleWrites.includes(row.status)) continue
    const mine = claimsOf.get(row)!
    const outside = ctx.busy.find(b => !b.open && !(b.bookingId && moving.has(b.bookingId)) && b.slotKey !== row.plan!.slotKey && mine.some(c => c.who === b.who && overlaps(c, b)))
    if (outside) { Object.assign(row, { status: "CONFLICT", message: `Overlaps ${outside.label}.` }); continue }
    // Every cause, in the row's own order (applicant, interviewers, location), each with the rows it clashes with.
    const causes = new Map<string, { subject: string; rows: number[] }>()
    for (const other of planned) {
      if (other === row || other.plan!.slotKey === row.plan!.slotKey) continue
      for (const theirs of claimsOf.get(other)!) {
        const m = mine.find(c => c.who === theirs.who && overlaps(c, theirs))
        if (!m) continue
        const subject = m.kind === "location" ? `${m.name} is also used in`
          : m.kind === theirs.kind ? `${m.name} is also in`
          : m.kind === "applicant" ? `${m.name} is also an interviewer in` : `${m.name} is also the applicant in`
        const key = `${mine.indexOf(m)}:${theirs.kind}`
        causes.set(key, { subject, rows: [...(causes.get(key)?.rows ?? []), other.rowNumber] })
      }
    }
    if (causes.size) Object.assign(row, { status: "CONFLICT", message: [...causes].sort(([a], [b]) => parseInt(a) - parseInt(b) || a.localeCompare(b))
      .map(([, c]) => `${c.subject} ${c.rows.length > 1 ? "rows" : "row"} ${rowList.format(c.rows.sort((x, y) => x - y).map(String))} at this time.`).join(" ") })
    if (causes.size) continue
    const open = ctx.busy.filter(b => b.open && mine.some(c => c.who === b.who && overlaps(c, b)))
    row.warnings = [...new Set(open.map(b => `Overlaps an open OutClass interview time in ${b.open!.room ?? "another club"}.`))]
  }
}
const rowList = new Intl.ListFormat("en-US", { type: "conjunction" })

export function scheduleSheetSummary(rows: readonly SchedulePreviewRow[]) {
  return {
    ready: rows.filter(r => r.status === "READY").length, moves: rows.filter(r => r.status === "MOVE").length,
    unchanged: rows.filter(r => r.status === "UNCHANGED").length, skipped: rows.filter(r => r.status === "SKIPPED").length,
    problems: rows.filter(r => !["READY", "MOVE", "UNCHANGED", "SKIPPED"].includes(r.status)).length,
  }
}
/** The Save button and the line above it on the upload check. Rows that need attention never stop the save;
 * the leader is told how many are left out, and that those applicants stay unscheduled. */
export function scheduleSaveCopy(summary: { ready: number; moves: number; problems: number }) {
  const saves = summary.ready + summary.moves, leftOut = summary.problems
  if (!leftOut) return { saves, label: `Save ${saves} interview${saves === 1 ? "" : "s"} for approval`, leftOut: null }
  return { saves, label: `Save ${saves}, leave out ${leftOut}`,
    leftOut: `${leftOut} applicant${leftOut === 1 ? "" : "s"} won’t be scheduled until you fix their row${leftOut === 1 ? "" : "s"} and upload again.` }
}
/** The preview as a leader reads it, each group in sheet order: rows that need attention first, then the
 * rows to book or move. Unchanged rows and rows without a time are folded away under the list. The
 * groups are the ones scheduleSheetSummary counts, so the counts at the top match what is listed. */
export function scheduleSheetPreviewList(rows: readonly SchedulePreviewRow[]) {
  const quiet: readonly ScheduleRowStatus[] = [...scheduleWrites, "UNCHANGED", "SKIPPED"]
  return { rows: [...rows.filter(r => !quiet.includes(r.status)), ...rows.filter(r => scheduleWrites.includes(r.status))],
    unchanged: rows.filter(r => r.status === "UNCHANGED"), skipped: rows.filter(r => r.status === "SKIPPED") }
}
/** What confirm must find unchanged: every written row's target and the applicant's state it was checked against. */
export function scheduleSheetPlanKey(rows: readonly SchedulePreviewRow[]) {
  return JSON.stringify(rows.filter(r => scheduleWrites.includes(r.status)).map(r => [r.rowNumber, r.applicationId, r.status, r.plan!.slotKey, r.expectedBookingId, r.expectedRoundId, r.expectedStatus]))
}
