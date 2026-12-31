import type { NextRequest } from "next/server";
import { getInterviewChat, sendInterviewChatMessage } from "@/actions/interview-chat";
import { sameOriginRequest } from "@/lib/request-origin";
import { RATE_LIMITS, limitRequest } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// A route rather than direct Server Action calls: Next runs a page's actions one at a time, so a chat
// message would wait behind the room poll and note autosaves. Both handlers return the same ActionResult,
// and each action authenticates and checks current panel access itself.
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const MAX_BODY = 8_000;
function failure(error: unknown) {
  const signedOut = typeof (error as { digest?: unknown })?.digest === "string" && (error as { digest: string }).digest.startsWith("NEXT_REDIRECT");
  if (!signedOut) console.warn(JSON.stringify({ event: "interview_chat.request_failed", name: error instanceof Error ? error.name : "unknown" }));
  return Response.json({ error: signedOut ? "Sign-in required." : "Chat is unavailable. Try again." }, { status: signedOut ? 401 : 503, headers });
}
export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  try { return Response.json(await getInterviewChat({ clubId: query.get("clubId") || "", applicationId: query.get("applicationId") || "", roundId: query.get("roundId") || "" }), { headers }); }
  catch (error) { return failure(error); }
}
export async function POST(request: NextRequest) {
  if (!sameOriginRequest(request)) return Response.json({ error: "Request not allowed." }, { status: 403, headers });
  const limited = limitRequest(request, RATE_LIMITS.interviewChat);
  if (limited) return limited;
  let input;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) return Response.json({ error: "Message is too long." }, { status: 413, headers });
    input = JSON.parse(raw);
  } catch { return Response.json({ error: "Invalid request." }, { status: 400, headers }); }
  try { return Response.json(await sendInterviewChatMessage(input), { headers }); }
  catch (error) { return failure(error); }
}
