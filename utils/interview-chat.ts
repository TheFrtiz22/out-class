import type { AppTransactionClient } from "@/utils/prisma";
import { prisma } from "@/utils/prisma";
import type { InterviewScope } from "@/lib/interview-access";
import { CHAT_IDLE_MS, CHAT_LEAVE_GRACE_MS, CHAT_ROOM_LIMIT } from "@/lib/interview-chat";

/** The interview is done once every current panelist who opened it has submitted. */
export async function interviewChatOpen(tx: AppTransactionClient, scope: InterviewScope, ownCompletedAt: Date | null) {
  if (!ownCompletedAt) return true;
  const { applicationId, roundId } = scope;
  return !!await tx.interviewRecord.findFirst({ where: { applicationId, roundId, completedAt: null, interviewer: { interviewAssignments: { some: { applicationId, roundId, revokedAt: null } } } }, select: { id: true } });
}

/** Call before the reader's own presence is refreshed: leftovers from a room that emptied are deleted, never shown. */
export async function readInterviewChat(tx: AppTransactionClient, scope: InterviewScope, sessionId: string, ownCompletedAt: Date | null) {
  const open = await interviewChatOpen(tx, scope, ownCompletedAt);
  const rows = await tx.interviewChatMessage.findMany({ where: { sessionId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CHAT_ROOM_LIMIT });
  if (!rows.length) return { open, rows };
  const occupied = open && await tx.interviewPresence.findFirst({ where: { sessionId, seenAt: { gt: new Date(Date.now() - CHAT_IDLE_MS) } }, select: { id: true } });
  if (occupied) return { open, rows: rows.reverse() };
  await tx.interviewChatMessage.deleteMany({ where: { sessionId } });
  return { open, rows: [] };
}

/** After someone leaves: the last person out clears the chat. */
export async function clearInterviewChatIfEmpty(tx: AppTransactionClient, sessionId: string) {
  if (!await tx.interviewPresence.findFirst({ where: { sessionId, seenAt: { gt: new Date(Date.now() - CHAT_LEAVE_GRACE_MS) } }, select: { id: true } }))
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
