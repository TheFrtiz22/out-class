/**
 * `datetime-local` values (YYYY-MM-DDTHH:MM) and stored UTC instants, in a named time zone.
 * A person types wall time in their own zone (User.timezone); it is converted to UTC before saving
 * and back only for display. Built on the existing daylight-saving-safe conversion.
 */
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
  const match = WALL.exec(value)
  if (!match) throw new Error("Choose a valid date and time.")
  return zonedInstant(match[1], match[2], timeZone)
}

/** The zone's name on the typed date, for the label beside a time field: "Eastern Standard Time". */
export function wallTimeZoneName(value: string, timeZone: string) {
  try { return timeZoneName(timeZone, wallTimeToInstant(value, timeZone)) } catch { return timeZoneName(timeZone) }
}
