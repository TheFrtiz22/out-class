"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { sendInterviewChatMessage } from "@/lib/workspace-api";
import { CHAT_MESSAGE_MAX, type InterviewChatMessage, type InterviewChatView } from "@/lib/interview-chat";
import type { InterviewScope } from "@/lib/interview-access";
import { isAccessRevoked } from "@/lib/action-result";
import { userMessage } from "@/lib/user-message";
import { composerEnter } from "@/lib/composer-enter";
import { MessageSquare, Send, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type Outgoing = { id: string; body: string; failed: string | null; sent?: boolean };

/** The room's temporary interviewer-only chat. Messages arrive through useInterviewChat and live only in
 * memory here; the server deletes them when the room empties or the panel finishes. The closed button shows a
 * count and never message text, because the applicant may be able to see this screen. */
export function InterviewRoomChat({ scope, chat, beginRead, onChat, onAccessRevoked }: { scope: InterviewScope; chat: InterviewChatView | null | undefined; beginRead: () => number; onChat: (sequence: number, chat: InterviewChatView) => void; onAccessRevoked?: () => void }) {
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const last = chat || null;
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true), trigger = useRef<HTMLButtonElement>(null), field = useRef<HTMLTextAreaElement>(null), log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const messages = last?.messages || [], closed = last?.open === false;
  useEffect(() => { if (open && last) setSeen(new Set(last.messages.map(m => m.id))); }, [open, last]);
  // A sent message stays in place until a read shows it, so it never blinks out between the two.
  useEffect(() => { const ids = new Set(last?.messages.map(m => m.id)); setOutgoing(list => list.some(o => ids.has(o.id)) ? list.filter(o => !ids.has(o.id)) : list); }, [last]);
  useEffect(() => { if (closed) { setOutgoing([]); setText(""); } }, [closed]);
  useEffect(() => { if (open) { pinned.current = true; field.current?.focus({ preventScroll: true }); } }, [open]);
  const unsent = outgoing.filter(o => !messages.some(m => m.id === o.id));
  const shown = messages.length + unsent.length;
  useLayoutEffect(() => { if (open && pinned.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [open, shown, last]);
  // Support sessions get no chat at all.
  if (chat === null) return null;
  const unread = open ? 0 : messages.filter(m => !m.mine && !seen.has(m.id)).length;
  async function deliver(message: { id: string; body: string }) {
    setOutgoing(list => [...list.filter(o => o.id !== message.id), { ...message, failed: null }]);
    pinned.current = true;
    try {
      // The answer is the chat as of this message.
      const sequence = beginRead();
      onChat(sequence, await sendInterviewChatMessage({ ...scope, ...message }));
      if (mounted.current) setOutgoing(list => list.map(o => o.id === message.id ? { ...o, sent: true } : o));
    } catch (error) {
      if (!mounted.current) return;
      if (isAccessRevoked(error) && onAccessRevoked) { onAccessRevoked(); return; }
      setOutgoing(list => list.map(o => o.id === message.id ? { ...o, failed: userMessage(error, "Not sent.") } : o));
    }
  }
  function send() {
    const body = text.trim();
    if (!body || closed) return;
    setText("");
    void deliver({ id: crypto.randomUUID(), body });
    field.current?.focus({ preventScroll: true });
  }
  function close() { setOpen(false); trigger.current?.focus({ preventScroll: true }); }
  const row = (m: InterviewChatMessage, previous?: InterviewChatMessage) => <li key={m.id} data-mine={m.mine}>
    {!m.mine && <span className={previous?.name !== m.name ? "oc-room-chat-author" : "sr-only"}>{m.name}</span>}
    <p>{m.mine && <span className="sr-only">You: </span>}{m.body}</p>
  </li>;
  return <>
    <Button ref={trigger} type="button" variant="outline" className="oc-room-chat-trigger" aria-expanded={open} aria-controls="interview-room-chat" aria-label={unread ? `Interviewer chat, ${unread} unread` : "Interviewer chat"} onClick={() => open ? close() : setOpen(true)}><MessageSquare aria-hidden="true" />Chat{unread > 0 && <span className="oc-room-chat-count" aria-hidden="true">{unread > 9 ? "9+" : unread}</span>}</Button>
    <span className="sr-only" role="status">{unread > 0 ? `${unread} unread interviewer ${unread === 1 ? "message" : "messages"}` : ""}</span>
    {open && <section id="interview-room-chat" className="oc-room-chat" aria-label="Interviewer chat">
      <div className="oc-room-chat-head"><div><h2>Interviewer chat</h2><p>Hidden from the applicant. Clears when the room closes.</p></div><Button type="button" variant="ghost" size="icon-sm" aria-label="Close chat" onClick={close}><X aria-hidden="true" /></Button></div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- A scrollable log must be reachable by keyboard. */}
      <div ref={log} className="oc-room-chat-log" role="log" aria-label="Messages" tabIndex={0} onScroll={e => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {closed ? <p className="oc-room-chat-empty">Everyone has submitted, so this chat was cleared.</p> : !shown ? <p className="oc-room-chat-empty">No messages yet.</p> : <ul>
          {messages.map((m, i) => row(m, messages[i - 1]))}
          {unsent.map(o => <li key={o.id} data-mine="true" data-pending={!o.failed && !o.sent}><p><span className="sr-only">You: </span>{o.body}</p>{o.failed && <span role="alert" className="oc-room-chat-failed">{o.failed} <Button type="button" variant="link" size="sm" onClick={() => void deliver({ id: o.id, body: o.body })}>Retry</Button></span>}</li>)}
        </ul>}
      </div>
      {!closed && <div className="oc-room-chat-compose">
        <Textarea ref={field} rows={1} maxLength={CHAT_MESSAGE_MAX} aria-label="Message interviewers" placeholder="Message interviewers" value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); close(); return; } composerEnter(e, send); }} />
        <Button type="button" size="icon" aria-label="Send message" disabled={!text.trim()} onClick={send}><Send aria-hidden="true" /></Button>
      </div>}
    </section>}
  </>;
}
