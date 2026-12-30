import { createHash } from "node:crypto"

/** The RSVP list names an imported RSVP by this key, never by account ID (actions/rsvp-sheet.ts removes
 * by it). Bound to the event, so a key from one event's list does nothing on another. */
export const importedRsvpKey = (eventId: string, userId: string) => createHash("sha256").update(`imported-rsvp:${eventId}:${userId}`).digest("hex")
