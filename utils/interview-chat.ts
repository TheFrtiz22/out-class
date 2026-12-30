import type { AppTransactionClient } from "@/utils/prisma";
import { prisma } from "@/utils/prisma";
import { activeMemberWhere } from "@/lib/permissions";
import type { InterviewScope } from "@/lib/interview-access";
import { CHAT_IDLE_MS, CHAT_LEAVE_GRACE_MS, CHAT_ROOM_LIMIT, interviewChatTopic, type InterviewChatView } from "@/lib/interview-chat";

/** The interview is done once every current panelist who opened it has submitted. `panelIds` is the approved
 * panel of a booked room (null when unscheduled): someone taken off it can no longer finish, so they don't count. */
export async function interviewChatOpen(tx: AppTransactionClient, scope: InterviewScope, panelIds: string[] | null, ownCompletedAt: Date | null) {
  if (!ownCompletedAt) return true;
  const { applicationId, roundId } = scope;
  return !!await tx.interviewRecord.findFirst({ where: { applicationId, roundId, completedAt: null, ...(panelIds ? { interviewerId: { in: panelIds } } : {}), interviewer: { ...activeMemberWhere, user: { disabledAt: null }, interviewAssignments: { some: { applicationId, roundId, revokedAt: null } }, recusals: { none: { applicationId, liftedAt: null } } } }, select: { id: true } });
}

/** Call before the reader's own presence is refreshed: leftovers from a room that emptied are deleted, never shown.
 * A recent message counts as someone being there, so one sent before its sender's next room poll is kept. */
export async function readInterviewChat(tx: AppTransactionClient, scope: InterviewScope, sessionId: string, panelIds: string[] | null, ownCompletedAt: Date | null) {
  const open = await interviewChatOpen(tx, scope, panelIds, ownCompletedAt);
  const rows = await tx.interviewChatMessage.findMany({ where: { sessionId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CHAT_ROOM_LIMIT });
  if (!rows.length) return { open, rows };
  const recent = new Date(Date.now() - CHAT_IDLE_MS);
  const occupied = open && (rows[0].createdAt > recent || await tx.interviewPresence.findFirst({ where: { sessionId, seenAt: { gt: recent } }, select: { id: true } }));
  if (occupied) return { open, rows: rows.reverse() };
  await tx.interviewChatMessage.deleteMany({ where: { sessionId } });
  return { open, rows: [] };
}

/** The authorized viewer's chat. Author names are a plain read: no row locks on people who may have left. */
export async function presentInterviewChat(tx: AppTransactionClient, scope: InterviewScope, session: { id: string }, viewer: { id: string; userId: string }, panelIds: string[] | null, ownCompletedAt: Date | null): Promise<InterviewChatView> {
  const { open, rows } = await readInterviewChat(tx, scope, session.id, panelIds, ownCompletedAt);
  const authorIds = [...new Set(rows.map(row => row.memberId))];
  const authors = authorIds.length ? await tx.clubMember.findMany({ where: { id: { in: authorIds }, clubId: scope.clubId }, include: { user: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } } }) : [];
  const names = new Map(authors.map(author => [author.id, author.user.studentProfile ? `${author.user.studentProfile.firstName} ${author.user.studentProfile.lastName}` : "Interviewer"]));
  return { open, channel: interviewChatTopic(viewer.userId, session.id), messages: rows.map(row => ({ id: row.id, name: names.get(row.memberId) || "Interviewer", mine: row.memberId === viewer.id, body: row.body })) };
}

/** Tells the other interviewers in the room to read the chat now. Best effort, after the message is
 * committed: a missed signal is covered by the room poll. */
export async function signalInterviewChat({ applicationId, roundId }: InterviewScope, sessionId: string, senderMemberId: string) {
  try {
    const present = await prisma.interviewPresence.findMany({ where: { sessionId, memberId: { not: senderMemberId }, seenAt: { gt: new Date(Date.now() - CHAT_LEAVE_GRACE_MS) } }, select: { memberId: true } });
    if (!present.length) return;
    const recipients = (await prisma.clubMember.findMany({ where: { id: { in: [...new Set(present.map(row => row.memberId))] }, ...activeMemberWhere, interviewAssignments: { some: { applicationId, roundId, revokedAt: null } }, recusals: { none: { applicationId, liftedAt: null } } }, select: { userId: true } })).map(row => row.userId);
    await prisma.$executeRaw`SELECT public.outclass_signal_interview_chat(${sessionId}, ${recipients}::text[])`;
  } catch { console.warn(JSON.stringify({ event: "interview_chat.signal_failed" })); }
}

/** After someone leaves: the last person out, or anyone leaving a finished interview, clears the chat. */
export async function clearInterviewChatOnLeave(tx: AppTransactionClient, scope: InterviewScope, sessionId: string, panelIds: string[] | null, ownCompletedAt: Date | null) {
  if (!await interviewChatOpen(tx, scope, panelIds, ownCompletedAt) || !await tx.interviewPresence.findFirst({ where: { sessionId, seenAt: { gt: new Date(Date.now() - CHAT_LEAVE_GRACE_MS) } }, select: { id: true } }))
    await tx.interviewChatMessage.deleteMany({ where: { sessionId } });
}

/** Cron sweep for rooms whose tabs were closed without leaving. */
export async function purgeAbandonedInterviewChats(now = Date.now()) {
  const cutoff = new Date(now - CHAT_IDLE_MS);
  const stale = await prisma.interviewChatMessage.findMany({ where: { createdAt: { lt: cutoff } }, select: { sessionId: true }, distinct: ["sessionId"], take: 500 });
  if (!stale.length) return 0;
  const ids = [...new Set(stale.map(row => row.sessionId))];
  const occupied = new Set((await prisma.interviewPresence.findMany({ where: { sessionId: { in: ids }, seenAt: { gt: cutoff } }, select: { sessionId: true } })).map(row => row.sessionId));
  const empty = ids.filter(id => !occupied.has(id));
  // Only old messages: someone may have just re-entered and started a new chat.
  return empty.length ? (await prisma.interviewChatMessage.deleteMany({ where: { sessionId: { in: empty }, createdAt: { lt: cutoff } } })).count : 0;
}
