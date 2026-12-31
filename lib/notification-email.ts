import { z } from "zod";
import { emailButton, emailParagraph, emailSiteOrigin, emailTextFooter, emailUpdateList, transactionalEmailHtml } from "@/lib/transactional-email";
import { listUnsubscribeHeaders } from "@/lib/email-unsubscribe";

export const notificationEmailPayload = z.object({
  from: z.string().email(), to: z.string().email(), subject: z.string().min(1).max(200),
  panelSchedules:z.array(z.object({notificationId:z.string().uuid(),signature:z.string().regex(/^[a-f0-9]{64}$/)})).optional(),
  text: z.string(), html: z.string(), categories: z.array(z.string()).min(1), digest: z.boolean(),
  // Optional email only (digests, announcements): RFC 2369/8058 unsubscribe headers sent to Resend as-is.
  headers: z.object({ "List-Unsubscribe": z.string().min(1).max(2000), "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click").optional() }).strict().optional(),
});
export type NotificationEmailPayload = z.infer<typeof notificationEmailPayload>;
export function communicationEmailConfig() {
  if (process.env.COMMUNICATIONS_EMAIL_ENABLED !== "true") return null;
  const parsed = z.object({ key: z.string().min(1), from: z.string().email(), siteUrl: z.string().url() }).safeParse({ key: process.env.RESEND_API_KEY, from: process.env.RESEND_FROM_EMAIL, siteUrl: process.env.OUTCLASS_SITE_URL });
  if (!parsed.success) throw new Error("Communication email delivery is not configured.");
  return { ...parsed.data, siteUrl: emailSiteOrigin(parsed.data.siteUrl) };
}
/** Subjects carry no em or en dashes (club names included): plain hyphens read the same everywhere. */
const plainSubject = (value: string) => value.replace(/\s*[\u2014\u2013]\s*/g, " - ");
/** Digests and announcements are optional email and carry List-Unsubscribe; everything else is transactional. */
function unsubscribeHeaders(input: { siteUrl: string; userId?: string; digest: boolean }, announcement: boolean) {
  if (!input.userId || !(input.digest || announcement)) return {};
  return { headers: listUnsubscribeHeaders(input.siteUrl, input.userId, input.digest ? "digest" : "announcements") };
}
export function buildNotificationEmail(input: { from: string; to: string; siteUrl: string; digest: boolean; userId?: string; items: { type: string; title: string; club: { name: string } | null; href?: string; panelSchedule?: {notificationId:string;href:string;details:string[];signature:string} }[] }): NotificationEmailPayload {
  const decisionHref = (path: string | undefined) => new URL(z.string().regex(/^\/applications\/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\/decision(?:\?letterId=[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/i).parse(path), emailSiteOrigin(input.siteUrl)).href;
  const decision = !input.digest && input.items.length === 1 && input.items[0].type === "DECISION" ? input.items[0] : null;
  if (decision) {
    // Only server-generated canonical letter paths can become email destinations.
    const href = decisionHref(decision.href);
    const subject = plainSubject(`Your decision from ${(decision.club?.name || "your club").slice(0,150)} is available`);
    return {from:input.from,to:input.to,subject,digest:false,categories:["DECISION"],
      text:`${subject}.\n\nSign in to review your decision.\n\nView Decision: ${href}\n\n${emailTextFooter(input.siteUrl)}`,
      html:transactionalEmailHtml({title:"Your decision is available",preview:subject,siteUrl:input.siteUrl,context:decision.club?.name,body:emailParagraph("Sign in to OutClass to read it and see any next steps.")+emailButton("View Decision",href),footer:"For your privacy, the decision itself is never included in email."})};
  }
  // Private message bodies, interview details and application decisions stay in-app.
  const itemTitle = (item: typeof input.items[number]) => item.type === "DECISION" ? "Your decision is available" : item.type === "MESSAGE" ? "New private message" : item.title;
  const updates = () => emailUpdateList(input.items.map(item => ({
    label: item.club?.name || "OutClass", title: itemTitle(item), details: item.panelSchedule?.details,
    link: item.type === "DECISION" ? { label: "View Decision", href: decisionHref(item.href) } : item.panelSchedule ? { label: "View my interview schedule", href: panelHref(item.panelSchedule.href) } : undefined,
  })));
  const panelHref = (value: string) => new URL(z.string().regex(/^\/settings\/interviews\?clubId=[\da-f-]{36}&roundId=[\da-f-]{36}$/i).parse(value), emailSiteOrigin(input.siteUrl)).href;
  const inbox = new URL("/inbox", emailSiteOrigin(input.siteUrl)).href;
  // Inbox lists show this after the subject, so it names the updates instead of repeating a slogan.
  const preview = itemTitle(input.items[0]) + (input.items.length > 1 ? `, and ${input.items.length - 1} more` : "");
  const panels=input.items.flatMap(item=>item.panelSchedule?[item.panelSchedule]:[])
  if(panels.length){
    const solo=!input.digest&&input.items.length===1
    const subject=input.digest?"Your daily OutClass updates":"Your interview panel schedule changed"
    const text=input.items.map(item=>item.panelSchedule?`${item.club?.name??"OutClass"}: ${item.title}\n${item.panelSchedule.details.join("\n")}\nView my interview schedule: ${panelHref(item.panelSchedule.href)}`:item.type==="DECISION"?`Your decision from ${item.club?.name??"your club"} is available.\nView Decision: ${decisionHref(item.href)}`:`${item.club?.name??"OutClass"}: ${item.type==="MESSAGE"?"New private message":item.title}`).join("\n\n")
    return{from:input.from,to:input.to,subject,digest:input.digest,categories:[...new Set(input.items.map(item=>item.type))],...unsubscribeHeaders(input,false),panelSchedules:panels.map(p=>({notificationId:p.notificationId,signature:p.signature})),text:`${subject}\n\n${text}\n\n${emailTextFooter(input.siteUrl)}`,html:transactionalEmailHtml({title:subject,preview,siteUrl:input.siteUrl,context:solo?input.items[0].club?.name||"OutClass":undefined,body:solo?emailParagraph(panels[0].details.join("\n"))+emailButton("View my interview schedule",panelHref(panels[0].href)):updates()+emailButton("Open your inbox",inbox),footer:"Only published interview panels appear here. This is an automated OutClass notification."})}
  }
  const announcement = !input.digest && input.items.length === 1 && input.items[0].type === "ANNOUNCEMENT";
  const subject = plainSubject(input.digest ? "Your daily OutClass updates" : announcement ? `New announcement from ${input.items[0].club?.name || "OutClass"}` : "You have an OutClass update");
  const single = !input.digest && input.items.length === 1 ? input.items[0] : null;
  const summary = input.items.map(item => item.type === "DECISION" ? `Your decision from ${item.club?.name || "your club"} is available.\nView Decision: ${decisionHref(item.href)}` : `${item.club?.name || "OutClass"}: ${item.type === "MESSAGE" ? "New private message" : item.title}`).join("\n");
  return { from: input.from, to: input.to, subject, digest: input.digest, categories: [...new Set(input.items.map(item => item.type))], ...unsubscribeHeaders(input, announcement),
    text: `${subject}\n\n${summary}\n\nRead your updates: ${inbox}\n${emailTextFooter(input.siteUrl)}`,
    html: transactionalEmailHtml({ title: single ? itemTitle(single) : subject, context: single ? single.club?.name || "OutClass" : undefined, preview, siteUrl: input.siteUrl,
      body: (single ? emailParagraph(single.type === "MESSAGE" ? "Open your inbox to read it." : announcement ? "Read the full announcement in your inbox." : "See the details in your inbox.") : updates()) + emailButton("Open your inbox", inbox),
      footer: "This is an automated OutClass notification. Choose which emails you get in Email preferences below." }),
  };
}
export class NotificationDeliveryError extends Error {
  /** `notAccepted`: the provider refused the request before accepting it (a sending quota), so the
   * attempt sent nothing and must not use up the delivery's retry budget or 24-hour window. */
  constructor(public code: string, public retryable: boolean, public retryAfterMs = 0, public notAccepted = false) { super(code); }
}
/** Milliseconds until the next midnight UTC, when Resend's daily quota resets, plus a minute of slack. */
export function untilDailyQuotaReset(now = Date.now()) {
  const next = new Date(now); next.setUTCHours(24, 1, 0, 0);
  return next.getTime() - now;
}
export async function sendNotificationEmail(payload: NotificationEmailPayload, deliveryId: string, key: string) {
  const { categories: _categories, digest: _digest, panelSchedules:_panelSchedules, ...message } = notificationEmailPayload.parse(payload);
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `outclass-notification/${deliveryId}` }, body: JSON.stringify(message), signal: AbortSignal.timeout(10000) });
  } catch { throw new NotificationDeliveryError("PROVIDER_UNAVAILABLE", true); }
  if (!response.ok) {
    // A daily or monthly sending quota (Resend's 429 daily_quota_exceeded / monthly_quota_exceeded) is a
    // definite refusal: wait for the reset instead of spending retries that cannot succeed.
    if (response.status === 429) {
      const name = await Promise.resolve().then(() => response.json()).then((body: { name?: unknown } | null) => body?.name, () => undefined);
      if (name === "daily_quota_exceeded" || name === "monthly_quota_exceeded") throw new NotificationDeliveryError(name === "daily_quota_exceeded" ? "RESEND_DAILY_QUOTA" : "RESEND_MONTHLY_QUOTA", true, untilDailyQuotaReset(), true);
    }
    const retry = [408, 409, 425, 429].includes(response.status) || response.status >= 500;
    const delay = Number(response.headers.get("retry-after"));
    throw new NotificationDeliveryError(`RESEND_${response.status}`, retry, Number.isFinite(delay) ? Math.max(0, Math.min(delay * 1000, 3600000)) : 0);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data.id !== "string") throw new NotificationDeliveryError("PROVIDER_RECEIPT_UNAVAILABLE", true);
  return { id: data.id };
}
