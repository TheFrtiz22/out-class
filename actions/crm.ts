"use server";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { readPipelinePage } from "@/lib/pipeline-page-read";
import { pipelineSummarySelect, pipelineSummaryProjection } from "@/lib/pipeline-summary";
import { pipelineDetailInclude, pipelineDetailProjection, pipelineRowInclude, pipelineRowProjection, pipelineRowSource } from "@/lib/pipeline-detail";
import { reviewTransactionLimits } from "@/lib/review-transaction-limits";
import { offerPhoneEligible, sentDecisionIds } from "@/lib/offer-phone";
import { rankedReviewSelect, rankedReviewProjection } from "@/lib/ranked-review-read";
import { loadPriorApplications, mayShowPriorApplications, mayShowPriorOutcome, type PriorApplication } from "@/lib/prior-applications";
import { readPipelineSelection } from "@/lib/pipeline-selection-read";
import { boundedParse } from "@/lib/bounded-input";
import { pipelinePageQuery, pipelineSelectionKey, type PipelinePageQuery } from "@/lib/pipeline-page";
import {decisionPublicationGuard} from "@/lib/decision-publication-guard";
import { clubWriteTransaction } from "@/utils/club-write-transaction";
import { publishRecruitmentDecision } from "@/utils/recruitment-offers";
import { assertRecruitmentRoundMove, statusAfterRoundMove } from "@/lib/recruitment-lifecycle";
import { genderValues } from "@/lib/student-profile";
import { genderVisibility } from "@/lib/recruitment-profile";
import { normalizeProfileFieldVisibility, restrictApplicationProfile, type ProfileFieldVisibility } from "@/lib/profile-field-visibility";
import { normalizeReviewRubric } from "@/lib/review-rubric";

import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { assertMayDecideApplicant, isRecused } from "@/lib/recusal";
import { applicationReviewVisibility } from "@/lib/application-review-visibility";
import { visibleQuestionIds } from "@/lib/student-applications";

import { testRequirements } from "@/lib/test-scores";
import {
  anonymousApplication,
  identifiedApplication,
  validateAnonymousText,
} from "@/lib/anonymous-review";
import { hasPermission } from "@/lib/permissions";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { ActionError, actionResult } from "@/lib/action-result";

const pipelineFilter = z.object({ applicationId: z.string().uuid().optional(), roundId: z.string().uuid().optional(), gender: z.enum(genderValues).optional(), genderCounts: z.boolean().optional() }).strict();
export async function getClubPipeline(clubId: string, input: z.infer<typeof pipelineFilter> = {}) {
  return (await readClubPipeline(clubId, input)).pipeline;
}

/** Same live authority and privacy projection; detail collections are read only on opening. */
export async function getClubPipelineList(clubId: string, input: z.infer<typeof pipelineFilter> = {}) {
  return (await readClubPipelineSummaries(clubId, input)).pipeline;
}

export async function getClubPipelinePage(clubId: string, input: PipelinePageQuery = {}) {
  const query = boundedParse(pipelinePageQuery, input);
  const { pipeline } = await readPipeline(clubId, { roundId: query.gender || query.genderCounts ? query.roundId : undefined, gender: query.gender, genderCounts: query.genderCounts }, async (tx, where, membership, rounds, roundPrivacy, profileFields) => {
    // Scope binding only. Both ranking and bounded hydration share this fresh
    // guarded Repeatable Read snapshot; the cursor never grants authority.
    const scope = createHash("sha256").update(JSON.stringify([clubId, membership, rounds, [...roundPrivacy], pipelineSelectionKey(query)])).digest("hex");
    return readPipelinePage(tx, where, membership, rounds, query, scope, ids => loadPipelineRows(tx, { ...where, id: { in: ids } }, membership, profileFields), roundPrivacy, profileFields);
  });
  return { ...pipeline.applications, rounds: pipeline.rounds, genderCounts: pipeline.genderCounts, profileFields: pipeline.profileFields, rubric: pipeline.rubric };
}

