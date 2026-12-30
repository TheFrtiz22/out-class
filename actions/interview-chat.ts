"use server";

import { z } from "zod";
import { prisma } from "@/utils/prisma";
import { requireAuth } from "@/utils/auth";
import { ActionError } from "@/lib/action-result";
import { interviewScopeSchema } from "@/lib/interview-access";
import { CHAT_BURST, CHAT_ROOM_LIMIT, chatBodySchema, type InterviewChatView } from "@/lib/interview-chat";
import { CollaborationInitializationRequired, collaborationSession } from "@/utils/interview-collaboration";
import { presentInterviewChat, readInterviewChat, signalInterviewChat } from "@/utils/interview-chat";
import { assertSiteWritable } from "@/utils/site-settings";
import { interviewActionResult, interviewTransactionOptions } from "@/utils/interview-access";

// `id` is chosen by the sender's device, so a retried request never posts twice.
const sendSchema = interviewScopeSchema.extend({ id: z.string().uuid(), body: chatBodySchema }).strict();

/** Posts to the room's temporary interviewer chat. Same authority as the shared timer:
 * current panel access to this application, round and booked room, re-checked on every
 * call. The applicant, recused members and other club members are refused there.
 * Called through /api/interview-chat, so chat never waits behind the page's queued Server Actions. */
async function sendInterviewChatMessageCommand(input: z.infer<typeof sendSchema>): Promise<InterviewChatView> {
  const data = sendSchema.parse(input); const { user, impersonation } = await requireAuth();
  if (impersonation) throw new ActionError("Interviewer chat is unavailable during support sessions.");
  await assertSiteWritable(user.id);
  const sent = await prisma.$transaction(async tx => {
    const { member, session, record, panelIds } = await collaborationSession(tx, data, user.id);
    const existing = await tx.interviewChatMessage.findUnique({ where: { id: data.id } });
    if (existing) {
      if (existing.sessionId !== session.id || existing.memberId !== member.id) throw new ActionError("That message couldn’t be sent.");
      return { sessionId: session.id, memberId: member.id, chat: await presentInterviewChat(tx, data, session, member, panelIds, record.completedAt) };
    }
    // Clears leftovers of a room that emptied before the new message would make it look occupied.
    if (!(await readInterviewChat(tx, data, session.id, panelIds, record.completedAt)).open) throw new ActionError("This interview is finished, so its chat has closed.");
    // The application lock orders sends in a room, so this count cannot race.
    if (await tx.interviewChatMessage.count({ where: { sessionId: session.id, memberId: member.id, createdAt: { gt: new Date(Date.now() - CHAT_BURST.windowMs) } } }) >= CHAT_BURST.messages)
      throw new ActionError("You’re sending messages too quickly. Wait a few seconds and try again.");
    await tx.interviewChatMessage.create({ data: { id: data.id, sessionId: session.id, memberId: member.id, body: data.body, createdAt: new Date() } });
    const kept = await tx.interviewChatMessage.findMany({ where: { sessionId: session.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CHAT_ROOM_LIMIT + 50, select: { id: true } });
    if (kept.length > CHAT_ROOM_LIMIT) await tx.interviewChatMessage.deleteMany({ where: { id: { in: kept.slice(CHAT_ROOM_LIMIT).map(row => row.id) } } });
    return { sessionId: session.id, memberId: member.id, chat: await presentInterviewChat(tx, data, session, member, panelIds, record.completedAt) };
  }, interviewTransactionOptions);
  await signalInterviewChat(data, sent.sessionId, sent.memberId);
  return sent.chat;
}

/** The chat alone, for live signals: the same access check as the room poll, without its other work. */
async function getInterviewChatCommand(input: z.infer<typeof interviewScopeSchema>): Promise<InterviewChatView | null> {
  const data = interviewScopeSchema.parse(input); const { user, impersonation } = await requireAuth();
  if (impersonation) return null;
  try {
    return await prisma.$transaction(async tx => {
      const { member, session, record, panelIds } = await collaborationSession(tx, data, user.id, true);
      return presentInterviewChat(tx, data, session, member, panelIds, record.completedAt);
    }, interviewTransactionOptions);
  } catch (error) { if (error instanceof CollaborationInitializationRequired) return { open: true, messages: [] }; throw error; }
}

export async function getInterviewChat(...args: Parameters<typeof getInterviewChatCommand>) {
  return interviewActionResult(() => getInterviewChatCommand(...args), "getInterviewChat");
}

export async function sendInterviewChatMessage(...args: Parameters<typeof sendInterviewChatMessageCommand>) {
  return interviewActionResult(() => sendInterviewChatMessageCommand(...args), "sendInterviewChatMessage");
}
