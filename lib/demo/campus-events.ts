// Demo Mode counterparts of actions/campus-events.ts. Each claimed club's public interest
// meetings are its public events; saves and RSVPs stay in the browser store.
import { z } from "zod"
import { demoStore } from "./store"
import { eventFiltersSchema } from "@/lib/campus-event-schemas"
import { eventDateWindow, type CampusEvent, type ManagedCampusEvent } from "@/lib/campus-events"
import { actionSuccess } from "@/lib/action-result"

type State = ReturnType<typeof demoStore.get>
type Meeting = State["meetings"][number]
type EventState = State & { eventSaves?: string[]; eventRsvps?: string[] }

const CATEGORY = ["Professional", "Social", "Academic"] as const
const isEvent = (m: Meeting) => m.isPublic && m.audience === "RECRUITMENT"
const ends = (m: Meeting) => +(m.endDate ?? m.date)
const events = (s: State) => s.meetings.filter(isEvent)

function attending(s: EventState, eventId: string) {
  const own = s.eventRsvps?.includes(eventId) ? 1 : 0
  // A believable crowd: interest meetings already have sign-ups from other students.
  return 14 + ([...eventId].reduce((n, ch) => n + ch.charCodeAt(0), 0) % 23) + own
}

function present(s: EventState, m: Meeting): CampusEvent {
  const index = s.meetings.filter(e => e.clubId === m.clubId).indexOf(m)
  return {
    id: m.id, clubId: m.clubId, clubName: m.club.name, title: m.title, description: m.description,
    allDay: false, date: new Date(m.date).toISOString(), endDate: new Date(m.endDate ?? m.date).toISOString(),
    location: m.location, revision: m.revision ?? 0, category: CATEGORY[index % CATEGORY.length],
    contact: `${m.club.name} recruitment`, rsvpEnabled: true, rsvpRequired: false, capacity: index === 1 ? 40 : null,
    rsvpDeadline: null, template: ["navy", "sage", "academic"][index % 3], flyerUrl: null, rsvpCount: attending(s, m.id),
  }
}

export function getPublicCorkboard(input: unknown = {}) {
  const s = demoStore.get() as EventState, f = eventFiltersSchema.parse(input ?? {}), now = Date.now()
  const range = eventDateWindow(f.period, f.date)
  const query = f.query.toLowerCase()
  const listed = events(s).filter(m =>
    (!f.savedOnly || s.eventSaves?.includes(m.id)) &&
    (!f.clubId || m.clubId === f.clubId) &&
    (!f.location || m.location.toLowerCase().includes(f.location.toLowerCase())) &&
    (range ? +new Date(m.date) < +range.end && ends(m) > +range.start : ends(m) > now) &&
    (!query || [m.title, m.description, m.club.name, m.location].some(v => v.toLowerCase().includes(query))))
    .map(m => present(s, m))
    .filter(e => !f.category || e.category === f.category)
    .sort((a, b) => f.sort === "name" ? a.title.localeCompare(b.title) : (f.sort === "latest" ? -1 : 1) * (+new Date(a.date) - +new Date(b.date)) || a.id.localeCompare(b.id))
  const page = listed.slice(f.page * 60, f.page * 60 + 60)
  const clubs = [...new Map(events(s).map(m => [m.clubId, { id: m.clubId, name: m.club.name }])).values()].sort((a, b) => a.name.localeCompare(b.name))
  return { events: page, total: listed.length, hasMore: (f.page + 1) * 60 < listed.length, clubs }
}

export function getPublicCampusEvent(eventId: string) {
  const s = demoStore.get() as EventState, m = events(s).find(e => e.id === eventId)
  return m ? present(s, m) : null
}

export const getSavedCampusEventIds = () => [...((demoStore.get() as EventState).eventSaves ?? [])]

export function setSavedCampusEvent(input: unknown) {
  const { eventId, saved } = z.object({ eventId: z.string(), saved: z.boolean() }).strict().parse(input)
  return actionSuccess(demoStore.mutate(state => {
    const s = state as EventState
    if (saved && !events(s).some(e => e.id === eventId)) throw new Error("This event is no longer available.")
    s.eventSaves = [...new Set([...(s.eventSaves ?? []).filter(id => id !== eventId), ...(saved ? [eventId] : [])])]
    return { saved }
  }))
}

export const getCampusEventRsvp = (eventId: string) => ({ going: !!(demoStore.get() as EventState).eventRsvps?.includes(eventId) })

export function setCampusEventRsvp(input: unknown) {
  const { eventId, going } = z.object({ eventId: z.string(), going: z.boolean() }).strict().parse(input)
  return demoStore.mutate(state => {
    const s = state as EventState
    if (!events(s).some(e => e.id === eventId)) return { ok: false as const, error: "This event is no longer available." }
    s.eventRsvps = [...new Set([...(s.eventRsvps ?? []).filter(id => id !== eventId), ...(going ? [eventId] : [])])]
    return { ok: true as const, going, count: attending(s, eventId) }
  })
}

export function getMyCampusEventRsvps() {
  const s = demoStore.get() as EventState
  return (s.eventRsvps ?? []).flatMap(id => {
    const m = events(s).find(e => e.id === id)
    return m ? [{ eventId: id, title: m.title, available: true }] : []
  })
}

/** The club's own public events, read-only in Demo: what its Calendar lists under Events. */
export function listClubCampusEvents(clubId: string): ManagedCampusEvent[] {
  const s = demoStore.get() as EventState
  return events(s).filter(m => m.clubId === clubId).sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .map(m => ({ ...present(s, m), status: "PUBLISHED", submittedAt: new Date(m.date).toISOString(), rejectionReason: null, publishedAt: new Date(m.date).toISOString() }))
}