/**
 * Ranked review rows for one round: the same live authority, round scoping and
 * identity/score projection as getClubPipeline, but only the fields the ranked
 * list renders. Decided applicants are included, as in the full read.
 */
export async function getRankedReviewRound(clubId: string, roundId: string) {
  z.string().uuid().parse(roundId);
  const { pipeline } = await readPipeline(clubId, { roundId }, async (tx, where, membership, _rounds, _privacy, profileFields) => {
    const applications = await tx.application.findMany({ where, select: rankedReviewSelect });
    return applications.map(app => restrictApplicationProfile(rankedReviewProjection(app, membership), profileFields));
  });
  return { applications: pipeline.applications };
}

/** Explicit whole-selection read for the review queue, board counts and voting, without identities. */
export async function getClubPipelineSelection(clubId: string, input: PipelinePageQuery = {}) {
  const query = boundedParse(pipelinePageQuery.omit({ cursor: true }), input);
  const { pipeline } = await readPipeline(clubId, { roundId: query.roundId, gender: query.gender, genderCounts: false },
    (tx, where, membership, rounds, roundPrivacy, profileFields) => readPipelineSelection(tx, where, membership, query, rounds, roundPrivacy, profileFields));
  return pipeline.applications;
}

async function loadPipelineDetails(tx: AppTransactionClient, where: Prisma.ApplicationWhereInput, membership: PipelineMembership, profileFields: ProfileFieldVisibility) {
  return projectPipelineDetails(tx, await tx.application.findMany({ where, include: pipelineDetailInclude }), membership, profileFields);
}

/** The rows of one Applicants page: the detail projection without written content (essays, bio, experience,
 * appointments), which the list never shows. The review reads that per applicant, on opening. */
async function loadPipelineRows(tx: AppTransactionClient, where: Prisma.ApplicationWhereInput, membership: PipelineMembership, profileFields: ProfileFieldVisibility) {
  const applications = await tx.application.findMany({ where, include: pipelineRowInclude });
  return (await projectPipelineDetails(tx, applications.map(pipelineRowSource), membership, profileFields)).map(pipelineRowProjection);
}

async function projectPipelineDetails(tx: AppTransactionClient, applications: Prisma.ApplicationGetPayload<{ include: typeof pipelineDetailInclude }>[], membership: PipelineMembership, profileFields: ProfileFieldVisibility) {
  // A member who stepped out of an applicant cannot evaluate them; the server also refuses.
  // They also stop seeing other reviewers' scores, answers and history; the row and marker stay.
  const recused = new Set((applications.length ? await tx.applicantRecusal.findMany({ where: { memberId: membership.id, liftedAt: null, applicationId: { in: applications.map(app => app.id) } }, select: { applicationId: true } }) : []).map(r => r.applicationId));
  // History links two applications: one batched read, only for rows the viewer may see it on.
  const clubId = applications[0]?.clubId;
  const withHistory = applications.filter(raw => raw.clubId === clubId && mayShowPriorApplications(membership, raw, recused.has(raw.id)));
  const prior = clubId && withHistory.length ? await loadPriorApplications(tx, clubId, withHistory, { outcome: mayShowPriorOutcome(membership) }) : new Map<string, PriorApplication[]>();
  // Offer calls: only an acceptance that was sent carries the number, so the send is read in this same snapshot.
  const sent = clubId ? await sentDecisionIds(tx, clubId, applications.filter(raw => offerPhoneEligible(raw, membership, { identified: !raw.round.anonymousReview, recused: recused.has(raw.id) }))) : new Set<string>();
  return applications.map(raw => {
    // The club's profile field choice is applied on the server: hidden values never leave it.
    const projected = restrictApplicationProfile(pipelineDetailProjection(raw, membership, prior.get(raw.id) ?? [], { sent: sent.has(raw.id), recused: recused.has(raw.id) }), profileFields);
    return recused.has(raw.id) ? { ...projected, evaluations: [], answers: [], roundScore: null, priorApplications: [], offerPhone: null, canEvaluate: false, recused: true } : projected;
  });
}

