import { z } from "zod"
import { SCHEDULING_TIMEZONE } from "@/lib/scheduling-config"

/** OutClass room entries are coordination records only; UVA rooms are reserved in 25Live. */
export const UVA_ROOM_BOOKING_URL = "https://25live.collegenet.com/pro/virginia#!/home/dash"
export const ROOM_NAME_MAX_LENGTH = 60
const roomName = z.string().trim().min(1, "Name your room.").max(ROOM_NAME_MAX_LENGTH, `Keep room names to ${ROOM_NAME_MAX_LENGTH} characters.`)
/** Free-text room names: trimmed, never blank (keeps the previous name), capped in length. */
export function normalizeRoomName(next: string, previous: string) {
  const trimmed = next.trim().slice(0, ROOM_NAME_MAX_LENGTH)
  return trimmed || previous
}
export const roomRenameSchema = z.object({ clubId: z.string().uuid(), roomId: z.string().uuid(), name: roomName }).strict()
export const roomExternalBookingSchema = z.object({ clubId: z.string().uuid(), roomId: z.string().uuid(), booked: z.boolean() }).strict()

export const roomInputSchema = z.object({
  clubId: z.string().uuid(), roundId: z.string().uuid(),
  // Rooms created before the 60-character rename cap may hold up to 100; "Add dates" copies them.
  name: z.string().trim().min(1, "Name your room.").max(100),
  location: z.string().trim().min(1, "Add a room location or meeting link.").max(2000),
  kind: z.enum(["IN_PERSON", "VIRTUAL"]),
  timezone: z.string().default(SCHEDULING_TIMEZONE).refine(v => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true } catch { return false } }, "Choose a valid time zone."), // The zone the leader typed the times in (User.timezone); slots are stored in UTC.
  dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).min(1).max(14),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  duration: z.number().int().min(5).max(180), buffer: z.number().int().min(0).max(60),
  capacity: z.number().int().min(1).max(20),
  interviewersNeeded: z.number().int().min(1).max(8).optional(),
  panelMemberIds: z.array(z.string().uuid()).max(10).default([]),
}).refine(v => v.kind !== "VIRTUAL" || /^https:\/\//i.test(v.location) && (() => { try { return !!new URL(v.location).hostname } catch { return false } })(), { message: "Use a full https:// meeting link.", path: ["location"] })
export type RoomInput = z.infer<typeof roomInputSchema>
/** "Add dates" from Manage room: more times for one existing room, which keeps its location, length and buffer. */
/** Added times stay within a year so a mistyped year can't create far-future sessions. */
export const ROOM_TIMES_MAX_DAYS_AHEAD = 366
export function latestRoomTimesDate(now = Date.now()) { return dayKey(new Date(now + ROOM_TIMES_MAX_DAYS_AHEAD * 86400000), SCHEDULING_TIMEZONE) }
export const roomTimesInputSchema = roomInputSchema.innerType().pick({ clubId: true, dates: true, start: true, end: true, capacity: true, timezone: true }).extend({ roomId: z.string().uuid() }).strict()
  .refine(v => v.dates.every(date => date <= latestRoomTimesDate()), { message: "Choose dates within the next year.", path: ["dates"] })
export type RoomTimesInput = z.infer<typeof roomTimesInputSchema>
/** "Remove time" from Manage room: one unbooked, unstaffed time of one room. */
export const roomTimeRemovalSchema = z.object({ clubId: z.string().uuid(), roomId: z.string().uuid(), slotId: z.string().uuid() }).strict()
/** Whether a time currently has interviewers (published panel, or the room's legacy approval). */
export function slotHasInterviewers(slot: Pick<RoomSlot, "panelScheduleVersionId" | "publishedPanelMemberIds">, room: Pick<InterviewRoom, "isOpen" | "panelApprovedBy" | "approvedPanelMemberIds" | "panelMemberIds">) {
  return slot.panelScheduleVersionId ? (slot.publishedPanelMemberIds?.length ?? 0) > 0 : !!room.isOpen && !!room.panelApprovedBy && (room.approvedPanelMemberIds ?? []).some(id => room.panelMemberIds.includes(id))
}
/** Who interviews at a booked time: the slot's published panel, or the room's approved panel for legacy rooms. */
export function slotInterviewerIds(slot: Pick<RoomSlot, "panelScheduleVersionId" | "publishedPanelMemberIds"> | undefined, room: Pick<InterviewRoom, "approvedPanelMemberIds" | "panelMemberIds"> | undefined) {
  if (slot?.panelScheduleVersionId) return slot.publishedPanelMemberIds ?? []
  // As the server does: an approval counts only for members still on the room's panel.
  return (room?.approvedPanelMemberIds ?? []).filter(id => room?.panelMemberIds.includes(id))
}
/** Bookings in the order they happen. */
export function bookingsByTime<T extends Pick<RoomBooking, "id" | "startTime">>(bookings: readonly T[]) {
  return [...bookings].sort((a, b) => +new Date(a.startTime) - +new Date(b.startTime) || a.id.localeCompare(b.id))
}
export type RoomSlot = { publishedPanelMemberIds?: string[]; panelScheduleVersionId?: string | null; interviewersNeeded?: number | null; staffingRevision?: number; id: string; startTime: string; endTime: string; capacity: number; booked: number }
export type InterviewRoom = { /** Made by an approved interview schedule sheet (actions/interview-schedule.ts). */ imported?: boolean; externallyBookedAt?: string | null; interviewersNeeded?: number; staffingRevision?: number; approvedPanelMemberIds?: string[]; panelApprovedBy?: string | null; panelApprovalRevision?: number; id: string; clubId: string; roundId: string; name: string; location: string; kind: string; timezone: string; duration: number; buffer: number; isOpen: boolean; panelMemberIds: string[]; slots: RoomSlot[] }
export type RoomBooking = { id: string; applicationId: string; slotId: string; roomId: string; roundId: string; candidate: string; startTime: string; endTime: string; location: string }
export type BookingSettings = { bookingPublishedAt: string | null; bookingPaused: boolean; bookingRevision: number; bookingCycleId: string | null; bookingAllowCancellation: boolean; bookingAllowRescheduling: boolean }
export type RoomWorkspace = { clubName: string; canEditQuestions?: boolean; rounds: { id: string; name: string; configuration?: unknown; type?: string; booking?: BookingSettings; questions?: number; progress?: { invited: number; booked: number; open: number } }[]; cycles?: { id: string; name: string }[]; members: { id: string; name: string }[]; rooms: InterviewRoom[]; bookings: RoomBooking[] }
export type ApplicantSchedule = { applicationId: string; clubName: string; roundName: string; rooms: InterviewRoom[]; booking: RoomBooking | null; publicationState?: "NOT_PUBLISHED" | "PAUSED" | "PUBLISHED"; allowCancellation?: boolean; allowRescheduling?: boolean; conflictingTimes?: number }
export function bookingSlotSnapshot(slot: { id: string; startTime: Date | string; endTime: Date | string; capacity: number }, room: { id: string; duration: number; buffer: number }) {
  return { id: slot.id, roomId: room.id, startTime: new Date(slot.startTime).toISOString(), endTime: new Date(slot.endTime).toISOString(), capacity: slot.capacity, duration: room.duration, buffer: room.buffer }
}
const savedInstant = z.union([z.string(), z.date()]).transform(v => v instanceof Date ? v.toISOString() : v)
const publishedSlotsSchema = z.array(z.object({ id: z.string(), roomId: z.string(), startTime: savedInstant, endTime: savedInstant, capacity: z.number(), duration: z.number(), buffer: z.number() })).max(500)
/** Reads the published times once and returns the check for each slot. Use this over many slots: the list can hold hundreds. */
export function publishedBookingSlots(snapshot: unknown) {
  const parsed = publishedSlotsSchema.safeParse(snapshot), saved = new Map(parsed.success ? parsed.data.map(s => [s.id, s]) : [])
  return (slot: Parameters<typeof bookingSlotSnapshot>[0], room: Parameters<typeof bookingSlotSnapshot>[1]) => {
    const current = bookingSlotSnapshot(slot, room), match = saved.get(slot.id)
    return !!match && Object.keys(current).every(key => match[key as keyof typeof match] === current[key as keyof typeof current])
  }
}
export function isPublishedBookingSlot(snapshot: unknown, slot: Parameters<typeof bookingSlotSnapshot>[0], room: Parameters<typeof bookingSlotSnapshot>[1]) {
  return publishedBookingSlots(snapshot)(slot, room)
}

function wall(date: Date, timezone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date).map(p => [p.type, p.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}
/** The instant as a `datetime-local` value (YYYY-MM-DDTHH:MM) on the wall clock of `timezone`. */
export function zonedInputValue(value: string | Date, timezone: string) { return wall(new Date(value), timezone) }
/** Resolve local wall time explicitly; reject nonexistent or ambiguous DST times. */
export function zonedInstant(date: string, time: string, timezone: string): Date {
  const target = `${date}T${time}`, base = new Date(`${target}:00Z`).getTime()
  if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 16) !== target) throw new Error("Choose a valid date and time.")
  const offsets = new Set([-86400000, 0, 86400000].map(delta => new Date(`${wall(new Date(base + delta), timezone)}:00Z`).getTime() - base - delta))
  const matches = [...offsets].map(offset => new Date(base - offset)).filter(d => wall(d, timezone) === target)
  if (matches.length !== 1) throw new Error("This time crosses a daylight-saving change. Choose another time.")
  return matches[0]
}
export function roomSlots(input: Pick<RoomInput, "dates" | "start" | "end" | "timezone" | "duration" | "buffer" | "capacity">, now = Date.now()) {
  const windows = [...new Set(input.dates)].sort().flatMap(date => {
    const start = zonedInstant(date, input.start, input.timezone), end = zonedInstant(date, input.end, input.timezone)
    if (+end <= +start) throw new Error("End time must be after start time on the same day.")
    if (+start <= now) throw new Error("Choose a future interview date and start time.")
    const slots = []
    for (let time = +start; time + input.duration * 60000 <= +end; time += (input.duration + input.buffer) * 60000) slots.push({ startTime: new Date(time), endTime: new Date(time + input.duration * 60000), capacity: input.capacity })
    if (!slots.length) throw new Error("Your time window must fit at least one interview.")
    return slots
  })
  if (windows.length > 500) throw new Error("Create up to 500 slots at a time. Shorten the time window or select fewer dates.")
  return windows
}
export function overlaps(a: { startTime: string | Date; endTime: string | Date }, b: { startTime: string | Date; endTime: string | Date }, buffer = 0) {
  return +new Date(a.startTime) < +new Date(b.endTime) + buffer * 60000 && +new Date(b.startTime) < +new Date(a.endTime) + buffer * 60000
}
export function dayKey(value: string | Date, timezone: string) { return wall(new Date(value), timezone).slice(0, 10) }
export function slotTime(value: string | Date, timezone: string) { return new Date(value).toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true }) }
