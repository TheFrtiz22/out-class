/**
 * Decisions for the "Your device is set to Pacific Time. Update your timezone?" prompt
 * (contexts/time-zone.tsx), kept apart from React so they can be tested.
 */

function offsetMinutes(timeZone: string, at: Date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map(part => [part.type, part.value]))
  return Math.round((Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute) - at.getTime()) / 60000)
}

/**
 * True when two zones read the same clock all year (America/New_York and America/Detroit, or an
 * alias such as Asia/Calcutta and Asia/Kolkata). Asking someone to switch between them would be
 * noise. Compared now and at three later points so zones that differ only in daylight saving
 * (America/Phoenix and America/Denver) are still told apart.
 */
export function sameWallClock(a: string, b: string, now = new Date()) {
  try {
    return [0, 91, 182, 273].every(days => {
      const at = new Date(now.getTime() + days * 86400000)
      return offsetMinutes(a, at) === offsetMinutes(b, at)
    })
  } catch { return false }
}

/** "Pacific Time": the zone's season-neutral name, or its IANA id where the runtime has none. */
export function zoneGenericName(timeZone: string, now = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(now).find(part => part.type === "timeZoneName")?.value ?? timeZone
  } catch { return timeZone }
}

/** Remembered per saved-and-device pair, so a dismissed prompt returns only if either changes. */
export const timeZonePromptKey = (saved: string, device: string) => `outclass.time-zone-prompt:${saved}>${device}`
