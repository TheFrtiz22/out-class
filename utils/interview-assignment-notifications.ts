import { activeMemberWhere } from "@/lib/permissions";
import { clubInterviewHref, interviewEntryHref } from "@/lib/interview-entry";
import { formatDateTime } from "@/lib/time-format"
import type { AppTransactionClient } from "@/utils/prisma";
import type { InterviewPanelAssignment } from "@prisma/client";
import { collaborationAccess } from "@/utils/interview-collaboration";

export const assignmentNotificationPrefix = "interview-assignment:";
/** Notices that say the recipient has an interview (assigned, or its time moved): sent only while they still do. */
export const assignmentNotificationNeedsAccess = (eventKey: string) => eventKey.startsWith(assignmentNotificationPrefix) && /:(assigned|moved):/.test(eventKey);
export async function notifyInterviewAssignment(tx: AppTransactionClient, grant: InterviewPanelAssignment, kind: "assigned" | "cancelled") {
  const member = await tx.clubMember.findUniqueOrThrow({ where: { id: grant.memberId } });
  const eventKey = `${assignmentNotificationPrefix}${grant.id}:${kind}:${grant.bookingId || grant.grantedAt.toISOString()}`;
  // Stored/email content is deliberately generic. Names and times are projected under current access on inbox reads.
  await tx.userNotification.createMany({ data: [{ userId: member.userId, clubId: member.clubId, eventKey, type: "INTERVIEW", title: kind === "assigned" ? "Interview assignment" : "Interview assignment changed", body: kind === "assigned" ? "You have an interview assignment. Open the interview room to review its current details." : "An interview assignment was cancelled or changed. Check your current interview list.", href: clubInterviewHref(member.clubId, `interviewTab=rooms&applicationId=${grant.applicationId}&roundId=${grant.roundId}`) }], skipDuplicates: true });
}
export async function currentAssignmentNotification(tx: AppTransactionClient, notification: { eventKey: string | null; href: string; clubId: string | null }, userId: string) {
  if (!notification.eventKey?.startsWith(assignmentNotificationPrefix) || !notification.clubId) return null;
  if (notification.eventKey.includes(":cancelled:")) return null;
  const query = new URL(notification.href, "https://out-class.net").searchParams;
  const scope = { clubId: notification.clubId, applicationId: query.get("applicationId") || "", roundId: query.get("roundId") || "" };
  try {
    // Skip stale contexts cheaply. Full current authorization remains mandatory below.
    const current = await tx.application.findFirst({ where: { id: scope.applicationId, clubId: scope.clubId, roundId: scope.roundId }, select: { id: true } });
    if (!current) return null;
    const grant = await tx.interviewPanelAssignment.findFirst({ where: { applicationId: scope.applicationId, roundId: scope.roundId, revokedAt: null, member: { userId, clubId: scope.clubId, ...activeMemberWhere, user: { disabledAt: null } } }, select: { id: true } });
    if (!grant) return null;
    const actor = await collaborationAccess(tx, scope, userId, "share");
    if (actor.app.roundId !== scope.roundId) return null;
    const booking = await tx.interviewBooking.findUnique({ where: { applicationId_roundId: { applicationId: scope.applicationId, roundId: scope.roundId } }, include: { slot: { include: { room: true } } } });
    const p = await tx.studentProfile.findUnique({ where: { userId: actor.app.studentId }, select: { firstName: true, lastName: true } });
    // The time is written for this recipient: their saved zone, never the server's (which is UTC).
    const reader = await tx.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    const moved = notification.eventKey.includes(":moved:");
    return { title: `${moved ? "Interview time changed" : "Interview assignment"} · ${actor.round.name}`, body: `${p ? `${p.firstName} ${p.lastName}` : "Applicant"}${booking?.slot.room ? ` · ${booking.slot.room.name} · ${formatDateTime(booking.slot.startTime, reader?.timezone ?? "")}` : ""}`, href: booking?.slot.room ? interviewEntryHref({ ...scope, slotId: booking.slotId, roomId: booking.slot.room.id, bookingId: booking.id }) : notification.href };
  } catch { return null; }
}

/** Before deleting a booking, notify active direct grants as well as booking-managed grants. */
export async function notifyInterviewBookingChange(tx: AppTransactionClient, booking: { id: string; applicationId: string; roundId: string | null }) {
  if (!booking.roundId) return;
  const grants = await tx.interviewPanelAssignment.findMany({ where: { applicationId: booking.applicationId, roundId: booking.roundId, revokedAt: null } });
  for (const grant of grants) await notifyInterviewAssignment(tx, { ...grant, bookingId: booking.id }, "cancelled");
}

/**
 * A booking moved to another time in the same room (its id, and so the panel's access, is unchanged):
 * one notice per interviewer who keeps access. `moveId` names the change (an upload moves a booking at
 * most once), so moving back to an earlier time is told again.
 */
export async function notifyInterviewTimeChange(tx: AppTransactionClient, booking: { id: string; applicationId: string; roundId: string | null }, moveId: string, grantIds: string[]) {
  if (!booking.roundId || !grantIds.length) return;
  const grants = await tx.interviewPanelAssignment.findMany({ where: { id: { in: grantIds }, applicationId: booking.applicationId, roundId: booking.roundId, revokedAt: null }, include: { member: { select: { userId: true, clubId: true } } } });
  // Stored/email content is generic, as for assignments. Names and the new time are projected under current access on inbox reads.
  await tx.userNotification.createMany({ data: grants.map(grant => ({ userId: grant.member.userId, clubId: grant.member.clubId, eventKey: `${assignmentNotificationPrefix}${grant.id}:moved:${booking.id}:${moveId}`, type: "INTERVIEW" as const,
    title: "Interview time changed", body: "An interview you’re assigned to has a new time. Open the interview room to review its current details.",
    href: clubInterviewHref(grant.member.clubId, `interviewTab=rooms&applicationId=${grant.applicationId}&roundId=${grant.roundId}`) })), skipDuplicates: true });
}
