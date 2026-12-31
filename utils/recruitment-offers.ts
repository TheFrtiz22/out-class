import { assertNotAlumni } from "@/utils/graduation";
import { ActionError } from "@/lib/action-result";
import type { FrozenLetterSettings } from "@/lib/decision-schedule";
import { publishDecisionCommunication, publishDecisionCommunications, offerResponseNotification, declinedOfferLeaderNotification } from "@/utils/decision-communications";
import { revokeClubInvitations } from "@/utils/revoke-club-invitations";
import { randomUUID } from "node:crypto";
import type { AppStatus, Prisma } from "@prisma/client";
import type { AppTransactionClient } from "@/utils/prisma";
import { lockOperationalClub } from "@/lib/club-suspension";
import { assertRecruitmentTransition } from "@/lib/recruitment-lifecycle";
import { assertDecisionReleaseEnabled, FINAL_DECISION_STATUSES } from "@/lib/decision-release";

async function event(tx: AppTransactionClient, actorId: string, clubId: string, id: string, action: string, applicationId: string) {
  await tx.auditLog.create({ data: { actorId, clubId, targetId: id, action, details: { applicationId } } });
}
/** Caller must recheck decision capability inside this transaction before invoking.
 * All offer, decision and membership mutations share the Club serialization lock.
 */
export async function publishRecruitmentDecision(tx: AppTransactionClient, input: { clubId: string; applicationId: string; status: AppStatus; expectedStatus?: AppStatus; roundId?: string }, actorId: string, settings?: FrozenLetterSettings, names?: {firstName:string;fullName:string}, delivery: "IMMEDIATE"|"DEFERRED"="IMMEDIATE") {
  await lockOperationalClub(tx, input.clubId);
  const app = await tx.application.findFirst({ where: { id: input.applicationId, clubId: input.clubId }, include: { round: true } });
  if (!app || input.roundId && input.roundId !== app.roundId || input.expectedStatus && input.expectedStatus !== app.status && input.status !== app.status)
    throw new ActionError("Application changed. Reload the page and try again.");
  assertRecruitmentTransition(app.status, input.status, app.round.type);
  // Entering or leaving an outcome (and any offer) is a release; it waits for the switch (lib/decision-release.ts).
  if (FINAL_DECISION_STATUSES.includes(input.status) || FINAL_DECISION_STATUSES.includes(app.status) && app.status !== input.status) assertDecisionReleaseEnabled();
  if (app.status !== input.status) await tx.application.update({ where: { id: app.id }, data: { status: input.status, ...( ["ACCEPTED","WAITLISTED","REJECTED"].includes(input.status) ? { decisionVersion: { increment: 1 } } : {} ) } });
  const existing = await tx.clubInvitation.findUnique({ where: { applicationId: app.id } });
  const reissue=!!existing&&app.status==="IN_REVIEW"&&input.expectedStatus==="IN_REVIEW"&&["REVOKED","EXPIRED","DECLINED"].includes(existing.status)&&!!await tx.auditLog.findFirst({where:{clubId:app.clubId,targetId:app.id,action:"recruitment.reconsidered",details:{path:["previousVersion"],equals:app.decisionVersion-1}}});
  if (input.status === "ACCEPTED" && (!existing||reissue)) {
    // Retain the original closed offer, response timestamps and audit history.
    // Only the current offer occupies the unique application link. Historical
    // letters stay immutable and cannot respond to this new decision's offer.
    if(reissue){
      await tx.clubInvitation.update({where:{id:existing!.id},data:{applicationId:null}});
      await event(tx,actorId,app.clubId,existing!.id,"offer.superseded",app.id);
    }
    const [club, student] = await Promise.all([
      tx.club.findUniqueOrThrow({ where: { id: input.clubId }, select: { schoolId: true } }),
      tx.user.findUniqueOrThrow({ where: { id: app.studentId }, select: { email: true } }),
    ]);
    const offer = await tx.clubInvitation.create({ data: {
      applicationId: app.id, clubId: app.clubId, schoolId: club.schoolId, email: student.email,
      invitedBy: actorId, requestedRole: "MEMBER", purpose: "MEMBERSHIP", authoritySource: "CLUB_MEMBER", permissions: [],
      expiresAt: new Date(Date.now() + 30 * 86400000),
    } });
    await event(tx, actorId, app.clubId, offer.id, "offer.created", app.id);
  } else if (input.status !== "ACCEPTED" && existing?.status === "PENDING") {
    await revokeClubInvitations(tx, { id: existing.id }, actorId, "recruitment.decision.reversal");
  }
  if (app.status !== input.status) await tx.auditLog.create({ data: { actorId, clubId: app.clubId, targetId: app.id, action: "recruitment.decision.published", details: { previousStatus: app.status, status: input.status, roundId: app.roundId } } });
  if (app.status !== input.status && delivery==="IMMEDIATE") await publishDecisionCommunication(tx, app.id, actorId, settings, names);
  return { previousStatus: app.status };
}

