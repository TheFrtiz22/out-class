import { activeMemberWhere, hasPermission } from "@/lib/permissions"
import { panelApprovedPrefix } from "@/lib/notification-actions"
import type { AppTransactionClient } from "@/utils/prisma"

/**
 * When an owner approves interviewers, tell the leaders who asked for that approval (Ask an owner to confirm) so
 * they don't have to keep checking. Only askers for this draft (since it was created), who still manage interviews
 * in the club, and never the approving owner. Commits with the publication; delivery runs as for other notices.
 */
export async function notifyPanelApprovalAskers(tx: AppTransactionClient, input: { clubId: string; roundId: string; proposalCreatedAt: Date; approverId: string; publicationId: string }) {
  const asks = await tx.auditLog.findMany({ where: { clubId: input.clubId, targetId: input.roundId, action: "interview.panels.approval_requested", createdAt: { gte: input.proposalCreatedAt } }, select: { actorId: true } })
  const askers = [...new Set(asks.map(a => a.actorId))].filter(id => id !== input.approverId)
  if (!askers.length) return 0
  const members = (await tx.clubMember.findMany({ where: { clubId: input.clubId, userId: { in: askers }, ...activeMemberWhere, user: { disabledAt: null } }, select: { userId: true, isOwner: true, permissions: true, status: true, alumniSince: true } })).filter(m => hasPermission(m, "interviews.manage"))
  if (!members.length) return 0
  const [round, approver] = await Promise.all([
    tx.pipelineRound.findFirst({ where: { id: input.roundId, clubId: input.clubId }, select: { name: true, bookingPublishedAt: true } }),
    tx.user.findUnique({ where: { id: input.approverId }, select: { studentProfile: { select: { firstName: true, lastName: true } } } }),
  ])
  const who = approver?.studentProfile ? `${approver.studentProfile.firstName} ${approver.studentProfile.lastName}` : "A club owner"
  const body = `${who} approved the interviewers for ${round?.name || "the interview round"}.${round?.bookingPublishedAt ? "" : " You can publish the schedule now."}`
  const href = `/club/${input.clubId}/workspace?section=recruitment&tool=interviews&interviewTab=schedule&roundId=${input.roundId}&schedule=publish`
  await tx.userNotification.createMany({ data: members.map(m => ({ userId: m.userId, clubId: input.clubId, type: "INTERVIEW" as const, eventKey: `${panelApprovedPrefix}${input.publicationId}:${m.userId}`, title: "Interviewers approved", body, href })), skipDuplicates: true })
  return members.length
}
