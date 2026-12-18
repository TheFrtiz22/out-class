import { emailButton, emailCode, emailFallback, emailNotice, emailParagraph, emailTextFooter, transactionalEmailHtml } from '@/lib/transactional-email';

export const authEmailSubjects = {
  confirmation: 'Welcome to OutClass. Your code is {{ .Token }}',
  'magic-link': '{{ .Token }} is your OutClass sign-in code',
  recovery: 'Reset your OutClass password',
  'password-changed': 'Your OutClass password was changed',
  invite: "You're invited to join OutClass",
  'email-change': 'Confirm your new email for OutClass',
  reauthentication: '{{ .Token }} is your OutClass verification code',
};

/** Versioned Go-template variables preserve the existing Auth flows. No provider mutations. */
export function authEmailTemplates(siteUrl: string) {
  const expiration = 'Expires in one hour. Use it once, and never share it.';
  const reset = '{{ .RedirectTo }}#token_hash={{ .TokenHash }}';
  const confirmation = '{{ .ConfirmationURL }}';
  const compose = (title: string, category: string, preview: string, body: string, footer: string, variant: 'code' | 'welcome' | 'security' = 'security') => transactionalEmailHtml({ title, category, preview, body, footer, variant, siteUrl });
  const templates = {
    'magic-link': {
      html: compose('Your sign-in code', 'Sign in', 'Your one-time code for OutClass. Expires in one hour.', emailParagraph('Enter this code in OutClass to sign in. No password needed.') + emailCode('{{ .Token }}') + emailParagraph(expiration, true), 'Didn’t request this code? You can safely ignore this email.', 'code'),
      text: `Your OutClass sign-in code\n\nEnter this code in OutClass: {{ .Token }}\n\n${expiration}\n\nDidn’t request this code? Ignore this email.`,
    },
    confirmation: {
      html: compose('Welcome to OutClass', 'Welcome', 'Verify your university email and start exploring OutClass.', emailParagraph('Enter this code to verify your university email. Then build your profile once and use it to apply to clubs across Grounds.') + emailCode('{{ .Token }}') + emailParagraph(expiration, true), 'Didn’t create an OutClass account? You can safely ignore this email.', 'welcome'),
      text: `Welcome to OutClass.\n\nVerify your university email with this code: {{ .Token }}\n\n${expiration}\n\nDidn’t create an account? Ignore this email.`,
    },
    recovery: {
      html: compose('Let’s reset your password', 'Password reset', 'Choose a new password for your OutClass account.', emailParagraph('We received a request to reset the password for {{ .Email }}. Use the button below to choose a new one.') + emailButton('Reset password', reset) + emailParagraph('This link works once and expires in one hour.', true) + emailFallback(reset), 'Didn’t request a reset? Ignore this email. Your password will stay the same.'),
      text: `Reset your OutClass password\n\nChoose a new password: ${reset}\n\nThis single-use link expires in one hour. If it has expired, request a new reset email.\n\nDidn’t request a reset? Ignore this email. Your password will stay the same.`,
    },
    'password-changed': {
      html: compose('Password updated', 'Account security', 'The password for your OutClass account was changed.', emailParagraph('The password for {{ .Email }} was just changed. If you made this change, there’s nothing else to do.') + emailParagraph('Wasn’t you? Reset your password right away. If you need help, contact your university administrator.') + emailButton('Review account security', siteUrl + '/login'), 'This is an account security notice from OutClass.'),
      text: `Your OutClass password was changed.\n\nIf you made this change, no further action is needed.\n\nWasn’t you? Request a password reset immediately at ${siteUrl}/login. If you need help, contact your university administrator.`,
    },
    invite: {
      html: compose('You’re invited', 'Invitation', 'You’ve been invited to create an OutClass account.', emailParagraph('You’ve been invited to join OutClass, where UVA clubs run recruitment in one place. Accept your invitation to set up your account.') + emailButton('Accept invitation', confirmation) + emailFallback(confirmation), 'Not expecting this? Ignore this email or contact the administrator who invited you.', 'welcome'),
      text: `You’ve been invited to OutClass.\n\nAccept your invitation: ${confirmation}\n\nNot expecting this? Ignore this email or contact the administrator who invited you.`,
    },
    'email-change': {
      html: compose('Confirm your new email address', 'Email address', 'Confirm the new email address for your OutClass account.', emailParagraph('You asked to change the email address on your OutClass account. Your current address stays active until you confirm.') + emailNotice('New email address', '{{ .NewEmail }}') + emailButton('Confirm email address', confirmation) + emailFallback(confirmation), 'Didn’t request this change? Don’t confirm it. Sign in and review your account security.'),
      text: `Confirm your new OutClass email address: {{ .NewEmail }}\n\n${confirmation}\n\nDidn’t request this change? Don’t confirm it. Review your account security.`,
    },
    reauthentication: {
      html: compose('Confirm it’s you', 'Verify identity', 'Verify your identity to continue in OutClass.', emailParagraph('You’re about to make a sensitive change. Enter this code in OutClass to continue.') + emailCode('{{ .Token }}') + emailParagraph('Use it once, and never share it. If it has expired, request a new code.', true), 'Didn’t request this code? Ignore this email and review your account security.', 'code'),
      text: `Verify your identity in OutClass: {{ .Token }}\n\nUse it once, and never share it. If it has expired, request a new code.\n\nDidn’t request this code? Ignore this email and review your account security.`,
    },
  };
  const footer = emailTextFooter(siteUrl);
  for (const template of Object.values(templates)) template.text += `\n\n${footer}`;
  return templates;
}
