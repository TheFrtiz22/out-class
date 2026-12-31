"use server";
import { reviewTransactionLimits } from "@/lib/review-transaction-limits";
import { votingReadLimits } from "@/lib/voting-transaction-limits";
import { profilePhotoSource } from "@/lib/profile-photo";
import { z } from "zod";
import { lockOperationalClub } from "@/lib/club-suspension";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { interviewCapabilities } from "@/lib/interview-access";
import { hasPermission } from "@/lib/permissions";
import { votingDisplaySchema, readVotingDisplay } from "@/lib/voting-presentation";
import { loadVotingRoomForSlide, roomAuthority } from "@/utils/voting-room";
import { VotingPresentationChanged } from "@/lib/voting-room";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { assertNotRecused } from "@/lib/recusal";
import { displayConfigSchema, readDisplayConfig, projectApplicantDisplay, reviewerLabel } from "@/lib/applicant-display";
import { normalizeProfileFieldVisibility } from "@/lib/profile-field-visibility";
import { boundedParse } from "@/lib/bounded-input";
const scope = z.object({ clubId: z.string().uuid(), applicationId: z.string().uuid(), sessionId: z.string().uuid().optional(), previewConfig: votingDisplaySchema.optional() });
// refuseRecused: Pros/Cons feed voting, so a member who stepped out of this applicant can't read or write them.
// The live voting room's shared presentation (sessionId) keeps its own room rules.
// A reviewer never reads or writes review material about their own application, in any context.
async function authorized(tx: AppTransactionClient, input: z.infer<typeof scope>, membershipId: string, viewerUserId: string, refuseRecused = true) {
  const member = await tx.clubMember.findFirst({ where: { id: membershipId, clubId: input.clubId } });
  if (!hasPermission(member, "applications.review")) throw new Error("Review access required.");
  const app = await tx.application.findFirst({
    where: { id: input.applicationId, clubId: input.clubId, status: { not: "DRAFTING" } },
    // The club's profile field choice is read with the application, in the same snapshot.
    include: { club: { select: { profileFieldVisibility: true } }, round: true, student: { include: { studentProfile: { include: { experiences: true } } } }, evaluations: { omit: { notes: true, applicantQuestions: true } }, answers: { include: { question: true } }, bookings: { include: { slot: true } } },
  });
  if (!app || app.studentId === viewerUserId || (!app.round.anonymousReview && !hasPermission(member, "applicants.identify"))) throw new Error("Applicant unavailable for this reviewer.");
  if (refuseRecused) await assertNotRecused(tx, app.id, membershipId);
  return { app: { ...app, evaluations: app.evaluations.map(e => ({ ...e, notes: null, applicantQuestions: null })) }, member };
}
export async function getApplicantDisplay(input: z.infer<typeof scope>) {
  const data = boundedParse(scope, input);
  const { user, membership } = await requireClubPermission(data.clubId, ["applications.review"]);
  return prisma.$transaction(async tx => {
    let { app, member: reviewer } = await authorized(tx, data, membership.id, user.id, !data.sessionId);
    // Voting slides and setup previews never show a member their own application (as review keeps reviewers off it).
    if ((data.sessionId || data.previewConfig) && app.studentId === user.id) throw new Error("Applicant unavailable for this reviewer.");
    let config=readDisplayConfig(app.round.applicantDisplay);
    if(data.previewConfig){
      if(!hasPermission(reviewer,"decisions.manage"))throw Error("Voting setup permission required.");
      config=data.previewConfig;
    }
    if(data.sessionId){
      const voting = await tx.votingSession.findFirst({where:{id:data.sessionId,clubId:data.clubId},include:{participants:true,candidates:{where:{applicationId:app.id}}}});
      if(!voting || !voting.candidates.some(c=>c.applicationId===app.id) || (voting.mode!=="LIVE"&&!hasPermission(reviewer,"decisions.manage")&&!hasPermission(reviewer,"decisions.view")&&!(hasPermission(reviewer,"decisions.vote")&&voting.participants.some(p=>p.memberId===membership.id)))) throw Error("Voting presentation unavailable.");
      if(voting.mode === "LIVE") {
        const member=await authorizeClubTransaction(tx,data.clubId,user.id,["applications.review"],{readOnly:true});
        // The initial general-display lookup preceded the club lock. Reload its
        // privacy/field context under that lock before returning LIVE content.
        ({app,member:reviewer}=await authorized(tx,data,member.id,user.id,false));
        const {s,round}=await loadVotingRoomForSlide(tx,data.clubId,voting.id,app.id);
        const role=roomAuthority(s,member,round.anonymousReview);
        if(app.roundId!==s.roundId||app.recruitmentCycleId!==s.cycleId)throw Error("Voting presentation changed. Reload the page to continue.");
        if(!role.leader&&s.activeApplicationId!==app.id)throw new VotingPresentationChanged();
      }
      config=readVotingDisplay(voting.displayConfig);
    }
    const observations = app.round.anonymousReview ? [] : await tx.applicantObservation.findMany({ where: { applicationId: app.id, kind: {in:['PRO','CON']} }, include: { author: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    // Config selects content; it cannot grant closing-review rights. Only explicit
    // interview leadership may disclose submitted final feedback in this panel.
    // Owners/recruiters/voting participants gain no implicit private-evidence access.
    const feedback: { items: string[]; withheld: boolean } = { items: [], withheld: true };
    if (config.fields.includes("feedback") && !app.round.anonymousReview && app.studentId !== user.id
      && hasPermission(reviewer, "applicants.identify") && interviewCapabilities(reviewer).readClosing) {
      const finals = await tx.evaluation.findMany({
        where: { applicationId: app.id, submittedAt: { not: null } },
        select: { id: true, round: true, interviewerId: true, notes: true,
          stableRound: { select: { clubId: true, anonymousReview: true } },
          interviewRecords: { select: { anonymousReview: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      feedback.withheld = app.evaluations.some(e => !e.submittedAt);
      for (const final of finals) {
        if (!final.stableRound || final.stableRound.clubId !== data.clubId || final.stableRound.anonymousReview
          || final.interviewRecords.some(record => record.anonymousReview)) {
          feedback.withheld = true;
        } else if (final.notes) feedback.items.push(`${final.round} · ${reviewerLabel(app.evaluations)(final.interviewerId)}\n${final.notes}`);
      }
      // Imported interview results (actions/score-import.ts) carry their notes here too, for the same viewers,
      // from identified rounds of this club only, labelled imported.
      const imported = await tx.importedScore.findMany({ where: { clubId: data.clubId, applicationId: app.id, kind: "INTERVIEW", round: { clubId: data.clubId, anonymousReview: false } },
        select: { reviewerName: true, finalThoughts: true, notes: true, round: { select: { name: true } } }, orderBy: [{ importedAt: "asc" }, { id: "asc" }] });
      for (const r of imported) {
        const text = [r.finalThoughts, r.notes].filter(t => t?.trim()).join("\n\n");
        if (text) feedback.items.push(`${r.round.name} · ${r.reviewerName} (imported)\n${text}`);
      }
    }
    const display = projectApplicantDisplay(app, app.round, config, observations.map(o => ({
      id: o.id, kind: o.kind, body: o.body, author: o.author.studentProfile ? `${o.author.studentProfile.firstName} ${o.author.studentProfile.lastName}` : "Club reviewer", own: o.authorId === user.id, createdAt: o.createdAt.toISOString(), updatedAt: o.updatedAt.toISOString(),
    })), feedback, normalizeProfileFieldVisibility(app.club?.profileFieldVisibility));
    return { ...display, photo: display.photo ? profilePhotoSource(app.student.studentProfile?.headshotUrl, { clubId: data.clubId, applicationId: data.applicationId, ...(data.sessionId ? { sessionId: data.sessionId } : data.previewConfig ? { mode: "preview" as const } : {}) }) ?? null : null };
  }, { isolationLevel: "RepeatableRead", ...(data.sessionId ? votingReadLimits : reviewTransactionLimits) });
}
export async function saveApplicantObservation(input: unknown) {
  const data = boundedParse(scope.extend({ id: z.string().uuid().optional(), kind: z.enum(["PRO", "CON"]), body: z.string().trim().min(1).max(3000) }).strict(), input);
  const { user, membership } = await requireClubPermission(data.clubId, ["applications.review"]);
  return prisma.$transaction(async tx => {
    await lockOperationalClub(tx, data.clubId);
    await tx.$queryRaw`SELECT id FROM "Application" WHERE id=${data.applicationId} FOR UPDATE`;
    const { app } = await authorized(tx, data, membership.id, user.id);
    // Free text can identify an applicant. Preserve existing observations without exposing them anonymously.
    if (app.round.anonymousReview) throw new Error("Pros and Cons are withheld during anonymous review.");
    if (data.id) {
      const changed = await tx.applicantObservation.updateMany({ where: { id: data.id, applicationId: app.id, authorId: user.id, kind:{in:['PRO','CON']} }, data: { body: data.body, kind: data.kind } });
      if (changed.count !== 1) throw new Error("Only the author can edit this observation.");
    } else {
      await tx.applicantObservation.create({ data: { applicationId: app.id, authorId: user.id, kind: data.kind, body: data.body, anonymousReview: false } });
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: app.id, action: data.id ? "applicant.observation.update" : "applicant.observation.create" } });
    return { success: true };
  });
}
export async function deleteApplicantObservation(input: unknown) {
  const data = boundedParse(scope.extend({ id: z.string().uuid() }).strict(), input);
  const { user, membership } = await requireClubPermission(data.clubId, ["applications.review"]);
  return prisma.$transaction(async tx => {
    await lockOperationalClub(tx, data.clubId);
    await tx.$queryRaw`SELECT id FROM "Application" WHERE id=${data.applicationId} FOR UPDATE`;
    const { app } = await authorized(tx, data, membership.id, user.id);
    if (app.round.anonymousReview) throw new Error("Pros and Cons are withheld during anonymous review.");
    const removed = await tx.applicantObservation.deleteMany({ where: { id: data.id, applicationId: app.id, authorId: user.id, kind:{in:['PRO','CON']} } });
    if (removed.count !== 1) throw new Error("Only the author can delete this observation.");
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: app.id, action: "applicant.observation.delete" } });
    return { success: true };
  });
}
export async function getApplicantDisplayConfiguration(clubId: string, roundId: string) {
  z.string().uuid().parse(roundId);
  await requireClubPermission(clubId, ["interviews.manage"]);
  const round = await prisma.pipelineRound.findFirst({ where: { id: roundId, clubId } });
  if (!round) throw new Error("Round unavailable.");
  return { config: readDisplayConfig(round.applicantDisplay), version: round.displayVersion };
}
export async function saveApplicantDisplayConfiguration(input: unknown) {
  const data = boundedParse(z.object({ clubId: z.string().uuid(), roundId: z.string().uuid(), version: z.number().int().min(0), config: displayConfigSchema }).strict(), input);
  const { user } = await requireClubPermission(data.clubId, ["interviews.manage"]);
  return prisma.$transaction(async tx => {
    // Re-check the live grant inside the write: access removed after the pre-check stops the save.
    await authorizeClubTransaction(tx, data.clubId, user.id, ["interviews.manage"]);
    await lockOperationalClub(tx, data.clubId);
    const changed = await tx.pipelineRound.updateMany({ where: { id: data.roundId, clubId: data.clubId, displayVersion: data.version }, data: { applicantDisplay: data.config, displayVersion: { increment: 1 } } });
    if (changed.count !== 1) throw new Error("Configuration changed or round unavailable. Reload before saving.");
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.roundId, action: "applicant.display.configure" } });
    return { config: data.config, version: data.version + 1 };
  });
}