/**
 * publishRecruitmentDecision for many applicants of one club, in a fixed number of statements, so a large room is
 * released inside one transaction. Same checks, offers, letters, notices and audit events. An applicant who already
 * has an offer on record (a reversal, or a new decision after reconsideration) goes through the single publisher.
 * Caller holds the Application row locks, has rechecked decision capability and refused support sessions.
 */
export async function publishRecruitmentDecisions(tx: AppTransactionClient, clubId: string, items: { applicationId: string; status: AppStatus; expectedStatus: AppStatus; roundId: string }[], actorId: string) {
  if (!items.length) return;
  await lockOperationalClub(tx, clubId);
  const ids = items.map(item => item.applicationId);
  const apps = new Map((await tx.application.findMany({ where: { clubId, id: { in: ids } }, include: { round: true } })).map(app => [app.id, app]));
  const offered = new Set((await tx.clubInvitation.findMany({ where: { applicationId: { in: ids } }, select: { applicationId: true } })).map(offer => offer.applicationId));
  const batch: { app: NonNullable<ReturnType<typeof apps.get>>; status: AppStatus }[] = [];
  for (const item of items) {
    const app = apps.get(item.applicationId);
    if (offered.has(item.applicationId) || app?.status === item.status) { await publishRecruitmentDecision(tx, { clubId, ...item }, actorId); continue; }
    if (!app || app.roundId !== item.roundId || app.status !== item.expectedStatus) throw new ActionError("Application changed. Reload the page and try again.");
    assertRecruitmentTransition(app.status, item.status, app.round.type);
    if (FINAL_DECISION_STATUSES.includes(item.status) || FINAL_DECISION_STATUSES.includes(app.status)) assertDecisionReleaseEnabled();
    batch.push({ app, status: item.status });
  }
  for (const status of new Set(batch.map(b => b.status))) {
    const group = batch.filter(b => b.status === status).map(b => b.app.id);
    const changed = await tx.application.updateMany({ where: { clubId, id: { in: group } }, data: { status, ...(FINAL_DECISION_STATUSES.includes(status) ? { decisionVersion: { increment: 1 } } : {}) } });
    if (changed.count !== group.length) throw new ActionError("Application changed. Reload the page and try again.");
  }
  const accepted = batch.filter(b => b.status === "ACCEPTED").map(b => b.app), audits: Prisma.AuditLogCreateManyInput[] = [];
  if (accepted.length) {
    const club = await tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { schoolId: true } });
    const emails = new Map((await tx.user.findMany({ where: { id: { in: accepted.map(app => app.studentId) } }, select: { id: true, email: true } })).map(user => [user.id, user.email]));
    const expiresAt = new Date(Date.now() + 30 * 86400000);
    const offers = accepted.map(app => ({
      id: randomUUID(), applicationId: app.id, clubId, schoolId: club.schoolId, email: emails.get(app.studentId)!,
      invitedBy: actorId, requestedRole: "MEMBER" as const, purpose: "MEMBERSHIP" as const, authoritySource: "CLUB_MEMBER" as const, permissions: [], expiresAt,
    }));
    await tx.clubInvitation.createMany({ data: offers });
    audits.push(...offers.map(offer => ({ actorId, clubId, targetId: offer.id, action: "offer.created", details: { applicationId: offer.applicationId } })));
  }
  audits.push(...batch.map(({ app, status }) => ({ actorId, clubId, targetId: app.id, action: "recruitment.decision.published", details: { previousStatus: app.status, status, roundId: app.roundId } })));
  if (audits.length) await tx.auditLog.createMany({ data: audits });
  if (batch.length) await publishDecisionCommunications(tx, clubId, batch.map(b => b.app.id), actorId);
}

