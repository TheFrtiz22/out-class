/**
 * `datetime-local` values (YYYY-MM-DDTHH:MM) and stored UTC instants, in a named time zone.
 * A person types wall time in their own zone (User.timezone); it is converted to UTC before saving
 * and back only for display. Built on the existing daylight-saving-safe conversion.
 */
import { UserFacingError } from "@/lib/action-result"
import { zonedInputValue, zonedInstant } from "@/lib/interview-rooms"
import { timeZoneName } from "@/lib/time-format"

const WALL = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/

/** The field value for a stored instant, on the wall clock of `timeZone`; "" for none. */
export function instantToWallTime(value: Date | string | null | undefined, timeZone: string) {
  if (!value) return ""
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? zonedInputValue(date, timeZone) : ""
}

/** The UTC instant for a typed wall time. Throws for a malformed value or a time that a daylight-saving change skips or repeats. */
export function wallTimeToInstant(value: string, timeZone: string): Date {
  const match = WALL.exec(value), base = match ? new Date(`${value}:00Z`) : null
  // Both refusals are fixed sentences a person can act on, so they are safe to show as written.
  if (!match || !base || !Number.isFinite(base.getTime()) || base.toISOString().slice(0, 16) !== value) throw new UserFacingError("Choose a valid date and time.")
  try { return zonedInstant(match[1], match[2], timeZone) }
  catch { throw new UserFacingError("This time crosses a daylight-saving change. Choose another time.") }
}

/**
 * The instant a calendar day (YYYY-MM-DD) begins in `timeZone`, for day filters and windows.
 * A few zones change clocks at midnight, so 00:00 can be skipped; the day then begins at 01:00.
 */
export function dayStartInstant(day: string, timeZone: string): Date {
  try { return zonedInstant(day, "00:00", timeZone) } catch { return zonedInstant(day, "01:00", timeZone) }
}

/** The zone's name on the typed date, for the label beside a time field: "Eastern Standard Time". */
export function wallTimeZoneName(value: string, timeZone: string) {
  try { return timeZoneName(timeZone, wallTimeToInstant(value, timeZone)) } catch { return timeZoneName(timeZone) }
}
