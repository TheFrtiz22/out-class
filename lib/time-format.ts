/**
 * The one place times are turned into text. Instants are stored in UTC; they are converted only
 * here, into the time zone of the person reading them (User.timezone), on the server and in the
 * browser alike. Server code has no browser zone, so every function takes the zone explicitly.
 *
 * Zone names come from lib/timezones.ts and are date-specific: a November instant reads
 * "Eastern Standard Time", a June one "Eastern Daylight Time".
 */
import { humanTimeZone } from "@/lib/timezones"

/** Used only when a zone is missing or unreadable (UVA is the first school). */
export const DEFAULT_TIMEZONE = "America/New_York"

export type TimeValue = Date | string | number
/** "long" = "Eastern Standard Time", "short" = "EST", false = no zone label. */
export type ZoneLabel = "long" | "short" | false

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 100) return false
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true } catch { return false }
}
/** A saved or supplied zone, or the default when it is missing or not an IANA zone. */
export const resolveTimeZone = (value: unknown) => isTimeZone(value) ? value : DEFAULT_TIMEZONE

/** The device's IANA zone, or null where detection fails (old browsers, the server). */
export function detectTimeZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return isTimeZone(zone) ? zone : null
  } catch { return null }
}

function instant(value: TimeValue) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

// Building Intl formatters is slow; lists format many instants with the same options.
const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string, options: Intl.DateTimeFormatOptions) {
  const key = `${timeZone}|${JSON.stringify(options)}`
  let found = formatters.get(key)
  if (!found) { found = new Intl.DateTimeFormat("en-US", { timeZone, ...options }); formatters.set(key, found) }
  return found
}

/** The zone's name on that date: "Eastern Standard Time" in November, "Eastern Daylight Time" in June. */
export function timeZoneName(timeZone: string, at: TimeValue = new Date(), style: "long" | "short" = "long") {
  const zone = resolveTimeZone(timeZone), date = instant(at) ?? new Date()
  if (style === "long") return humanTimeZone(zone, date)
  return formatter(zone, { timeZoneName: "short" }).formatToParts(date).find(part => part.type === "timeZoneName")?.value ?? zone
}

const withZone = (text: string, timeZone: string, at: Date, zone: ZoneLabel) => zone ? `${text} ${timeZoneName(timeZone, at, zone)}` : text
const clock: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", hour12: true }
const dayStyles = {
  short: { month: "short", day: "numeric" },
  medium: { month: "short", day: "numeric", year: "numeric" },
  weekday: { weekday: "short", month: "short", day: "numeric" },
  long: { weekday: "long", month: "long", day: "numeric", year: "numeric" },
} satisfies Record<string, Intl.DateTimeFormatOptions>
export type DayStyle = keyof typeof dayStyles

/** "3:00 PM Eastern Standard Time". Pass `zone: false` where a label is already shown nearby. */
export function formatTime(value: TimeValue, timeZone: string, options: { zone?: ZoneLabel } = {}) {
  const date = instant(value), zone = resolveTimeZone(timeZone)
  return date ? withZone(formatter(zone, clock).format(date), zone, date, options.zone ?? "long") : ""
}
/** The calendar day the instant falls on in that zone: "Nov 26, 2026". */
export function formatDate(value: TimeValue, timeZone: string, options: { day?: DayStyle } = {}) {
  const date = instant(value)
  return date ? formatter(resolveTimeZone(timeZone), dayStyles[options.day ?? "medium"]).format(date) : ""
}
/** "Nov 26, 2026, 3:00 PM Eastern Standard Time". */
export function formatDateTime(value: TimeValue, timeZone: string, options: { day?: DayStyle; zone?: ZoneLabel } = {}) {
  const date = instant(value), zone = resolveTimeZone(timeZone)
  return date ? withZone(formatter(zone, { ...dayStyles[options.day ?? "medium"], ...clock }).format(date), zone, date, options.zone ?? "long") : ""
}
/** "Oct 21" for list rows, or "Oct 21, 2025" outside the current year, both judged in that zone. */
export function formatShortDate(value: TimeValue, timeZone: string, now: TimeValue = new Date()) {
  const date = instant(value), zone = resolveTimeZone(timeZone)
  if (!date) return ""
  const year = (at: Date) => formatter(zone, { year: "numeric" }).format(at)
  return formatter(zone, dayStyles[year(date) === year(instant(now) ?? new Date()) ? "short" : "medium"]).format(date)
}
/** "3:00 PM – 3:30 PM Eastern Standard Time"; the zone is named once, as of the start. */
export function formatTimeRange(start: TimeValue, end: TimeValue, timeZone: string, options: { zone?: ZoneLabel } = {}) {
  const from = instant(start), to = instant(end), zone = resolveTimeZone(timeZone)
  if (!from || !to) return ""
  return withZone(`${formatter(zone, clock).format(from)} – ${formatter(zone, clock).format(to)}`, zone, from, options.zone ?? "long")
}
/** The YYYY-MM-DD day the instant falls on in that zone, for grouping and comparisons. */
export function dayKeyIn(value: TimeValue, timeZone: string) {
  const date = instant(value)
  if (!date) return ""
  const parts = Object.fromEntries(formatter(resolveTimeZone(timeZone), { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}
