"use client"

import { useTimeZone } from "@/contexts/time-zone"
import { formatDate, formatDateTime, formatTime, type ZoneLabel } from "@/lib/time-format"

/**
 * A stored instant as text in the viewer's saved time zone (lib/time-format.ts), for timestamps shown
 * inline: "Nov 20, 2026, 3:00 PM EST". Use it instead of `toLocaleString()`, which reads the device's
 * zone and names none. A plain date (`kind="date"`) carries no zone label.
 */
export function ViewerTime({ value, kind = "dateTime", zone = "short" }: { value: Date | string | number; kind?: "dateTime" | "date" | "time"; zone?: ZoneLabel }) {
  const timeZone = useTimeZone()
  return <>{kind === "date" ? formatDate(value, timeZone) : kind === "time" ? formatTime(value, timeZone, { zone }) : formatDateTime(value, timeZone, { zone })}</>
}
