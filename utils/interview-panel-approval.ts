import { activeMemberWhere } from "@/lib/permissions";
import type { AppTransactionClient } from "@/utils/prisma";
import type { InterviewScope } from "@/lib/interview-access";
import { interviewActor } from "@/utils/interview-access";
import { approvedBookingPanel } from "@/utils/interview-collaboration";
import { isRecused } from "@/lib/recusal";
import { graduateClubAccess } from "@/lib/graduate-access";
import { interviewerAccessHref, panelsWaitingNotification } from "@/lib/interview-panel-approval";

export const panelsWaitingNotificationPrefix = "interview-panels-waiting:";

/**
 * Tells the club's other active owners that booked rooms wait for their approval. One notice per
 * owner per approved schedule (eventKey), inside the approving transaction, so it exists exactly
 * when the bookings do. Stored text names the approver and a room count, never an applicant.
 */
export async function notifyOwnersPanelsWaiting(tx: AppTransactionClient, input: { clubId: string; actorId: string; importId: string; rooms: { id: string; roundId: string }[] }) {
  if (!input.rooms.length) return 0;
  const candidates = await tx.clubMember.findMany({ where: { clubId: input.clubId, isOwner: true, userId: { not: input.actorId }, ...activeMemberWhere, user: { disabledAt: null } }, select: { userId: true, isOwner: true, status: true, alumniSince: true } });
  // A graduate kept as owner can only hand the club over, so they could not act on this.
  const owners: { userId: string }[] = [];
  for (const owner of candidates) if (!(await graduateClubAccess(tx, owner)).handOverOnly) owners.push(owner);
  if (!owners.length) return 0;
  const profile = (await tx.user.findUnique({ where: { id: input.actorId }, select: { studentProfile: { select: { firstName: true, lastName: true } } } }))?.studentProfile;
  const text = panelsWaitingNotification(profile ? `${profile.firstName} ${profile.lastName}` : null, input.rooms.length);
  await tx.userNotification.createMany({ skipDuplicates: true, data: owners.map(owner => ({ userId: owner.userId, clubId: input.clubId, type: "INTERVIEW",
    eventKey: `${panelsWaitingNotificationPrefix}${input.importId}`, ...text, href: interviewerAccessHref(input.clubId, input.rooms[0].roundId) })) });
  return owners.length;
}

/**
 * True only when owner approval of the room's panel is the one thing between this member and the
 * booked interview: they are a current interviewer named on the room's panel, the applicant is
 * still interviewing in this identified round, and nothing else (their own application, a recusal,
 * a removed manual grant, a closed or changed room) stands in the way. Everything else stays the
 * uniform denial, so the answer tells a member nothing beyond their own place on that room's panel.
 */
export async function waitingForPanelApproval(tx: AppTransactionClient, scope: InterviewScope & { bookingId?: string; slotId?: string; roomId?: string }, userId: string) {
  let actor: Awaited<ReturnType<typeof interviewActor>>;
  try { actor = await interviewActor(tx, scope.clubId, userId); } catch { return false; }
  if (!actor.caps.participate) return false;
  const app = await tx.application.findFirst({ where: { id: scope.applicationId, clubId: scope.clubId, status: "INTERVIEWING", roundId: scope.roundId }, select: { id: true, studentId: true, round: { select: { anonymousReview: true, archivedAt: true } } } });
  if (!app || app.studentId === userId || app.round.anonymousReview || app.round.archivedAt) return false;
  if (await isRecused(tx, app.id, actor.member.id)) return false;
  const booking = await tx.interviewBooking.findUnique({ where: { applicationId_roundId: { applicationId: scope.applicationId, roundId: scope.roundId } }, include: { slot: { include: { room: true, panelScheduleVersion: true } } } });
  const room = booking?.slot.room;
  if (!booking || !room || !room.isOpen || room.clubId !== scope.clubId || room.roundId !== scope.roundId || booking.slot.panelScheduleVersionId) return false;
  if (scope.bookingId && scope.bookingId !== booking.id || scope.slotId && scope.slotId !== booking.slotId || scope.roomId && scope.roomId !== room.id) return false;
  if (!room.panelMemberIds.includes(actor.member.id)) return false;
  if ((await approvedBookingPanel(tx, scope, booking))?.includes(actor.member.id)) return false;
  // A grant an owner removed by hand does not come back with the room's approval.
  const grant = await tx.interviewPanelAssignment.findUnique({ where: { applicationId_roundId_memberId: { applicationId: app.id, roundId: scope.roundId, memberId: actor.member.id } }, select: { bookingManaged: true, revokedAt: true } });
  return !grant || grant.bookingManaged || !grant.revokedAt;
}
