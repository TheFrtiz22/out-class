import { activeMemberWhere } from "@/lib/permissions";
import type { AppTransactionClient } from "@/utils/prisma"
import { loadPanelPlanningScene } from "@/utils/panel-planning"
import { validatePanelDocument, panelOptionsSchema, sameSessionTime, sessionsOverlap, type PanelAssignment, type PanelSession } from "@/lib/panel-proposals"
import { overlaps } from "@/lib/interview-rooms"
import { SCHEDULE_IMPORT_BOOKING_ACTION } from "@/lib/interview-schedule-sheet"

type OfferedTime = { id: string; startTime: Date; endTime: Date; buffer: number; location: string; memberIds: string[] }
const placeKey = (location: string) => location.trim().toLowerCase()
/**
 * Times an interview schedule upload has taken since they were opened (actions/interview-schedule.ts lets an
 * upload book over a time nobody has booked). A time is taken when it overlaps an uploaded interview, other than
 * this applicant's own, that is at the same location in this club or whose panel includes one of its interviewers.
 * The panel counts whether or not an owner has approved it (only approved ones are official commitments,
 * utils/panel-planning.ts), and a room closed since keeps its booked interviews.
 */
async function takenByUpload(tx: AppTransactionClient, clubId: string, times: OfferedTime[], applicationId: string) {
  if (!times.length) return new Set<string>()
  const memberIds = [...new Set(times.flatMap(t => t.memberIds))]
  // The same people's memberships in every club: another club's upload can hold them too.
  const memberships = memberIds.length ? await tx.clubMember.findMany({ where: { user: { memberships: { some: { id: { in: memberIds } } } } }, select: { id: true, userId: true } }) : []
  const userOf = new Map(memberships.map(m => [m.id, m.userId]))
  const booked = await tx.interviewSlot.findMany({ where: {
    startTime: { lt: new Date(Math.max(...times.map(t => +t.endTime)) + 3600000) }, endTime: { gt: new Date(Math.min(...times.map(t => +t.startTime)) - 3600000) },
    bookings: { some: { applicationId: { not: applicationId } } },
    OR: [{ clubId }, { panelScheduleVersionId: null, room: { panelMemberIds: { hasSome: memberships.map(m => m.id) } } }],
  }, select: { id: true, clubId: true, startTime: true, endTime: true, panelScheduleVersionId: true, room: { select: { location: true, buffer: true, panelMemberIds: true } }, bookings: { select: { id: true, applicationId: true } } } })
  const clashes = times.flatMap(time => booked.filter(slot => {
    if (slot.id === time.id) return false
    const room = slot.room, users = new Set(time.memberIds.map(id => userOf.get(id)))
    if (!room) return false
    if (slot.clubId === clubId && placeKey(room.location) === placeKey(time.location) && overlaps(time, slot)) return true
    return !slot.panelScheduleVersionId && room.panelMemberIds.some(id => userOf.has(id) && users.has(userOf.get(id)))
      && sessionsOverlap({ startTime: time.startTime.toISOString(), endTime: time.endTime.toISOString(), buffer: time.buffer }, { startTime: slot.startTime.toISOString(), endTime: slot.endTime.toISOString(), buffer: room.buffer })
  }).map(slot => ({ timeId: time.id, bookingIds: slot.bookings.filter(b => b.applicationId !== applicationId).map(b => b.id) })))
  if (!clashes.length) return new Set<string>()
  const uploaded = new Set((await tx.auditLog.findMany({ where: { action: SCHEDULE_IMPORT_BOOKING_ACTION, targetId: { in: [...new Set(clashes.flatMap(c => c.bookingIds))] } }, select: { targetId: true } })).map(a => a.targetId))
  return new Set(clashes.filter(c => c.bookingIds.some(id => uploaded.has(id))).map(c => c.timeId))
}
/** One current staffing gate for publication, applicant reads and reservation confirmation. */
export async function interviewBookingCoverage(tx: AppTransactionClient, clubId: string, roundId: string, applicant?: { id: string; studentId: string }) {
  const live = await loadPanelPlanningScene(tx, { clubId, roundId })
  const slots = await tx.interviewSlot.findMany({ where: { clubId, room: { roundId, isOpen: true }, startTime: { gt: new Date() } }, include: { room: true, _count: { select: { bookings: true } } } })
  // Each published schedule is read once: its document lists every session, so loading it with every
  // slot made one page load grow with the square of the number of times.
  const active = await tx.interviewPanelScheduleVersion.findFirst({ where: { clubId, roundId, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { id: true } })
  const versionIds = [...new Set([...(active ? [active.id] : []), ...slots.flatMap(s => s.panelScheduleVersionId ? [s.panelScheduleVersionId] : [])])]
  const versions = new Map((versionIds.length ? await tx.interviewPanelScheduleVersion.findMany({ where: { id: { in: versionIds } }, select: { id: true, publishedBy: true, document: true } }) : []).map(v => {
    const document = v.document as { assignments?: PanelAssignment[]; sessions?: PanelSession[]; options?: unknown } | null
    return [v.id, { publishedBy: v.publishedBy, options: document?.options, sessions: new Map((document?.sessions ?? []).map(s => [s.id, s])), assignments: new Map((document?.assignments ?? []).map(a => [`${a.slotId}:${a.memberId}`, a])) }] as const
  }))
  const owners = await tx.clubMember.findMany({ where: { clubId, isOwner: true, ...activeMemberWhere, user: { disabledAt: null } }, select: { userId: true } })
  const revocations = applicant ? await tx.interviewPanelAssignment.findMany({ where: { applicationId: applicant.id, roundId, bookingManaged: false, revokedAt: { not: null } } }) : []
  const assignments: PanelAssignment[] = []
  const approved = new Set<string>(), staffed = new Set<string>()
  const times: OfferedTime[] = []
  for (const slot of slots) {
    const room = slot.room!, version = slot.panelScheduleVersionId ? versions.get(slot.panelScheduleVersionId) : undefined, publisher = version?.publishedBy ?? room.panelApprovedBy
    // The slot's own staffing source (published panel, else the room approval), valid or not.
    const ids = slot.panelScheduleVersionId ? slot.publishedPanelMemberIds : room.panelApprovedBy ? room.approvedPanelMemberIds.filter(id => room.panelMemberIds.includes(id)) : []
    if (ids.length) staffed.add(slot.id)
    if (!publisher || !owners.some(o => o.userId === publisher)) continue
    const session = version?.sessions.get(slot.id)
    if (slot.panelScheduleVersionId && !(session && sameSessionTime(session, { ...session, roomId: room.id, startTime: slot.startTime.toISOString(), endTime: slot.endTime.toISOString(), buffer: room.buffer }) && session.required === (slot.interviewersNeeded ?? room.interviewersNeeded))) continue
    approved.add(slot.id)
    times.push({ id: slot.id, startTime: slot.startTime, endTime: slot.endTime, buffer: room.buffer, location: room.location, memberIds: ids })
    for (const memberId of ids) {
      const old = version?.assignments.get(`${slot.id}:${memberId}`)
      assignments.push({ slotId: slot.id, memberId, locked: false, source: "EXISTING", ...(old?.availabilityOverrideId ? { availabilityOverrideId: old.availabilityOverrideId } : {}) })
    }
  }
  const scene = { ...live.scene, members: live.scene.members.map(m => revocations.some(g => g.memberId === m.id) ? { ...m, evidenceAccess: false } : m) }
  // Self-review is never an authorized panel position for this applicant.
  if (applicant) {
    const self = await tx.clubMember.findMany({ where: { clubId, userId: applicant.studentId }, select: { id: true } })
    // A member who stepped out of this applicant (conflict of interest) cannot sit on their panel either,
    // so a session staffed by them is not bookable for this applicant; they pick another time.
    const recused = await tx.applicantRecusal.findMany({ where: { applicationId: applicant.id, liftedAt: null }, select: { memberId: true } })
    scene.members = scene.members.map(m => self.some(s => s.id === m.id) || recused.some(r => r.memberId === m.id) ? { ...m, evidenceAccess: false } : m)
  }
  const parsedOptions = panelOptionsSchema.safeParse(active ? versions.get(active.id)?.options : undefined)
  const validation = validatePanelDocument({ version: 1, window: live.window ?? { start: new Date().toISOString(), end: new Date(Date.now() + 1).toISOString() }, options: parsedOptions.success ? parsedOptions.data : { maxConsecutiveMinutes: null, breakMinutes: 15 }, sessions: scene.sessions, assignments }, scene)
  const taken = applicant ? await takenByUpload(tx, clubId, times, applicant.id) : new Set<string>()
  // A time with no staffing source at all and no bookings is simply not offered; it never blocks
  // publishing. A time whose panel or approval is no longer valid keeps reporting that problem.
  const booked = new Map(slots.map(s => [s.id, s._count.bookings]))
  return validation.sessions.filter(row => booked.has(row.slotId)).map(row => ({ slotId: row.slotId, bookable: approved.has(row.slotId) && row.unfilled === 0 && row.status === "FULLY_STAFFED" && !taken.has(row.slotId), unoffered: !staffed.has(row.slotId) && !booked.get(row.slotId), reasons: [
    ...(taken.has(row.slotId) ? ["Another interview now uses this location or interviewer."] : []),
    ...(!approved.has(row.slotId) ? ["Panel approval is required."] : []),
    ...(row.unfilled ? [`${row.unfilled} unfilled interviewer position${row.unfilled === 1 ? "" : "s"}.`] : []),
    ...validation.issues.filter(i => i.slotId === row.slotId).map(i => i.message),
  ] }))
}