async function readClubPipeline(clubId: string, input: z.infer<typeof pipelineFilter>) {
  return readPipeline(clubId, input, (tx, where, membership, _rounds, _privacy, profileFields) => loadPipelineDetails(tx, where, membership, profileFields));
}

async function readClubPipelineSummaries(clubId: string, input: z.infer<typeof pipelineFilter>) {
  return readPipeline(clubId, input, async (tx, where, membership, _rounds, _privacy, profileFields) => {
    const applications = await tx.application.findMany({ where, select: pipelineSummarySelect });
    return applications.map(app => restrictApplicationProfile(pipelineSummaryProjection(app, membership), profileFields));
  });
}

type PipelineMembership = Awaited<ReturnType<typeof requireClubPermission>>["membership"];
async function readPipeline<T>(clubId: string, input: z.infer<typeof pipelineFilter>,
  load: (tx: AppTransactionClient, where: Prisma.ApplicationWhereInput, membership: PipelineMembership, rounds: { id: string; name: string; order: number; type: string; anonymousReview: boolean; genderVisible: boolean }[], roundPrivacy: ReadonlyMap<string, boolean>, profileFields: ProfileFieldVisibility) => Promise<T>) {
  const filter = pipelineFilter.parse(input);
  // Only members can view the pipeline
  const { membership } = await requireClubPermission(clubId, [], { allowSuspendedRead: true });
  if (
    !hasPermission(membership, "applicants.identify") &&
    !hasPermission(membership, "applications.review")
  )
    throw new ActionError("Applicant access denied.");

  const started = Date.now();
  let transactionStarted: number | null = null;
  let phase = "acquire";
  try { return await prisma.$transaction(async tx => {
    transactionStarted = Date.now();
    phase = "rounds";
    const allRounds = await tx.pipelineRound.findMany({
      where: { clubId },
      orderBy: { order: "asc" },
      select: { id: true, name: true, order: true, type: true, anonymousReview: true, applicantDisplay: true, archivedAt: true, club: { select: { profileFieldVisibility: true, reviewRubric: true } } },
    });
    const rounds = allRounds.filter(r => r.archivedAt == null);
    // The club's profile field choice rides on the same snapshot read (no extra round trip).
    // A club without rounds has no applicants, so its defaults are never observable.
    const profileFields = normalizeProfileFieldVisibility(allRounds[0]?.club?.profileFieldVisibility);
    // Grading categories ride on the same read; NULL means the single Overall /10 score.
    const rubric = normalizeReviewRubric(allRounds[0]?.club?.reviewRubric);
    const selectedRound = rounds.find(r => r.id === filter.roundId);
    if (filter.gender || filter.genderCounts) {
      if (!selectedRound || !genderVisibility(selectedRound.applicantDisplay) || !hasPermission(membership, "applications.review")) throw new ActionError("Gender visibility must be explicitly enabled for this round.");
      if (!selectedRound.anonymousReview && !hasPermission(membership, "applicants.identify")) throw new ActionError("Applicant access denied.");
    }
    const where = { clubId, ...(filter.applicationId ? { id: filter.applicationId } : {}), status: { not: "DRAFTING" as const }, ...(filter.roundId ? { roundId: filter.roundId } : {}), ...(hasPermission(membership, "applicants.identify") ? {} : { round: { anonymousReview: true } }) };
    phase = "applications";
    const applicationWhere = {
      ...where,
      ...(filter.gender ? { student: { studentProfile: { gender: filter.gender } } } : {}),
    };
    const projectedRounds = rounds.map(r => ({ id: r.id, name: r.name, order: r.order, type: r.type, anonymousReview: r.anonymousReview, genderVisible: hasPermission(membership, "applications.review") && genderVisibility(r.applicantDisplay) }));
    const applications = await load(tx, applicationWhere, membership, projectedRounds, new Map(allRounds.map(r => [r.id, r.anonymousReview])), profileFields);
    phase = "counts";
    const counts = filter.genderCounts ? await tx.application.groupBy({ by: ["studentId"], where }) : [];
    const profiles = filter.genderCounts ? await tx.studentProfile.groupBy({ by: ["gender"], where: { userId: { in: counts.map(c => c.studentId) } }, _count: true }) : [];

    phase = "projection-or-commit";
    const pipeline = {
      rounds: projectedRounds,
      genderCounts: filter.genderCounts ? genderValues.map(gender => ({ gender, count: profiles.find(p => p.gender === gender)?._count ?? 0 })) : null,
      applications,
      profileFields,
      rubric,
    };
    return { pipeline, membership };
  }, { isolationLevel: "RepeatableRead", ...reviewTransactionLimits });
  } catch (error) {
    // Never serialize the exception, query, identifiers, or applicant content.
    const rawCode = error && typeof error === "object" && "code" in error ? error.code : null;
    const code = typeof rawCode === "string" && ["P2024", "P2028", "P2034"].includes(rawCode) ? rawCode : "other";
    console.error("recruitment.pipeline.read.failure", { code, phase, elapsedMs: Date.now() - started,
      acquisitionMs: transactionStarted === null ? null : transactionStarted - started,
      transactionMs: transactionStarted === null ? null : Date.now() - transactionStarted });
    throw error;
  }
}

