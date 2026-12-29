"use server";
import { activeMemberWhere } from "@/lib/permissions";
import { ActionError, actionResult } from "@/lib/action-result";
import { z } from "zod";
import { recipientAudienceSchema } from "@/lib/recipient-audience";
import { publishAnnouncementTransaction } from "@/utils/announcement-publication";
import { clubWriteTransaction } from "@/utils/club-write-transaction";
import { authorizeClubTransaction } from '@/lib/club-transaction-authorization';
import { letterTemplatesSchema, type LetterContent } from '@/lib/decision-letters';
import { Prisma } from '@prisma/client';
import { prisma } from "@/utils/prisma";
import { requireAuth, requireClubPermission } from "@/utils/auth";
import { identifiableApplication, notificationDefaults } from "@/lib/communications-policy";
import { panelScheduleNotificationPrefix,currentPanelScheduleNotification,panelScheduleLookups,prefetchPanelScheduleVersions } from "@/utils/official-panel-schedule";
import { availabilityRequestPrefix, currentAvailabilityRequest } from "@/utils/availability-request-notifications";
import { assignmentNotificationPrefix, currentAssignmentNotification } from "@/utils/interview-assignment-notifications";
import { applicantBookingNotificationPrefix, currentApplicantBookingNotification } from "@/utils/applicant-booking-notifications";
import { boundedParse } from "@/lib/bounded-input";
import { writeNotificationPreferences } from "@/utils/notification-preferences";

const uuid = z.string().uuid();
const publishInput = z.object({
  clubId: uuid,
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(10000),
  audience: z.enum(["MEMBERS", "APPLICANTS", "CUSTOM"]),
  audienceSpec: recipientAudienceSchema.optional(),
  requestKey: uuid,
}).strict();
const preferenceInput = z.object({
  emailAnnouncements: z.boolean(), emailMessages: z.boolean(),
  emailApplications: z.boolean(), emailInterviews: z.boolean(),
  emailInvitations: z.boolean(), emailTasks: z.boolean(),
  emailPlatform: z.boolean(),
  emailFrequency: z.enum(["INSTANT", "DAILY", "OFF"]),
}).strict();

export async function getNotificationPreferences() {
  const { user } = await requireAuth();
  const row = await prisma.userNotificationPreference.findUnique({ where: { userId: user.id } });
  return row ?? { userId: user.id, ...notificationDefaults };
}

export async function saveNotificationPreferences(input: unknown) {
  const { user } = await requireAuth();
  const values = preferenceInput.parse(input);
  const saved = await writeNotificationPreferences(user.id, values);
  if (!saved) throw new Error("Your account is unavailable.");
  return saved;
}

/** The Inbox's unread count alone (one indexed count), for badges that do not show the rows. */
export async function getUnreadNotificationCount() {
  const { user } = await requireAuth();
  return prisma.userNotification.count({ where: { userId: user.id, archivedAt: null, readAt: null } });
}

