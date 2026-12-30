import type { Prisma } from "@prisma/client";
import type { ClubAccess } from "@/lib/permissions";
import { hasPermission } from "@/lib/permissions";
import { applicationReviewVisibility } from "@/lib/application-review-visibility";
import { anonymousApplication, identifiedApplication } from "@/lib/anonymous-review";
import { genderVisibility } from "@/lib/recruitment-profile";
import { decisionPublicationGuard } from "@/lib/decision-publication-guard";
import type { PriorApplication } from "@/lib/prior-applications";
import { visibleQuestionIds } from "@/lib/student-applications";
import { releasedOfferPhone } from "@/lib/offer-phone";

// Exactly the canonical CRM detail projection, hydrated only for visible IDs.
export const pipelineDetailInclude = {
  recruitmentOffer: { select: { status: true, expiresAt: true } },
  round: true,
  evaluations: { omit: { notes: true, applicantQuestions: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  interviewAssignments: { where: { revokedAt: null }, include: { member: true } },
  // Imported scores count in the round average (lib/application-review-visibility.ts). Only id, round, score
  // and the matched member (whose own review replaces it); none of it reaches the browser.
  importedScores: { select: { id: true, roundId: true, score: true, reviewerMemberId: true, round: { select: { anonymousReview: true } } } },
  student: { include: { studentProfile: { include: { experiences: { orderBy: { id: "asc" } } } } } },
  answers: { include: { question: true }, orderBy: [{ question: { order: "asc" } }, { id: "asc" }] },
  bookings: { include: { slot: true }, orderBy: [{ slot: { startTime: "asc" } }, { id: "asc" }] },
} satisfies Prisma.ApplicationInclude;
export function pipelineDetailProjection(raw: Prisma.ApplicationGetPayload<{ include: typeof pipelineDetailInclude }>, membership: ClubAccess & { id: string; userId: string }, priorApplications: readonly PriorApplication[] = [], release: { sent: boolean; recused: boolean } = { sent: false, recused: false }) {
        const { caps, ownSubmitted, assigned, roundScore, evaluations } = applicationReviewVisibility(raw, membership);
        const safe = { ...raw }; delete (safe as Partial<typeof raw>).interviewAssignments;
        // Imported scores reach the browser only through roundScore, under its visibility check.
        delete (safe as Partial<typeof raw>).importedScores;
        // Answers to follow-up questions the applicant can no longer see are not shown to reviewers.
        const visible = visibleQuestionIds(raw.answers.flatMap(a => a.question ? [a.question] : []), raw.answers);
        safe.answers = raw.answers.filter(a => !a.question || visible.has(a.questionId));
        const app = { ...safe, evaluations: evaluations.map(e => ({ ...e, notes: null, applicantQuestions: null })) };
        const anonymous = !hasPermission(membership, "applicants.identify") || app.round.anonymousReview;
        const projected = anonymous ? anonymousApplication(app, hasPermission(membership, "applications.review") && genderVisibility(app.round.applicantDisplay)) : identifiedApplication(app, hasPermission(membership, "applications.review") && genderVisibility(app.round.applicantDisplay), "crm");
        // How many imported scores the review screen can list (actions/interview-kits.ts getImportedScores): a count only.
        const importedScoreCount = roundScore && caps.readClosing ? (raw.importedScores ?? []).filter(r => r.roundId === raw.roundId || !raw.round.anonymousReview && !r.round.anonymousReview).length : 0;
        const canEvaluate = !ownSubmitted && raw.studentId !== membership.userId && (raw.round.anonymousReview ? hasPermission(membership, "applications.review") : caps.participate && assigned);
        // Defense in depth: the caller already filtered with mayShowPriorApplications.
        // Offer calls: withheld unless the caller confirmed the acceptance was sent (lib/offer-phone.ts).
        // The number is never part of the recruitment profile.
        const offerPhone = releasedOfferPhone(raw, raw.student.studentProfile?.phone, membership, { identified: !anonymous, ...release });
        return { ...projected, offerPhone, canEvaluate, priorApplications: anonymous || raw.studentId === membership.userId ? [] : [...priorApplications], publicationGuard:decisionPublicationGuard(raw), recruitmentOffer: raw.recruitmentOffer ?? null, roundScore, importedScoreCount };
}
