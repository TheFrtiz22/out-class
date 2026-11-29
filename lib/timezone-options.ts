/**
 * Choices for the time zone setting: every IANA zone in lib/timezones.ts, labelled with its
 * friendly name and standard offset, "Eastern Time (UTC-05:00)". Zones that share a name are told
 * apart by their city. Imported only by the settings dropdown, so the table stays out of other pages.
 */
import { TIMEZONE_NAMES } from "@/lib/timezones"

export type TimeZoneOption = { value: string; label: string; city: string; search: string }

const cityOf = (zone: string) => zone.split("/").slice(1).join(" / ").replaceAll("_", " ") || zone
const minutes = (offset: string) => {
  const match = offset.match(/^UTC([+-])(\d{2}):(\d{2})$/)
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0
}

/** "Eastern Time (UTC-05:00)"; an unknown zone is shown as its IANA id. */
export function timeZoneLabel(zone: string) {
  const info = TIMEZONE_NAMES[zone]
  return info ? `${info.generic} (${info.offset})` : zone
}

/** West to east, then by name and city. */
export const TIMEZONE_OPTIONS: TimeZoneOption[] = Object.entries(TIMEZONE_NAMES)
  .map(([value, info]) => ({ value, label: `${info.generic} (${info.offset})`, city: cityOf(value), offset: minutes(info.offset), search: `${info.generic} ${info.standard} ${info.daylight ?? ""} ${info.offset} ${value.replaceAll("_", " ")}` }))
  .sort((a, b) => a.offset - b.offset || a.label.localeCompare(b.label) || a.city.localeCompare(b.city))
  .map(({ offset: _offset, ...option }) => option)