const moveApplicantSchema = z.object({
  clubId: z.string().uuid(),
  applicationId: z.string().uuid(),
  newRoundId: z.string().uuid(),
  expectedRoundId: z.string().uuid().optional(),
});

async function moveApplicantRoundCommand(
  data: z.infer<typeof moveApplicantSchema>,
) {
  const parsed = moveApplicantSchema.parse(data);

  // Recruitment access and identified-applicant access are independently required.
  const { user } = await requireClubPermission(parsed.clubId, [
    "recruitment.manage",
    "applicants.identify",
  ]);

  const application = await prisma.$transaction(async (tx) => {
    // Serialize progression with pipeline reordering/archive.
    const member = await authorizeClubTransaction(tx, parsed.clubId, user.id, ["recruitment.manage", "applicants.identify"]);
    const round = await tx.pipelineRound.findFirst({
      where: { id: parsed.newRoundId, clubId: parsed.clubId, archivedAt: null },
    });
    if (!round) throw new ActionError("Round is not available for this club.");
    const current = await tx.application.findFirst({ where: { id: parsed.applicationId, clubId: parsed.clubId } });
    if (!current) throw new ActionError("Application unavailable.");
    await assertMayDecideApplicant(tx, current, { userId: user.id, memberId: member.id });
    assertRecruitmentRoundMove(current.status);
    const result = await tx.application.updateMany({
      where: {
        id: parsed.applicationId,
        clubId: parsed.clubId,
        // The new status is derived from this one, so the move applies only to the state it was computed from.
        status: current.status,
        ...(parsed.expectedRoundId ? { roundId: parsed.expectedRoundId } : {}),
      },
      data: { roundId: parsed.newRoundId, status: statusAfterRoundMove(current.status, round.type) },
    });
    if (result.count !== 1)
      throw new ActionError("Application changed or is not available for this club. Reload the page and try again.");
    const updated = await tx.application.findFirst({
      where: { id: parsed.applicationId, clubId: parsed.clubId },
      include: { round: true },
    });

    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.round.move",
        targetId: parsed.applicationId,
        clubId: parsed.clubId,
        details: parsed,
      },
    });
    return updated?.round.anonymousReview
      ? { ...updated, studentId: `anonymous-${updated.id}`, submittedAt: null }
      : updated;
  });

  revalidatePath("/", "layout");
  revalidatePath(`/club-manager`);

  return { success: true, application };
}

const statusUpdateSchema = z.object({
  clubId: z.string().uuid(),
  applicationId: z.string().uuid(),
  status: z.enum([
    "IN_REVIEW",
    "INTERVIEWING",
    "ACCEPTED",
    "REJECTED",
    "WAITLISTED",
  ]),
  expectedStatus: z
    .enum([
      "SUBMITTED",
      "IN_REVIEW",
      "INTERVIEWING",
      "ACCEPTED",
      "REJECTED",
      "WAITLISTED",
    ])
    .optional(),
});

