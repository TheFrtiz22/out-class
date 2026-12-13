import type { AppTransactionClient } from "@/utils/prisma"

/**
 * The meeting fields a student sees on a public campus event (actions/campus-events.ts publicEventSelect).
 * Agenda, recap and resources are not among them.
 */
export const studentVisibleMeetingFields = { title: true, description: true, date: true, endDate: true, location: true, audience: true, isPublic: true } as const
type VisibleKey = keyof typeof studentVisibleMeetingFields
export type StudentVisibleMeeting = { title: string; description: string | null; date: Date; endDate: Date | null; location: string; audience: string; isPublic: boolean }

const comparable = (key: VisibleKey, value: unknown) =>
  value instanceof Date ? value.getTime() : key === "description" && value === null ? "" : value

/** True when a field present in `after` differs from `before` in a way students would see. */
export function studentVisibleChange(before: StudentVisibleMeeting, after: Partial<Record<VisibleKey, unknown>>) {
  return (Object.keys(studentVisibleMeetingFields) as VisibleKey[])
    .some(key => after[key] !== undefined && comparable(key, before[key]) !== comparable(key, after[key]))
}

/**
 * An approved campus event is public only as approved. When an edit outside the campus event editor
 * changes what students see, the publication goes back to a draft that needs approval again, as an
 * edit in that editor does. Run it in the edit's transaction, with `before` read in it before the
 * update. Returns true when a PUBLISHED publication was reopened.
 */
export async function reopenPublishedEventOnVisibleChange(tx: Pick<AppTransactionClient, "eventPublication">, meetingId: string, before: StudentVisibleMeeting | null, after: Partial<Record<VisibleKey, unknown>>) {
  if (!before || !studentVisibleChange(before, after)) return false
  const reopened = await tx.eventPublication.updateMany({
    where: { eventId: meetingId, status: "PUBLISHED" },
    data: { status: "DRAFT", approvedRevision: null, publishedAt: null },
  })
  return reopened.count > 0
}
