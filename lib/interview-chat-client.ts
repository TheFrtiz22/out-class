import type { InterviewScope } from "@/lib/interview-access";
import type { InterviewChatView } from "@/lib/interview-chat";
import type { ActionResult } from "@/lib/action-result";
import type { RealtimeConnection, RealtimeHandlers } from "@/lib/communications-live";

const READ_DEADLINE_MS = 4_000, SEND_DEADLINE_MS = 15_000;
async function request(input: string, deadline: number, init?: RequestInit) {
  const response = await fetch(input, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(deadline), ...init });
  if (!response.ok) throw new Error("Interview chat request failed.");
  return response.json();
}
export function fetchInterviewChat({ clubId, applicationId, roundId }: InterviewScope): Promise<ActionResult<InterviewChatView | null>> {
  return request(`/api/interview-chat?${new URLSearchParams({ clubId, applicationId, roundId })}`, READ_DEADLINE_MS);
}
export function postInterviewChatMessage(input: InterviewScope & { id: string; body: string }): Promise<ActionResult<InterviewChatView>> {
  return request("/api/interview-chat", SEND_DEADLINE_MS, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
}

/** Joins the viewer's own private signal topic for one room (see the interview_room_chat migration).
 * Signals carry no text; Realtime admits only the user whose auth id is in the topic. */
export function joinInterviewChat(topic: string, { signal, ready, failed }: RealtimeHandlers): RealtimeConnection {
  let closed = false, remove: (() => void) | undefined;
  void import("@/utils/supabase/client").then(async ({ createClient }) => {
    if (closed) return;
    const supabase = createClient();
    // The access token must be on the socket before joining a private topic.
    await supabase.realtime.setAuth();
    if (closed) return;
    const channel = supabase.channel(topic, { config: { private: true } });
    remove = () => { void supabase.removeChannel(channel); };
    channel.on("broadcast", { event: "chat" }, () => { if (!closed) signal(); });
    channel.subscribe(status => {
      if (closed) return;
      if (status === "SUBSCRIBED") ready();
      else failed();
    });
  }).catch(() => { if (!closed) failed(); });
  return { close() { closed = true; remove?.(); } };
}