async function setApplicationStatusCommand(
  data: z.infer<typeof statusUpdateSchema>,
) {
  const parsed = statusUpdateSchema.parse(data);

  // Final decision capability is independent of a legacy club title.
  const { user } = await requireClubPermission(parsed.clubId, [
    "decisions.manage",
    "applicants.identify",
  ]);

  const application = await clubWriteTransaction(async (tx) => {
    const member = await authorizeClubTransaction(tx, parsed.clubId, user.id, ["decisions.manage", "applicants.identify"]);
    const target = await tx.application.findFirst({ where: { id: parsed.applicationId, clubId: parsed.clubId }, select: { id: true, studentId: true } });
    if (!target) throw new ActionError("Application changed or is not available for this club. Reload the page and try again.");
    await assertMayDecideApplicant(tx, target, { userId: user.id, memberId: member.id });
    const decision = await publishRecruitmentDecision(tx, parsed, user.id);
    const updated = await tx.application.findFirst({
      where: { id: parsed.applicationId, clubId: parsed.clubId },
      include: { round: true },
    });

    if (decision.previousStatus !== parsed.status) await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.decision.update",
        targetId: parsed.applicationId,
        clubId: parsed.clubId,
        details: parsed,
      },
    });
    return updated?.round.anonymousReview
      ? { ...updated, studentId: `anonymous-${updated.id}`, submittedAt: null }
      : updated;
  });

  revalidatePath("/", "layout");
  revalidatePath(`/club-manager`);

  return { success: true, application };
}

async function revealApplicantIdentityCommand(
  clubId: string,
  applicationId: string,
  reason: string,
) {
  z.string().uuid().parse(applicationId);
  const justification = z.string().trim().min(10).max(1000).parse(reason);
  const { user } = await requireClubPermission(clubId, ["applicants.identify"], { allowSuspendedRead: true });
  return prisma.$transaction(async (tx) => {
    const membership = await authorizeClubTransaction(tx, clubId, user.id, ["applicants.identify"], { allowSuspendedRead: true });
    const application = await tx.application.findFirst({
      where: { id: applicationId, clubId, status: { not: "DRAFTING" } },
      include: {
        club: { select: { profileFieldVisibility: true } },
        round: true,
        student: {
          include: { studentProfile: { include: { experiences: true } } },
        },
        evaluations: { omit: { notes: true, applicantQuestions: true } },
        interviewAssignments: { where: { revokedAt: null }, include: { member: true } },
        // Question order matters: a follow-up is visible only after its parent is (visibleQuestionIds).
        answers: { include: { question: true }, orderBy: [{ question: { order: "asc" } }, { id: "asc" }] },
        bookings: { include: { slot: true } },
      },
    });
    if (!application) throw new ActionError("Application unavailable.");
    const { club, interviewAssignments: _assignments, ...identified } = application;
    // A reveal shows who the applicant is. Review data follows the canonical detail read (lib/pipeline-detail.ts):
    // only the evaluations this member may see, only visible answers, and nothing once they stepped out.
    const recused = await isRecused(tx, application.id, membership.id);
    const visibleQuestions = visibleQuestionIds(application.answers.flatMap(a => a.question ? [a.question] : []), application.answers);
    const revealed = { ...identified,
      evaluations: recused ? [] : applicationReviewVisibility(application, membership).evaluations,
      answers: recused ? [] : application.answers.filter(a => !a.question || visibleQuestions.has(a.questionId)) };
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "applicant.identity.reveal",
        targetId: applicationId,
        clubId,
        reason: justification,
      },
    });
    // Revealing identity does not bypass the club's profile field choice.
    return restrictApplicationProfile(identifiedApplication({ ...revealed, evaluations: revealed.evaluations.map(e => ({ ...e, notes: null, applicantQuestions: null })) }, hasPermission(membership, "applications.review") && genderVisibility(revealed.round?.applicantDisplay)), normalizeProfileFieldVisibility(club?.profileFieldVisibility));
  });
}
async function setRoundAnonymousReviewCommand(
  clubId: string,
  roundId: string,
  enabled: boolean,
) {
  z.string().uuid().parse(roundId);
  z.boolean().parse(enabled);
  const { user } = await requireClubPermission(clubId, [
    "recruitment.manage",
    "applicants.identify",
  ]);
  return prisma.$transaction(async (tx) => {
    await authorizeClubTransaction(tx, clubId, user.id, ["recruitment.manage", "applicants.identify"]);
    const result = await tx.pipelineRound.updateMany({
      where: { id: roundId, clubId, archivedAt: null },
      data: { anonymousReview: enabled },
    });
    if (result.count !== 1) throw new ActionError("Round unavailable.");
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "round.anonymous-review.change",
        targetId: roundId,
        clubId,
        details: { enabled },
      },
    });
    revalidatePath("/", "layout");
    return { success: true };
  });
}

