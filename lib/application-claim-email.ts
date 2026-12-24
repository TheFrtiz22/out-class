import { invitationLogoUrl } from "@/lib/invitation-email";
import { emailButton, emailFallback, emailParagraph, emailSiteOrigin, emailTextFooter, escapeEmailHtml, transactionalEmailHtml } from "@/lib/transactional-email";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Your application to X is on OutClass" (actions/applicant-import.ts, sent only when a leader presses
 * Send). The link names the import, and opening it grants nothing: the page shows it only to a
 * signed-in account whose school email is the one the application was submitted with.
 */
export function applicationClaimEmail(input: { importId: string; organizationName: string; organizationLogoUrl?: string | null; siteUrl: string }) {
  if (!UUID.test(input.importId)) throw new Error("Invalid application link.");
  const origin = emailSiteOrigin(input.siteUrl);
  const href = new URL(`/claim/${input.importId}`, origin).href;
  const name = input.organizationName.replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 200);
  const intro = `${name} has moved your application onto OutClass. Your answers are there for you to check.`;
  const how = "Sign in with this school email, review your answers, change anything you like, and submit. Your application reaches the club once you submit it.";
  const logo = invitationLogoUrl(input.organizationLogoUrl, origin);
  const logoHtml = logo ? `<img src="${escapeEmailHtml(logo)}" alt="" width="48" height="48" style="display:block;width:48px;height:48px;object-fit:contain;background-color:#ffffff;border:1px solid #c7ced5;margin-bottom:16px">` : "";
  const footer = "You’re receiving this because you applied to this club using this email. If that wasn’t you, you can ignore this email.";
  return {
    subject: `Your application to ${name} is on OutClass`,
    text: `${intro}\n\n${how}\n\nReview your application: ${href}\n\n${footer}${emailTextFooter(origin)}`,
    html: transactionalEmailHtml({
      title: name, headingHtml: logoHtml + escapeEmailHtml(name), category: "Your application", variant: "invitation",
      preview: `Check and submit your application to ${name}.`, siteUrl: origin,
      body: emailParagraph(intro) + emailParagraph(how) + emailButton("Review your application", href) + emailFallback(href),
      footer,
    }),
  };
}
