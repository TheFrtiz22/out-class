import { emailButton, emailFallback, emailParagraph, emailSiteOrigin, emailTextFooter, transactionalEmailHtml } from '@/lib/transactional-email';

export function studentClaimEmail(input: { name: string; tokenHash: string; siteUrl: string }) {
  const origin = emailSiteOrigin(input.siteUrl);
  if (!/^[A-Za-z0-9_-]{16,512}$/.test(input.tokenHash)) throw new Error('Invalid student invitation token.');
  const link = new URL('/auth/student-claim', origin);
  link.hash = new URLSearchParams({ token_hash: input.tokenHash }).toString();
  const name = input.name.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, 100);
  const explanation = 'Choose a password to start using it. This link works once.';
  const expiry = 'If the link has expired, ask the administrator who invited you for a new one.';
  return {
    subject: 'Claim your OutClass student account',
    text: `Hello ${name},\n\nYour OutClass account is ready. ${explanation}\n${link}\n\n${expiry}\n\nIf you weren’t expecting this invitation, ignore this email or contact the administrator who invited you.\n\n${emailTextFooter(origin)}`,
    html: transactionalEmailHtml({ title: 'Your OutClass account is ready', variant: 'welcome', preview: 'Choose a password to start using it.', siteUrl: origin,
      body: emailParagraph(`Hello ${name},`) + emailParagraph(explanation) + emailButton('Claim your account', link.href) + emailParagraph(expiry, true) + emailFallback(link.href),
      footer: 'If you weren’t expecting this invitation, ignore this email or contact the administrator who invited you.',
    }),
  };
}