export async function setClubTestRequirement(
  clubId: string,
  requirement: string,
) {
  const value = z.enum(testRequirements).parse(requirement);
  const { user } = await requireClubPermission(clubId, ["recruitment.manage"]);
  const result = await prisma.$transaction(async (tx) => {
    await authorizeClubTransaction(tx, clubId, user.id, ["recruitment.manage"]);
    await tx.club.update({
      where: { id: clubId },
      data: { testRequirement: value },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.test-requirement.change",
        targetId: clubId,
        clubId,
        details: { requirement: value },
      },
    });
    revalidatePath("/", "layout");
    return { success: true };
  });
  // The requirement is on the club's page and its Explore card (shared caches), refreshed after commit.
  revalidatePublicClub(clubId, { directory: true });
  return result;
}

async function saveAnonymousReviewContentCommand(
  clubId: string,
  applicationId: string,
  content: string,
  confirmed: boolean,
) {
  const text = z.string().trim().max(20000).parse(content);
  z.literal(true).parse(confirmed);
  const { user } = await requireClubPermission(clubId, [
    "recruitment.manage",
    "applicants.identify",
  ]);
  return prisma.$transaction(async (tx) => {
    await authorizeClubTransaction(tx, clubId, user.id, ["recruitment.manage", "applicants.identify"]);
    const application = await tx.application.findFirst({
      where: { id: applicationId, clubId, status: { not: "DRAFTING" } },
      include: {
        student: {
          select: {
            email: true,
            studentProfile: {
              select: { firstName: true, lastName: true, computingId: true },
            },
          },
        },
      },
    });
    if (!application) throw new ActionError("Application unavailable.");
    if (
      !(await tx.auditLog.findFirst({
        where: {
          actorId: user.id,
          targetId: applicationId,
          clubId,
          action: "applicant.identity.reveal",
        },
      }))
    )
      throw new ActionError(
        "Explicitly reveal this applicant before preparing anonymous content.",
      );
    validateAnonymousText(text, application.student);
    await tx.application.update({
      where: { id: application.id },
      data: { anonymousReviewText: text || null },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "applicant.anonymous-content.publish",
        targetId: applicationId,
        clubId,
        details: { cleared: !text },
      },
    });
    revalidatePath("/", "layout");
    return { success: true };
  });
}

export async function setApplicationStatus(...args: Parameters<typeof setApplicationStatusCommand>) {
  return actionResult(() => setApplicationStatusCommand(...args), "setApplicationStatus")
}

export async function moveApplicantRound(...args: Parameters<typeof moveApplicantRoundCommand>) {
  return actionResult(() => moveApplicantRoundCommand(...args), "moveApplicantRound")
}

export async function revealApplicantIdentity(...args: Parameters<typeof revealApplicantIdentityCommand>) {
  return actionResult(() => revealApplicantIdentityCommand(...args), "revealApplicantIdentity")
}

export async function setRoundAnonymousReview(...args: Parameters<typeof setRoundAnonymousReviewCommand>) {
  return actionResult(() => setRoundAnonymousReviewCommand(...args), "setRoundAnonymousReview")
}

export async function saveAnonymousReviewContent(...args: Parameters<typeof saveAnonymousReviewContentCommand>) {
  return actionResult(() => saveAnonymousReviewContentCommand(...args), "saveAnonymousReviewContent")
}