export async function getDurableNotifications(cursor?: string) {
  const { user } = await requireAuth();
  if (cursor) uuid.parse(cursor);
  const boundary = cursor ? await prisma.userNotification.findFirst({ where: { id: cursor, userId: user.id }, select: { id: true, createdAt: true } }) : null;
  if (cursor && !boundary) throw new Error("Invalid notification cursor.");
  const rows = await prisma.userNotification.findMany({
    where: { userId: user.id, archivedAt: null, ...(boundary ? { OR: [{ createdAt: { lt: boundary.createdAt } }, { createdAt: boundary.createdAt, id: { lt: boundary.id } }] } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 51,
    include: { club: { select: { name: true, color: true, logoUrl: true, marketing: true } }, announcement: { select: { authorId: true } } },
  });
  const unread = await prisma.userNotification.count({ where: { userId: user.id, archivedAt: null, readAt: null } });
  const items = await prisma.$transaction(async tx => {
    const contexts = new Map<string, ReturnType<typeof currentAssignmentNotification>>();
    // One read of each panel-schedule version and of the viewer's official assignments for the whole page.
    const panelLookups = panelScheduleLookups();
    await prefetchPanelScheduleVersions(tx, panelLookups, rows.slice(0, 50));
    return Promise.all(rows.slice(0, 50).map(async row => {
    if (row.eventKey.startsWith(applicantBookingNotificationPrefix)) {
      const context = await currentApplicantBookingNotification(tx, row, user.id);
      return { ...row, ...(context ?? { title: "Interview update", body: "Open your current application to review its interview details.", href: "/applications" }) };
    }
    if (row.eventKey.startsWith(availabilityRequestPrefix)) { const context = await currentAvailabilityRequest(tx, row, user.id); return { ...row, ...(context ?? { title: "Availability response recorded or request closed", body: "View your current round responses in My Availability.", href: "/settings/availability" }) } }
    if(row.eventKey?.startsWith(panelScheduleNotificationPrefix)){const context=await currentPanelScheduleNotification(tx,row,user.id,panelLookups);return {...row,...(context?{title:context.title,body:context.body,href:context.href}:{title:"Interview panel schedule changed",body:"Your assignment is no longer available. Check your current official interview schedule.",href:"/settings/interviews"})}}
    if (!row.eventKey?.startsWith(assignmentNotificationPrefix)) return row;
    // Several reschedule notices can refer to the same current authorized context.
    const key = `${row.clubId}:${row.href}:${row.eventKey.includes(":cancelled:")}:${row.eventKey.includes(":moved:")}`;
    if (!contexts.has(key)) contexts.set(key, currentAssignmentNotification(tx, row, user.id));
    const context = await contexts.get(key)!;
    return { ...row, ...(context || { title: "Interview assignment changed", body: "This assignment is no longer available. Check your current interview list.", href: `/club/${row.clubId}/workspace?section=recruitment&tool=interviews` }) };
    }));
  }, { maxWait: 10000, timeout: 20000 });
  // Recipients learn only whether they wrote an announcement (to hide Report on it), never its author.
  return { items: items.map(({ announcement, ...item }) => ({ ...item, ownAnnouncement: !!announcement && announcement.authorId === user.id })), nextCursor: rows.length > 50 ? rows[49].id : null, unread };
}

export async function setDurableNotificationsRead(ids: string[], read: boolean) {
  const { user } = await requireAuth();
  const selected = boundedParse(z.array(uuid).max(100), ids);
  z.boolean().parse(read);
  if (!selected.length) return { updated: 0 };
  const result = await prisma.userNotification.updateMany({ where: { id: { in: selected }, userId: user.id }, data: { readAt: read ? new Date() : null } });
  return { updated: result.count };
}

export async function getClubAnnouncements(clubId: string) {
  uuid.parse(clubId);
  await requireClubPermission(clubId, ["meetings.manage"]);
  return prisma.clubAnnouncement.findMany({
    where: { clubId }, orderBy: { publishedAt: "desc" }, take: 50,
    select: { id: true, title: true, body: true, audience: true, publishedAt: true, _count: { select: { notifications: true } } },
  });
}

/** Publication and its email intent commit atomically. Provider I/O belongs to the worker. */
async function publishClubAnnouncementCommand(input: unknown) {
  const data = boundedParse(publishInput, input);
  if ((data.audience === "CUSTOM") !== !!data.audienceSpec) throw new ActionError("Custom audience rules are required only for custom recipients.");
  const { user } = await requireClubPermission(data.clubId, ["meetings.manage"]);
  return clubWriteTransaction(tx => publishAnnouncementTransaction(tx, { ...data, senderId: user.id }));
}

export async function setDurableNotificationsArchived(ids: string[], archived: boolean) {
  const { user } = await requireAuth();
  const selected = boundedParse(z.array(uuid).max(100), ids);
  z.boolean().parse(archived);
  return prisma.userNotification.updateMany({ where: { userId: user.id, id: { in: selected } }, data: { archivedAt: archived ? new Date() : null } });
}

export async function getMessagingClubs() {
  const { user } = await requireAuth();
  return prisma.club.findMany({ where: { suspendedAt: null, OR: [
    { members: { some: { userId: user.id, ...activeMemberWhere } } },
    { applications: { some: { studentId: user.id, ...identifiableApplication } } },
  ] }, select: { id: true, name: true }, orderBy: { name: "asc" }, take: 100 });
}

// Retained exports reject old clients without touching Auth, database, or email.
export async function findCommunicationRecipients(_clubId: string, _query: string): Promise<never> {
  throw new Error("Direct messaging is not available in OutClass.");
}
export async function startClubConversation(_input: unknown): Promise<never> {
  throw new Error("Direct messaging is not available in OutClass.");
}
export async function listClubConversations(_clubId?: string): Promise<never> {
  throw new Error("Direct messaging is not available in OutClass.");
}
export async function getClubConversation(_conversationId: string, _before?: string): Promise<never> {
  throw new Error("Direct messaging is not available in OutClass.");
}
export async function sendClubMessage(_input: unknown): Promise<never> {
  throw new Error("Direct messaging is not available in OutClass.");
}

export async function getDecisionLetter(applicationId:string,letterId?:string) {
 z.string().uuid().parse(applicationId);if(letterId)z.string().uuid().parse(letterId);
 const {user}=await requireAuth();
 const app=await prisma.application.findFirst({where:{id:applicationId,studentId:user.id},select:{id:true,status:true,decisionVersion:true,clubId:true,club:{select:{name:true,logoUrl:true,marketing:true,color:true,suspendedAt:true}},recruitmentOffer:{select:{status:true,expiresAt:true}},decisionLetters:{where:letterId?{id:letterId}:{},orderBy:{version:'desc'},take:1,select:{id:true,version:true,decision:true,content:true,createdAt:true}}}});
 if(!app)return null;
 if(!app.decisionLetters[0]||!letterId&&app.decisionLetters[0].version!==app.decisionVersion) {
  if(letterId||!['ACCEPTED','WAITLISTED','REJECTED'].includes(app.status))return null;
  const notification=await prisma.userNotification.findUnique({where:{userId_eventKey:{userId:user.id,eventKey:`decision:${app.id}:${app.decisionVersion}`}},select:{id:true}});
  return {marketing:app.club.marketing,notificationId:notification?.id,applicationId:app.id,clubId:app.clubId,currentStatus:app.status,isCurrent:true,suspended:!!app.club.suspendedAt,offer:app.recruitmentOffer,letter:null};
 }
 const letter=app.decisionLetters[0];
 const notification=await prisma.userNotification.findUnique({where:{userId_eventKey:{userId:user.id,eventKey:`decision:${app.id}:${letter.version}`}},select:{id:true}});
 return {marketing:app.club.marketing,notificationId:notification?.id,applicationId:app.id,clubId:app.clubId,currentStatus:app.status,isCurrent:letter.version===app.decisionVersion,suspended:!!app.club.suspendedAt,offer:app.recruitmentOffer,letter:{...letter,content:letter.content as unknown as LetterContent}};
}
export async function getDecisionTemplates(clubId:string) {
 z.string().uuid().parse(clubId);await requireClubPermission(clubId,['recruitment.manage']);
 const club=await prisma.club.findUniqueOrThrow({where:{id:clubId},select:{name:true,logoUrl:true,marketing:true,color:true,decisionLetterTemplates:true,sendFormalDecisionLetters:true}});
 return {...club,templates:letterTemplatesSchema.parse(club.decisionLetterTemplates ?? {})};
}
async function saveDecisionTemplatesCommand(clubId:string,input:unknown,expectedTemplates?:string) {
 z.string().uuid().parse(clubId);const templates=letterTemplatesSchema.parse(input);
 const {user}=await requireClubPermission(clubId,['recruitment.manage']);
 await clubWriteTransaction(async tx=>{
  await authorizeClubTransaction(tx,clubId,user.id,['recruitment.manage']);
  if(expectedTemplates !== undefined) {
   z.string().max(50000).parse(expectedTemplates);
   const current=await tx.club.findUniqueOrThrow({where:{id:clubId},select:{decisionLetterTemplates:true}});
   const saved=JSON.stringify(letterTemplatesSchema.parse(current.decisionLetterTemplates??{}));
   if(saved!==expectedTemplates && saved!==JSON.stringify(templates))throw new ActionError("Letter templates changed in another tab. Your text is retained. Reopen to compare.", "STALE");
  }
  await tx.club.update({where:{id:clubId},data:{decisionLetterTemplates:templates as Prisma.InputJsonValue}});
  await tx.auditLog.create({data:{actorId:user.id,clubId,targetId:clubId,action:'recruitment.letter.templates.updated',details:{types:Object.keys(templates)}}});
 });return {success:true};
}

export async function setFormalDecisionLetters(clubId:string, enabled:boolean) {
 uuid.parse(clubId);z.boolean().parse(enabled);
 const {user}=await requireClubPermission(clubId,['recruitment.manage']);
 return clubWriteTransaction(async tx=>{
  await authorizeClubTransaction(tx,clubId,user.id,['recruitment.manage']);
  await tx.club.update({where:{id:clubId},data:{sendFormalDecisionLetters:enabled}});
  await tx.auditLog.create({data:{actorId:user.id,clubId,targetId:clubId,action:'recruitment.letter.setting.updated',details:{enabled}}});
  return {success:true};
 });
}

export async function publishClubAnnouncement(...args: Parameters<typeof publishClubAnnouncementCommand>) {
  return actionResult(() => publishClubAnnouncementCommand(...args), "publishClubAnnouncement")
}

export async function saveDecisionTemplates(...args: Parameters<typeof saveDecisionTemplatesCommand>) {
  return actionResult(() => saveDecisionTemplatesCommand(...args), "saveDecisionTemplates")
}
