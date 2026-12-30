import type { AppTransactionClient } from "@/utils/prisma";
import type { Prisma } from "@prisma/client";
import { withoutOwnReview } from "@/lib/interview-review-summary";

/** One imported score as interview leadership sees it: who gave it (the matched member, or the name as written),
 * the score as on the sheet, and for an interview result its notes. `superseded`: that member has since submitted
 * their own review of this round, so the imported score no longer counts. */
export type ImportedScoreEntry = {
  id: string; roundName: string; reviewer: string; matched: boolean; superseded: boolean
  score: number; originalScore: number; scale: number; importedAt: string
  finalThoughts?: string | null; applicantQuestions?: string | null; notes?: string | null
};

/** The caller has already authorized interview leadership for this applicant and picked the rounds in `where`.
 * `withNotes` is false wherever members' closing text is withheld too (anonymous review). */
export async function importedScoreEntries(tx: AppTransactionClient, scope: { clubId: string; applicationId: string }, where: Prisma.ImportedScoreWhereInput, withNotes: boolean): Promise<ImportedScoreEntry[]> {
  const rows = await tx.importedScore.findMany({ where: { ...where, clubId: scope.clubId, applicationId: scope.applicationId },
    select: { id: true, kind: true, roundId: true, score: true, originalScore: true, scale: true, reviewerName: true, reviewerMemberId: true, importedAt: true, finalThoughts: true, applicantQuestions: true, notes: true,
      round: { select: { name: true } },
      reviewerMember: { select: { clubId: true, user: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } } } },
    orderBy: [{ round: { order: "asc" } }, { importedAt: "asc" }, { id: "asc" }] });
  const matched = [...new Set(rows.flatMap(r => r.reviewerMemberId ? [r.reviewerMemberId] : []))];
  const own = matched.length ? await tx.evaluation.findMany({ where: { applicationId: scope.applicationId, interviewerId: { in: matched }, submittedAt: { not: null } }, select: { roundId: true, interviewerId: true } }) : [];
  return rows.map(r => {
    const p = r.reviewerMember?.clubId === scope.clubId ? r.reviewerMember.user.studentProfile : null;
    return { id: r.id, roundName: r.round.name, reviewer: p ? `${p.firstName} ${p.lastName}`.trim() : r.reviewerName, matched: !!p,
      superseded: !withoutOwnReview([r], new Set(own.filter(e => e.roundId === r.roundId).map(e => e.interviewerId))).length,
      score: r.score, originalScore: r.originalScore, scale: r.scale, importedAt: r.importedAt.toISOString(),
      ...(r.kind === "INTERVIEW" && withNotes ? { finalThoughts: r.finalThoughts, applicantQuestions: r.applicantQuestions, notes: r.notes } : {}) };
  });
}
