import nodemailer from 'nodemailer';
import { z } from 'zod';
import { invitationEmail } from '@/lib/invitation-email';
import { applicationClaimEmail } from '@/lib/application-claim-email';
import { studentClaimEmail } from '@/lib/student-claim-email';
import { twoStepNoticeEmail } from '@/lib/two-step-email';
import { accountDeletionEmail } from '@/lib/account-deletion-email';

/** Resend's SMTP 250 response carries its dashboard ID; Message-ID is a separate header. */
function providerReceipt(info: { messageId: string; response?: string }, host: string) {
  const providerId = host.toLowerCase() === 'smtp.resend.com'
    ? info.response?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0]
    : undefined;
  return { messageId: providerId || info.messageId };
}

/** Use the same SMTP provider/account as Supabase Auth; credentials stay server-side. */
export function invitationEmailConfig() {
  const config = z.object({ host: z.string().min(1), port: z.coerce.number().int().min(1).max(65535), user: z.string().min(1), password: z.string().min(1), from: z.string().email(), siteUrl: z.string().url() }).safeParse({
    host: process.env.SMTP_HOST, port: process.env.SMTP_PORT || '587', user: process.env.SMTP_USER, password: process.env.SMTP_PASSWORD, from: process.env.SMTP_FROM_EMAIL, siteUrl: process.env.OUTCLASS_SITE_URL,
  });
  if (!config.success) throw new Error('Invitation email is unavailable right now. Try again later.');
  invitationEmail({ organizationName: 'OutClass', owner: false, siteUrl: config.data.siteUrl });
  return config.data;
}

export async function sendInvitationEmail(input: { recipient: string; organizationName: string; organizationLogoUrl?: string | null; owner: boolean; deliveryId: string; legacyInvitationId?: string }) {
  const config = invitationEmailConfig();
  const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port !== 465, auth: { user: config.user, pass: config.password }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, disableFileAccess: true, disableUrlAccess: true });
  try {
    const message = invitationEmail({ ...input, siteUrl: config.siteUrl });
    const info = await transport.sendMail({ from: { name: 'OutClass', address: config.from }, to: { address: z.string().email().parse(input.recipient), name: '' }, ...message, messageId: `<${input.deliveryId}@${new URL(config.siteUrl).hostname}>` });
    if (!info.accepted?.length) throw Object.assign(new Error('SMTP rejected the recipient.'), { responseCode: 550 });
    return providerReceipt(info, config.host);
  } finally { transport.close(); }
}

/** Auth's invite token is delivered only to its intended email; never returned to Admin UI. */
export async function sendStudentClaimEmail(input: { recipient: string; name: string; tokenHash: string; deliveryId: string; siteUrl: string }) {
  const config = invitationEmailConfig();
  const message = studentClaimEmail(input);
  const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port !== 465, auth: { user: config.user, pass: config.password }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, disableFileAccess: true, disableUrlAccess: true });
  try {
    const info = await transport.sendMail({ from: { name: 'OutClass', address: config.from }, to: z.string().email().parse(input.recipient), ...message, messageId: `<${input.deliveryId}@${new URL(config.siteUrl).hostname}>` });
    if (!info.accepted?.length) throw Error('The invitation email was not accepted. The account exists; resend from Users.');
    return providerReceipt(info, config.host);
  } finally { transport.close(); }
}

/** Account-security notice on the same SMTP account as invitations and Supabase Auth. */
export async function sendTwoStepNoticeEmail(input: { recipient: string; enabled: boolean; eventId: string }) {
  const config = invitationEmailConfig();
  const message = twoStepNoticeEmail({ enabled: input.enabled, siteUrl: config.siteUrl });
  const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port !== 465, auth: { user: config.user, pass: config.password }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, disableFileAccess: true, disableUrlAccess: true });
  try {
    const info = await transport.sendMail({ from: { name: 'OutClass', address: config.from }, to: z.string().email().parse(input.recipient), ...message, messageId: `<two-step-${input.eventId}@${new URL(config.siteUrl).hostname}>` });
    if (!info.accepted?.length) throw Error('The security notice was not accepted.');
    return providerReceipt(info, config.host);
  } finally { transport.close(); }
}

/** Same SMTP account as invitations and Supabase Auth. Cancel happens signed in, so the email carries no bearer token. */
export async function sendAccountDeletionEmail(input: { recipient: string; scheduledFor: Date; requestId: string; timeZone?: string | null }) {
  const config = invitationEmailConfig();
  const message = accountDeletionEmail({ scheduledFor: input.scheduledFor, siteUrl: config.siteUrl, timeZone: input.timeZone });
  const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port !== 465, auth: { user: config.user, pass: config.password }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, disableFileAccess: true, disableUrlAccess: true });
  try {
    const info = await transport.sendMail({ from: { name: 'OutClass', address: config.from }, to: z.string().email().parse(input.recipient), ...message, messageId: `<account-deletion-${input.requestId}@${new URL(config.siteUrl).hostname}>` });
    if (!info.accepted?.length) throw Error('The confirmation email was not accepted.');
    return providerReceipt(info, config.host);
  } finally { transport.close(); }
}

/** "Your application is on OutClass" for an imported application (utils/application-claim-delivery.ts). */
export async function sendApplicationClaimEmail(input: { recipient: string; importId: string; organizationName: string; organizationLogoUrl?: string | null; applicationOpen: boolean; applicationDeadline: Date | null; timeZone?: string | null; deliveryKey: string }) {
  const config = invitationEmailConfig();
  const message = applicationClaimEmail({ applicationOpen: input.applicationOpen, applicationDeadline: input.applicationDeadline, timeZone: input.timeZone, importId: input.importId, organizationName: input.organizationName, organizationLogoUrl: input.organizationLogoUrl, siteUrl: config.siteUrl });
  const transport = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, requireTLS: config.port !== 465, auth: { user: config.user, pass: config.password }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, disableFileAccess: true, disableUrlAccess: true });
  try {
    const info = await transport.sendMail({ from: { name: 'OutClass', address: config.from }, to: { address: z.string().email().parse(input.recipient), name: '' }, ...message, messageId: `<claim-${input.deliveryKey}@${new URL(config.siteUrl).hostname}>` });
    if (!info.accepted?.length) throw Object.assign(new Error('SMTP rejected the recipient.'), { responseCode: 550 });
    return providerReceipt(info, config.host);
  } finally { transport.close(); }
}
