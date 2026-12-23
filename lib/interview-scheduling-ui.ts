import type { BookingSettings, RoomWorkspace } from "./interview-rooms"

export const schedulingSections = ["rooms", "review", "publish", "bookings", "availability", "preview"] as const
export function schedulingEntry(data: RoomWorkspace, roundId: string, requested?: string | null) {
  if (requested === "fill") return "review"
  if (schedulingSections.includes(requested as typeof schedulingSections[number])) return requested!
  if (data.rounds.find(r => r.id === roundId)?.booking?.bookingPublishedAt) return "bookings"
  return data.rooms.some(r => r.roundId === roundId) ? "review" : "rooms"
}

/** Booking progress for one round after publishing, from counts the server works out for the same cohort:
 * invited finalists in the published cycle, how many of them have booked, and seats left in published, staffed,
 * future times in open rooms. */
export type BookingProgress = { invited: number; booked: number; open: number }
export function bookingProgress(progress: BookingProgress) {
  const { invited, booked, open } = progress
  const times = `${open} open ${open === 1 ? "time" : "times"} left.`
  if (!invited) return `No applicants are invited to this round yet. ${times}`
  if (booked >= invited) return `Every invited applicant has booked. ${times}`
  return `${booked} of ${invited} invited ${invited === 1 ? "applicant has" : "applicants have"} booked. ${times}`
}

/**
 * Before publishing: are there enough open seats for the invited applicants who still need a time? Counts only
 * seats in times that are ready to book (staffed, approved, future, open room). Presentation only: the server
 * still decides what is bookable; this only warns the leader before applicants are notified. `invited` and `booked`
 * are the same cohort, from the server: invited applicants in the chosen cycle and how many of them already hold a
 * time. Seats taken by anyone else, such as applicants kept from an earlier cycle, are simply not free.
 */
export type BookingShortfall = { seats: number; needing: number; short: number }
export function bookingShortfall(input: { readySlotIds: Iterable<string>; rooms: RoomWorkspace["rooms"]; invited: number; booked: number; now?: number }): BookingShortfall | null {
  const ready = new Set(input.readySlotIds), now = input.now ?? Date.now()
  const slots = input.rooms.filter(r => r.isOpen).flatMap(r => r.slots).filter(s => +new Date(s.startTime) > now)
  const seats = slots.filter(s => ready.has(s.id)).reduce((n, s) => n + Math.max(0, s.capacity - s.booked), 0)
  // Applicants who already hold a time don't need another one.
  const needing = Math.max(0, input.invited - input.booked)
  return needing > seats ? { seats, needing, short: needing - seats } : null
}
export function bookingShortfallMessage({ seats, needing, short }: BookingShortfall) {
  return `${seats} open ${seats === 1 ? "time" : "times"} for ${needing} invited ${needing === 1 ? "applicant" : "applicants"}. ${short} won’t be able to book.`
}

/** Presentation only. Publication eligibility always comes from the server. */
export function bookingState(settings: BookingSettings, rooms: RoomWorkspace["rooms"], now = Date.now()) {
  if (!settings.bookingPublishedAt) return "Draft"
  if (settings.bookingPaused) return "Paused"
  const slots = rooms.filter(r => r.isOpen).flatMap(r => r.slots).filter(s => +new Date(s.startTime) > now)
  return slots.length && slots.every(s => s.booked >= s.capacity) ? "Full" : "Published"
}

/** The cycle holding the most invited applicants, when the current choice holds none of them. */
export function suggestedCycle(invited: { cycleId: string | null; count: number }[], current: string): string | null {
  if (invited.some(g => (g.cycleId ?? "") === current && g.count > 0)) return null
  const best = invited.filter(g => g.count > 0).sort((a, b) => b.count - a.count)[0]
  return best ? best.cycleId ?? "" : null
}
