import { z } from "zod";

export const CHAT_MESSAGE_MAX = 1000;
/** Newest messages kept per room; older ones are deleted as new ones arrive. */
export const CHAT_ROOM_LIMIT = 200;
export const CHAT_BURST = { messages: 10, windowMs: 10_000 };
/** On an explicit leave, someone seen this recently still counts as in the room.
 * Browsers slow a background tab's polling to about once a minute. */
export const CHAT_LEAVE_GRACE_MS = 2 * 60_000;
/** Nobody seen for this long (closed tabs, lost connections): the room is over. */
export const CHAT_IDLE_MS = 10 * 60_000;

/** While live signals are unavailable, a visible tab re-reads the chat this long after each answer. */
export const CHAT_FALLBACK_POLL_MS = 600;
export const interviewChatTopic = (userId: string, sessionId: string) => `interview-chat:${userId}:${sessionId}`;

export const chatBodySchema = z.string().trim().min(1).max(CHAT_MESSAGE_MAX);

export type InterviewChatMessage = { id: string; name: string; mine: boolean; body: string };
/** `open` is false once the whole panel has submitted; the messages are deleted by then. */
export type InterviewChatView = { open: boolean; messages: InterviewChatMessage[]; /** The viewer's own private signal topic; absent in Demo. */ channel?: string };
