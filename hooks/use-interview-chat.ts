"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getInterviewChat } from "@/lib/workspace-api";
import { CHAT_FALLBACK_POLL_MS, type InterviewChatView } from "@/lib/interview-chat";
import { joinInterviewChat } from "@/lib/interview-chat-client";
import type { InterviewScope } from "@/lib/interview-access";
import { isAccessRevoked } from "@/lib/action-result";

const REJOIN_MS = 10_000, SLOW_READ_MS = 700, MAX_BACKOFF_MS = 10_000;

/** Keeps the room's chat within about a second of the server:
 * - a live signal triggers an immediate read;
 * - while live signals are not connected and someone else is in the room, a visible tab reads continuously;
 * - the ordinary room poll also carries the chat, so a missed signal is caught there.
 * `begin` numbers every read when it starts; an answer is shown only if no later-started one already was. */
export function useInterviewChat(scope: InterviewScope, accompanied: boolean, onAccessRevoked: () => void) {
  const [chat, setChat] = useState<InterviewChatView | null | undefined>(undefined);
  const [live, setLive] = useState(false);
  const started = useRef(0), applied = useRef(0), mounted = useRef(true), revoked = useRef(onAccessRevoked);
  revoked.current = onAccessRevoked;
  const { clubId, applicationId, roundId } = scope;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const begin = useCallback(() => ++started.current, []);
  const apply = useCallback((sequence: number, next: InterviewChatView | null | undefined) => {
    if (!mounted.current || next === undefined || sequence < applied.current) return;
    applied.current = sequence; setChat(next);
  }, []);
  const flight = useRef<{ done: Promise<void>; at: number } | null>(null), again = useRef(false), failures = useRef(0);
  const read = useCallback((): Promise<void> => {
    // One read at a time; a signal during a read asks for one more, so the newest message is never missed.
    // A signal does not wait behind a read that is already slow: `begin` keeps the answers in order.
    if (flight.current && Date.now() - flight.current.at < SLOW_READ_MS) { again.current = true; return flight.current.done; }
    const run = (async () => {
      do {
        again.current = false;
        const sequence = begin();
        try { apply(sequence, await getInterviewChat({ clubId, applicationId, roundId })); failures.current = 0; }
        catch (error) { if (mounted.current && isAccessRevoked(error)) { revoked.current(); return; } failures.current++; /* The room poll retries and reports connection trouble. */ }
      } while (again.current && mounted.current);
    })();
    const mine = flight.current = { done: run, at: Date.now() };
    return run.finally(() => { if (flight.current === mine) flight.current = null; });
  }, [clubId, applicationId, roundId, begin, apply]);
  const channel = chat?.channel, open = chat?.open !== false;
  useEffect(() => {
    if (!channel || !open) return;
    let stopped = false, connection: ReturnType<typeof joinInterviewChat> | null = null, retry: ReturnType<typeof setTimeout> | undefined;
    const join = () => {
      const current = connection = joinInterviewChat(channel, {
        signal: () => { if (connection === current) void read(); },
        // Signals sent while disconnected are not replayed, so each join reads once.
        ready: () => { if (connection === current) { setLive(true); void read(); } },
        failed: () => { if (stopped || connection !== current) return; setLive(false); current.close(); connection = null; retry = setTimeout(join, REJOIN_MS); },
      });
    };
    join();
    return () => { stopped = true; clearTimeout(retry); connection?.close(); connection = null; setLive(false); };
  }, [channel, open, read]);
  const fallback = !!channel && open && !live && accompanied;
  useEffect(() => {
    if (!fallback) return;
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const next = () => { timer = setTimeout(async () => { if (document.visibilityState === "visible") await read(); if (!stopped) next(); }, Math.min(CHAT_FALLBACK_POLL_MS * 2 ** failures.current, MAX_BACKOFF_MS)); };
    next();
    return () => { stopped = true; clearTimeout(timer); };
  }, [fallback, read]);
  return { chat, begin, apply };
}
