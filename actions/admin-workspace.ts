"use server";
import { redactBallotAudit } from "@/lib/ballot-audit-privacy";
import { revalidatePath, revalidateTag } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { z } from "zod";
import { inspectPlatformRecord } from "@/actions/platform-admin";
import { prisma } from "@/utils/prisma";
import { requirePlatformAdmin } from "@/utils/platform-admin";
import { adminActionResult } from "@/lib/admin-failure";
import { requireAuth } from "@/utils/auth";
import { isUvaEmail } from "@/lib/auth";
import { createClient as providerClient } from "@supabase/supabase-js";
import { createOrganizationAndInvitePresident } from "@/actions/platform-organization-onboarding";
import { createClubIdentityInvitation } from "@/actions/club-onboarding";
import { sendStudentClaimEmail, invitationEmailConfig } from "@/utils/email";
import { randomUUID } from "node:crypto";
import { studentInvitationFingerprint } from "@/lib/student-invitation";
import { enqueueInvitationEmail } from "@/utils/invitation-delivery";
import { scheduleInvitationDelivery } from "@/utils/invitation-background";
import { PLATFORM_SETTINGS_KEY, SITE_SETTINGS_TAG, platformSettingsSchema } from "@/lib/site-settings";
import { createIdentityInvitationInTransaction } from "@/utils/club-onboarding";
import { boundedParse } from "@/lib/bounded-input";
import { reportTargetContext } from "@/lib/content-reports";
import { ADMIN_REPORT_KIND_FILTERS, FEEDBACK_KINDS, adminReportContext } from "@/lib/feedback-reports";
import { signalAdminReportsChanged } from "@/lib/admin-reports-signal";
const reasonSchema = z.string().trim().min(10).max(1000);
const uuid = z.string().uuid();
const statuses = z.enum(["OPEN", "INVESTIGATING", "RESOLVED", "DISMISSED"]);
function adminAuth() {
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw Error("Account invitations are unavailable right now. Try again later.");
  return providerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, secret, { auth: { persistSession: false, autoRefreshToken: false } });
}
export async function getAdminOverview() {
  const actor = await requirePlatformAdmin(), now = new Date();
  const [students, clubs, eventApprovals, clubApprovals, reports, upcomingEvents, supportItems] = await Promise.all([
    prisma.user.count(), prisma.club.count(), prisma.eventPublication.count({ where: { status: "PENDING" } }),
    prisma.clubClaim.count({ where: { status: "PENDING" } }),
    prisma.platformReport.count({ where: { kind: { not: "SUPPORT" }, status: { in: ["OPEN", "INVESTIGATING"] } } }),
    prisma.meeting.count({ where: { date: { gte: now }, publication: { is: { status: "PUBLISHED" } } } }),
    prisma.platformReport.count({ where: { kind: "SUPPORT", status: { in: ["OPEN", "INVESTIGATING"] } } }),
  ]);
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.overview.read", targetId: "overview", details: { result: "success" } } });
  return { students, clubs, eventApprovals, clubApprovals, reports, upcomingEvents, supportItems };
}
export async function listAdminReports(input: unknown) {
  const actor = await requirePlatformAdmin();
  const f = z.object({ query: z.string().trim().max(200).default(""), status: z.union([statuses, z.literal("")]).default(""), support: z.boolean().default(false), kind: z.enum(ADMIN_REPORT_KIND_FILTERS).default("") }).strict().parse(input);
  const rows = await prisma.platformReport.findMany({ where: { kind: f.support ? "SUPPORT" : f.kind ? f.kind : { notIn: ["SUPPORT", "ACCOUNT_DELETION"] }, ...(f.status ? { status: f.status } : {}), ...(f.query ? { OR: [{ summary: { contains: f.query, mode: "insensitive" } }, { targetId: { contains: f.query, mode: "insensitive" } }] } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 100, include: { reporter: { select: { id: true, email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.reports.read", targetId: "reports", details: { support: f.support, kind: f.kind || null, result: "success" } } });
  // Reported announcements are only readable here: carry the title so the admin sees what was reported.
  const announcementIds = rows.flatMap(r => r.kind === "CONTENT" && r.targetId.startsWith("announcement:") ? [r.targetId.split(":")[2]] : []).filter(id => uuid.safeParse(id).success);
  const announcements = announcementIds.length ? new Map((await prisma.clubAnnouncement.findMany({ where: { id: { in: announcementIds } }, select: { id: true, title: true, club: { select: { name: true } } } })).map(a => [a.id, `${a.club.name}: ${a.title}`])) : new Map<string, string>();
  return rows.map(({ reporter, context, ...row }) => {
    const target = reportTargetContext(row.kind, row.targetId), title = announcements.get(row.targetId.split(":")[2] ?? "");
    const name = [reporter.studentProfile?.firstName, reporter.studentProfile?.lastName].filter(Boolean).join(" ");
    // Captured page/device/build details for issues and feedback; the screenshot's storage path never leaves the server.
    return { ...row, context: (FEEDBACK_KINDS as readonly string[]).includes(row.kind) ? adminReportContext(context) : null, target: title ? { ...target, label: `${target.label} · ${title}` } : target, reporter: { id: reporter.id, email: reporter.email, name } };
  });
}
/**
 * Cheap change check for the live Reports queue and the nav badge: open issue/feedback count and a
 * fingerprint of the visible queue. No report content; not audited (it runs every 20 s while an admin
 * page is visible), and the page reads content only through the audited listAdminReports.
 * The check runs in the background, including while the console moves to /platform/login, so an
 * Admin check that only asks to verify again is returned as a refusal rather than thrown as a 500.
 */
export async function getAdminReportsPulse() {
  return adminActionResult(adminReportsPulseCommand, "getAdminReportsPulse");
}
async function adminReportsPulseCommand() {
  await requirePlatformAdmin();
  const visible = { kind: { notIn: ["SUPPORT", "ACCOUNT_DELETION"] } };
  const [openFeedback, latest] = await Promise.all([
    prisma.platformReport.count({ where: { kind: { in: [...FEEDBACK_KINDS] }, status: "OPEN" } }),
    prisma.platformReport.aggregate({ where: visible, _max: { updatedAt: true }, _count: { _all: true } }),
  ]);
  return { openFeedback, fingerprint: `${latest._count._all}:${latest._max.updatedAt?.getTime() ?? 0}` };
}
// Support requests only. Reports about users, clubs, events and content go through
// reportContent (actions/content-reports.ts), which checks the reporter can see the target.
export async function submitPlatformReport(input: unknown) {
  const { user, impersonation } = await requireAuth();
  if (impersonation) throw Error("Support sessions cannot file reports.");
  const d = z.object({ kind: z.literal("SUPPORT"), targetId: z.string().trim().min(1).max(200), summary: z.string().trim().min(10).max(2000) }).strict().parse(input);
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`;
    if (await tx.platformReport.count({ where: { reporterId: user.id, createdAt: { gte: new Date(Date.now() - 3600000) } } }) >= 10) throw Error("Too many reports. Try again later.");
    const report = await tx.platformReport.create({ data: { ...d, reporterId: user.id } });
    await tx.auditLog.create({ data: { actorId: user.id, action: "platform.report.create", targetId: report.id, details: { kind: d.kind, result: "success" } } });
    return { id: report.id };
  });
}
export async function resolveAdminReport(input: unknown) {
  const actor = await requirePlatformAdmin({ fresh: true });
  const d = z.object({ id: uuid, revision: z.number().int().min(0), status: statuses, reason: reasonSchema }).strict().parse(input);
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "PlatformReport" WHERE id=${d.id} FOR UPDATE`;
    const row = await tx.platformReport.findUnique({ where: { id: d.id } });
    if (!row || row.revision !== d.revision) throw Error("Report changed. Reload it before resolving.");
    if (row.kind === "ACCOUNT_DELETION") throw Error("Complete or review account deletions from the deletion queue.");
    const closed = ["RESOLVED", "DISMISSED"].includes(d.status);
    await tx.platformReport.update({ where: { id: d.id }, data: { status: d.status, resolution: d.reason, revision: { increment: 1 }, resolvedAt: closed ? new Date() : null, resolvedBy: closed ? actor.id : null } });
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.report.resolve", targetId: d.id, reason: d.reason, details: { from: row.status, to: d.status, result: "success" } } });
    return { success: true };
  }).then(async result => { await signalAdminReportsChanged(); return result; });
}
export async function inspectAdminClub(clubId: string, reason: string) {
  const actor = await requirePlatformAdmin({ fresh: true }); uuid.parse(clubId); reasonSchema.parse(reason);
  const club = await prisma.club.findUnique({ where: { id: clubId }, include: {
    members: { include: { user: { select: { id: true, email: true, studentProfile: { select: { firstName: true, lastName: true } } } } }, take: 100 },
    invitations: { select: { id: true, email: true, requestedRole: true, status: true, acceptedAt: true, expiresAt: true, lastEmailSentAt: true }, take: 100 },
    claims: { take: 100 }, events: { select: { id: true, title: true, date: true, publication: { select: { status: true } } }, take: 100 },
    _count: { select: { applications: true, members: true } },
  } });
  const activity = (await prisma.auditLog.findMany({ where: { clubId }, orderBy: { createdAt: "desc" }, take: 30 })).map(redactBallotAudit);
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.club.inspect", targetId: clubId, clubId, reason, details: { result: "success" } } });
  return { club, activity };
}
export async function setAdminClubSuspended(clubId: string, suspended: boolean, reason: string) {
  const actor = await requirePlatformAdmin({ fresh: true }); uuid.parse(clubId); z.boolean().parse(suspended); reasonSchema.parse(reason);
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR UPDATE`;
    await tx.club.update({ where: { id: clubId }, data: { suspendedAt: suspended ? new Date() : null } });
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.club.suspension", targetId: clubId, clubId, reason, details: { suspended, result: "success" } } });
  });
  // Suspension removes the club from its page, Explore, the sitemap and the board.
  revalidatePublicClub(clubId, { directory: true });
  revalidatePath(`/club/${clubId}`);
  revalidatePath(`/club/${clubId}/workspace`);
  revalidatePath("/corkboard");
}
// One schema for Admin and the site-wide notice reader; stored as JSON, so new fields need no migration.
const settingsSchema = platformSettingsSchema;
export async function getAdminSettings() {
  const actor = await requirePlatformAdmin();
  const row = await prisma.platformContent.findUnique({ where: { key: PLATFORM_SETTINGS_KEY } });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.settings.read", targetId: "platform:settings", details: { result: "success" } } });
  return settingsSchema.parse(row?.value || {});
}
export async function saveAdminSettings(input: unknown, reason: string) {
  const actor = await requirePlatformAdmin({ fresh: true }), value = settingsSchema.parse(input); reasonSchema.parse(reason);
  await prisma.$transaction(async tx => {
    await tx.platformContent.upsert({ where: { key: PLATFORM_SETTINGS_KEY }, create: { key: PLATFORM_SETTINGS_KEY, value }, update: { value } });
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.settings.change", targetId: PLATFORM_SETTINGS_KEY, reason, details: { result: "success", fields: Object.keys(value), maintenanceMode: value.maintenanceMode } } });
  });
  // Site-wide banners and maintenance mode pick the change up on the next request.
  revalidateTag(SITE_SETTINGS_TAG);
}
const studentSchema = z.object({ email: z.string().trim().toLowerCase().email().refine(isUvaEmail), firstName: z.string().trim().min(1).max(100), lastName: z.string().trim().min(1).max(100), major: z.string().trim().max(120).optional(), gradYear: z.number().int().min(2000).max(2100).optional(), clubId: uuid.optional(), reason: reasonSchema }).strict();
export async function createAdminStudent(input: unknown) {
  const actor = await requirePlatformAdmin({ fresh: true }), d = studentSchema.parse(input);
  const config = invitationEmailConfig();
  if (await prisma.user.findFirst({ where: { email: { equals: d.email, mode: "insensitive" } } })) throw Error("An account already exists. Inspect it in Users before resending an invitation.");
  const relationship = d.clubId ? await prisma.club.findUniqueOrThrow({ where: { id: d.clubId }, include: { school: { include: { identifierTypes: true } } } }) : null;
  const relationshipType = relationship?.school.identifierTypes.find(t => t.verification === "EMAIL_LOCAL_PART" && t.emailDomain === "virginia.edu");
  if (relationship && (!relationshipType || !relationship.school.active || relationship.suspendedAt)) throw Error("Choose an active UVA club that can receive invitations.");
  const client = adminAuth();
  // Auth owns expiry and single use. The audit fingerprint binds the issued
  // capability to this account before verification can consume it.
  const invitation = await client.auth.admin.generateLink({ type: "invite", email: d.email, options: { data: { first_name: d.firstName, last_name: d.lastName, firstName: d.firstName, lastName: d.lastName, major: d.major, gradYear: d.gradYear } } });
  if (invitation.error || !invitation.data.user) throw Error("Could not provision the student invitation.");
  const userId = invitation.data.user.id;
  await prisma.user.upsert({ where: { id: userId }, create: { id: userId, email: d.email }, update: {} });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.create", targetId: userId, reason: d.reason, details: { result: "created", email: d.email } } });
  if (d.major && d.gradYear && /^[a-z][a-z0-9]{1,31}$/.test(d.email.split("@")[0])) await prisma.studentProfile.create({ data: { userId, firstName: d.firstName, lastName: d.lastName, computingId: d.email.split("@")[0], major: d.major, gradYear: d.gradYear } });
  if (relationship && relationshipType) await createClubIdentityInvitation({ clubId: relationship.id, identifierTypeId: relationshipType.id, identifier: d.email.split("@")[0], invitedName: `${d.firstName} ${d.lastName}`, requestedRole: "MEMBER", platformDesignation: true });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.binding", targetId: userId, details: { fingerprint: studentInvitationFingerprint(invitation.data.properties.hashed_token) } } });
  const receipt = await sendStudentClaimEmail({ recipient: d.email, name: d.firstName, tokenHash: invitation.data.properties.hashed_token, deliveryId: randomUUID(), siteUrl: config.siteUrl });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.sent", targetId: userId, details: { result: "accepted_by_smtp", providerMessageId: receipt.messageId } } });
  return { id: userId, email: d.email, status: "INVITED" };
}
export async function resendAdminStudentInvitation(userId: string, reason: string) {
  return adminActionResult(() => resendAdminStudentInvitationCommand(userId, reason), "resendAdminStudentInvitation");
}
async function resendAdminStudentInvitationCommand(userId: string, reason: string) {
  const actor = await requirePlatformAdmin({ fresh: true }); uuid.parse(userId); reasonSchema.parse(reason);
  const config = invitationEmailConfig(), client = adminAuth();
  const { data, error } = await client.auth.admin.getUserById(userId);
  if (error || !data.user?.email || !isUvaEmail(data.user.email) || !data.user.invited_at || data.user.email_confirmed_at) throw Error("Only unclaimed UVA invitations can be resent.");
  // Reserve the attempt before token generation/SMTP. Failed or ambiguous sends
  // and concurrent Admin requests must respect the same resend cooldown.
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    if (await tx.auditLog.count({ where: { targetId: userId, action: { in: ["platform.student.invitation.create", "platform.student.invitation.sent", "platform.student.invitation.resend", "platform.student.invitation.resend-attempt"] }, createdAt: { gte: new Date(Date.now() - 15 * 60000) } } })) throw Error("Wait 15 minutes before resending.");
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.resend-attempt", targetId: userId, reason, details: { result: "attempt" } } });
  });
  const link = await client.auth.admin.generateLink({ type: "invite", email: data.user.email });
  if (link.error) throw Error("Could not renew the invitation.");
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.binding", targetId: userId, details: { fingerprint: studentInvitationFingerprint(link.data.properties.hashed_token) } } });
  const receipt = await sendStudentClaimEmail({ recipient: data.user.email, name: String(data.user.user_metadata.firstName || "Student"), tokenHash: link.data.properties.hashed_token, deliveryId: randomUUID(), siteUrl: config.siteUrl });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.student.invitation.resend", targetId: userId, reason, details: { result: "accepted_by_smtp", providerMessageId: receipt.messageId } } });
  return { success: true };
}
export async function createAdminClub(input: unknown) {
  await requirePlatformAdmin({ fresh: true });
  const d = boundedParse(z.object({ organization: z.object({ requestId: uuid, identifierTypeId: z.string().min(1), organizationName: z.string(), presidentName: z.string(), presidentIdentifier: z.string(), presidentYear: z.string(), reason: reasonSchema }), leaderEmail: z.string().trim().toLowerCase().email(), description: z.string().trim().max(2000), category: z.string().trim().min(1).max(100), organizationInfo: z.string().trim().max(2000).default(""), additionalLeaders: z.array(z.object({ email: z.string().trim().toLowerCase().email(), name: z.string().min(1).max(200) })).max(10).default([]) }).strict(), input);
  invitationEmailConfig();
  const mapping = await prisma.schoolIdentifierType.findUniqueOrThrow({ where: { id: d.organization.identifierTypeId } });
  const addresses = [d.leaderEmail, ...d.additionalLeaders.map(l => l.email)];
  if (mapping.verification !== "EMAIL_LOCAL_PART" || !mapping.emailDomain || addresses.some(email => email.split("@")[1] !== mapping.emailDomain) || d.leaderEmail.split("@")[0] !== d.organization.presidentIdentifier.toLowerCase()) throw Error("Leader emails must match the selected institution's identity mapping.");
  const result = await createOrganizationAndInvitePresident(d.organization);
  if (!result.ok) throw Error(result.error);
  const actor = await requirePlatformAdmin({ fresh: true });
  await prisma.$transaction(async tx => {
    await tx.club.update({ where: { id: result.organization.id }, data: { description: d.description, category: d.category, marketing: { organizationInfo: d.organizationInfo } } });
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.club.details.create", targetId: result.organization.id, clubId: result.organization.id, reason: d.organization.reason, details: { result: "success" } } });
  });
  revalidatePublicClub(result.organization.id, { directory: true, slugs: true });
  for (const leader of d.additionalLeaders) await createClubIdentityInvitation({ clubId: result.organization.id, identifierTypeId: d.organization.identifierTypeId, identifier: leader.email.split("@")[0], invitedName: leader.name, requestedRole: "ADMIN", platformDesignation: true });
  const invitations = await prisma.clubInvitation.findMany({ where: { clubId: result.organization.id, status: "PENDING" }, select: { id: true } });
  for (const invitation of invitations) await resendAdminClubInvitation(result.organization.id, invitation.id, d.organization.reason);
  return result;
}

export async function resendAdminClubInvitation(clubId: string, invitationId: string, reason: string) {
  const actor = await requirePlatformAdmin({ fresh: true }); uuid.parse(clubId); uuid.parse(invitationId); reasonSchema.parse(reason); invitationEmailConfig();
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR UPDATE`;
    const result = await enqueueInvitationEmail(tx, invitationId, clubId, actor.id, randomUUID());
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.club.invitation.resend", targetId: invitationId, clubId, reason, details: { result: result.queued ? "queued" : "reused" } } });
    return result;
  });
  if (result.queued) scheduleInvitationDelivery(clubId);
  return result;
}
export async function changeAdminDesignatedLeader(input: unknown) {
  const actor = await requirePlatformAdmin({ fresh: true });
  const d = z.object({ clubId: uuid, invitationId: uuid, identifierTypeId: z.string().min(1), identifier: z.string().min(1).max(128), name: z.string().trim().min(1).max(200), reason: reasonSchema }).strict().parse(input);
  invitationEmailConfig();
  const next = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${d.clubId} FOR UPDATE`;
    const prior = await tx.clubInvitation.findFirst({ where: { id: d.invitationId, clubId: d.clubId, status: "PENDING", requestedRole: "OWNER", authoritySource: "PLATFORM_ADMIN" } });
    if (!prior) throw Error("Pending platform-designated owner invitation unavailable.");
    await tx.clubInvitation.update({ where: { id: prior.id }, data: { status: "REVOKED", revokedAt: new Date() } });
    await tx.auditLog.create({ data: { actorId: actor.id, action: "club.invite.revoke", targetId: prior.id, clubId: d.clubId, reason: d.reason } });
    const replacement = await createIdentityInvitationInTransaction(tx, { clubId: d.clubId, identifierTypeId: d.identifierTypeId, identifier: d.identifier, invitedName: d.name, invitedYear: null, requestedRole: "OWNER", platformDesignation: true }, actor);
    await tx.auditLog.create({ data: { actorId: actor.id, action: "platform.club.leader.change", targetId: d.clubId, clubId: d.clubId, reason: d.reason, details: { priorInvitationId: prior.id, invitationId: replacement.id, result: "success" } } });
    return replacement;
  });
  await resendAdminClubInvitation(d.clubId, next.id, d.reason);
  return next;
}
/** Picker read for "Change designated leader": only the invitations that action can replace,
 * with the fields Inspect club already shows. Same fresh check as the write it feeds. */
export async function listAdminPendingOwnerInvitations(clubId: string) {
  const actor = await requirePlatformAdmin({ fresh: true }); uuid.parse(clubId);
  // Matches the picker's active-only club list: suspended clubs offer nothing to replace.
  const club = await prisma.club.findUnique({ where: { id: clubId }, select: { suspendedAt: true } });
  if (!club || club.suspendedAt) return [];
  const invitations = await prisma.clubInvitation.findMany({ where: { clubId, status: "PENDING", requestedRole: "OWNER", authoritySource: "PLATFORM_ADMIN" }, select: { id: true, email: true, invitedName: true, expiresAt: true }, orderBy: { createdAt: "desc" }, take: 20 });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.club.owner-invitations.read", targetId: clubId, clubId, details: { result: "success" } } });
  return invitations;
}

export async function inspectAdminStudent(userId: string, reason: string) {
  return adminActionResult(() => inspectAdminStudentCommand(userId, reason), "inspectAdminStudent");
}
async function inspectAdminStudentCommand(userId: string, reason: string) {
  await requirePlatformAdmin({ fresh: true }); uuid.parse(userId); reasonSchema.parse(reason);
  const profile = await inspectPlatformRecord("users", userId, reason);
  const { data, error } = await adminAuth().auth.admin.getUserById(userId);
  const lastInvitation = await prisma.auditLog.findFirst({ where: { targetId: userId, action: { in: ["platform.student.invitation.sent", "platform.student.invitation.resend"] } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  // A profile with no Auth identity (seeded, or its sign-in was removed) is still inspectable; only a
  // provider failure is retried. Auth answers 404 / user_not_found for an identity that does not exist.
  const providerError = error as { status?: number; code?: string } | null;
  if (profile && providerError && (providerError.status === 404 || providerError.code === "user_not_found"))
    return { profile, invitation: { status: "NO_SIGN_IN" as const, invitedAt: null, claimedAt: null, lastSentAt: lastInvitation?.createdAt || null } };
  if (error || !data.user) throw Error("Authentication identity unavailable. Retry before changing the account.");
  return { profile, invitation: { status: data.user.invited_at ? data.user.email_confirmed_at ? "CLAIMED" : "INVITED" : data.user.email_confirmed_at ? "REGISTERED" : "UNCONFIRMED", invitedAt: data.user.invited_at || null, claimedAt: data.user.invited_at ? data.user.email_confirmed_at || null : null, lastSentAt: lastInvitation?.createdAt || null } };
}
