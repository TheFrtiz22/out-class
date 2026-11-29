import { z } from "zod"
import { isTimeZone } from "@/lib/time-format"

/**
 * The IANA zone a scheduled item's times were typed in: the creator's saved zone (User.timezone).
 * Stored beside the UTC instant so the creator's intent survives, and so anything that repeats can
 * follow that zone's daylight saving. Optional: clients that do not send it leave the stored value.
 */
export const timeZoneInput = z.string().max(100).refine(isTimeZone, "Choose a valid time zone.").optional()