/**
 * Round moves for many applicants of one club, one statement per target round and status. The Application
 * notification trigger tells each applicant, as for any move. Caller holds the Application row locks, has checked
 * each target round and writes the audit events.
 */
export async function moveApplicationsToRounds(tx: AppTransactionClient, clubId: string, moves: { applicationId: string; roundId: string; status: AppStatus }[]) {
  const groups = new Map<string, typeof moves>();
  for (const move of moves) {
    const key = `${move.roundId}:${move.status}`, group = groups.get(key);
    if (group) group.push(move); else groups.set(key, [move]);
  }
  for (const group of groups.values()) {
    const moved = await tx.application.updateMany({ where: { clubId, id: { in: group.map(move => move.applicationId) } }, data: { roundId: group[0].roundId, status: group[0].status } });
    if (moved.count !== group.length) throw new ActionError("Recruitment decisions changed while sending. Nothing was sent; refresh to see where they stand.", "STALE");
  }
}

/** Recipient comes exclusively from the linked application, never email or client input. */
export async function respondToRecruitmentOffer(tx: AppTransactionClient, applicationId: string, userId: string, response: "ACCEPT" | "DECLINE") {
  const hint = await tx.application.findFirst({ where: { id: applicationId, studentId: userId } });
  if (!hint) throw new ActionError("Offer unavailable.");
  await lockOperationalClub(tx, hint.clubId);
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR SHARE`;
  const user = await tx.user.findUnique({ where: { id: userId } });
  const app = await tx.application.findFirst({ where: { id: applicationId, studentId: userId, clubId: hint.clubId } });
  const offer = await tx.clubInvitation.findUnique({ where: { applicationId } });
  if (!user || user.disabledAt || !app || !offer || offer.clubId !== app.clubId) throw new ActionError("Offer unavailable.");
  const where = { userId_clubId: { userId, clubId: app.clubId } };
  const existing = await tx.clubMember.findUnique({ where });
  // Retries never reactivate a membership subsequently removed/suspended.
  if (response === "ACCEPT" && offer.status === "ACCEPTED" && offer.claimedUserId === userId) {
    if (existing?.status !== "ACTIVE") return { clubId: app.clubId, status: "INACTIVE_MEMBERSHIP" as const };
    return { clubId: app.clubId, status: "ACCEPTED" as const };
  }
  if (response === "DECLINE" && offer.status === "DECLINED") return { clubId: app.clubId, status: "DECLINED" as const };
  if (app.status !== "ACCEPTED" || offer.status !== "PENDING" || offer.expiresAt <= new Date() || offer.revokedAt || offer.acceptedAt || offer.declinedAt || offer.expiredAt)
    throw new ActionError("This offer is unavailable or has expired.");
  if (response === "DECLINE") {
    // Alumni accounts are read-only (lib/graduation.ts): an offer can be neither accepted nor declined.
    await assertNotAlumni(tx, userId, "respond");
    await tx.clubInvitation.update({ where: { id: offer.id }, data: { status: "DECLINED", declinedAt: new Date() } });
    await event(tx, userId, app.clubId, offer.id, "offer.declined", app.id);
    await offerResponseNotification(tx, app, offer.id, "DECLINE");
    await declinedOfferLeaderNotification(tx, app, offer.id);
    return { clubId: app.clubId, status: "DECLINED" as const };
  }
  if (existing && existing.status !== "ACTIVE") return { clubId: app.clubId, status: "INACTIVE_MEMBERSHIP" as const };
  // Alumni cannot join clubs (lib/graduation.ts); declining is refused above too.
  await assertNotAlumni(tx, userId, "join");
  if (!existing) await tx.clubMember.create({ data: { userId, clubId: app.clubId, accessRole: "MEMBER", role: "GENERAL_MEMBER", permissions: [], isOwner: false } });
  // Active existing members keep every role, permission and ownership field untouched.
  const now = new Date();
  await tx.clubInvitation.update({ where: { id: offer.id }, data: { status: "ACCEPTED", acceptedAt: now, claimedAt: now, claimedUserId: userId } });
  await event(tx, userId, app.clubId, offer.id, "offer.accepted", app.id);
  await offerResponseNotification(tx, app, offer.id, "ACCEPT");
  return { clubId: app.clubId, status: "ACCEPTED" as const };
}
