import { invitationLogoUrl } from "@/lib/invitation-email";
import { formatDateTime, resolveTimeZone } from "@/lib/time-format";
import { applicationAvailability } from "@/lib/club-settings";
import { emailButton, emailFallback, emailNotice, emailParagraph, emailSiteOrigin, emailTextFooter, escapeEmailHtml, transactionalEmailHtml } from "@/lib/transactional-email";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Your application to X is on OutClass" (actions/applicant-import.ts, sent only when a leader presses
 * Send). The link names the import, and opening it grants nothing: the page shows it only to a
 * signed-in account whose school email is the one the application was submitted with.
 */
export function applicationClaimEmail(input: { importId: string; organizationName: string; organizationLogoUrl?: string | null; siteUrl: string;
  applicationOpen: boolean; applicationDeadline: Date | null; timeZone?: string | null }, now = new Date()) {
  if (!UUID.test(input.importId)) throw new Error("Invalid application link.");
  const origin = emailSiteOrigin(input.siteUrl);
  const href = new URL(`/claim/${input.importId}`, origin).href;
  const name = input.organizationName.replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 200);
  const intro = `${name} has moved your application onto OutClass. Your answers are there for you to check.`;
  const heading = `Your application to ${name} is ready to review`;
  const how = "Sign in with this school email, review your answers, change anything you like, and submit. Your application reaches the club once you submit it.";
  // The club's own deadline applies to imported applications too, in the student's saved zone or, before they
  // have an account, the zone the club set the deadline in.
  const open = applicationAvailability(input, now);
  const when = !open ? { label: "Applications are closed right now", text: `You can check your answers, but you can’t submit until ${name} reopens applications.` }
    : input.applicationDeadline ? { label: "Submit by", text: `${formatDateTime(input.applicationDeadline, resolveTimeZone(input.timeZone), { day: "long", zone: "short" })}. After that you can’t submit.` } : null;
  const logo = invitationLogoUrl(input.organizationLogoUrl, origin);
  const logoHtml = logo ? `<img src="${escapeEmailHtml(logo)}" alt="" width="48" height="48" style="display:block;width:48px;height:48px;object-fit:contain;background-color:#ffffff;border:1px solid #e8e2d6;border-radius:10px;margin-bottom:18px">` : "";
  const footer = "You’re receiving this because you applied to this club using this email. If that wasn’t you, you can ignore this email.";
  return {
    subject: `Your application to ${name} is on OutClass`,
    text: `${intro}\n\n${how}\n\n${when ? `${when.label}: ${when.text}\n\n` : ""}Review your application: ${href}\n\n${footer}\n\n${emailTextFooter(origin)}`,
    html: transactionalEmailHtml({
      title: heading, headingHtml: logoHtml + escapeEmailHtml(heading), variant: "invitation",
      preview: `Check and submit your application to ${name}.`, siteUrl: origin,
      body: emailParagraph(intro) + emailParagraph(how) + (when ? emailNotice(when.label, when.text) : "") + emailButton("Review your application", href) + emailFallback(href),
      footer,
    }),
  };
}
