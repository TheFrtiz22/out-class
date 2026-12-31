import type { AppTransactionClient } from "@/utils/prisma";
import type { Prisma } from "@prisma/client";
import { linkedByName } from "@/lib/imported-scores";
import { withoutOwnReview } from "@/lib/interview-review-summary";
import { likelyMembers } from "@/lib/score-sheet";

/** One imported score as interview leadership sees it: who gave it (the matched member, or the name as written),
 * the score as on the sheet, and for an interview result its notes. `superseded`: that member has since submitted
 * their own review of this round, so the imported score no longer counts. `byName`: it steps aside because a member who
 * joined after the import has the name on it. `mayBe`: still counted, but the member named here joined after the import,
 * reviewed this applicant in the same round and could be who the sheet means; the leader decides. */
export type ImportedScoreEntry = {
  id: string; roundName: string; reviewer: string; matched: boolean; superseded: boolean
  score: number; originalScore: number; scale: number; importedAt: string
  byName?: true; mayBe?: string
  finalThoughts?: string | null; applicantQuestions?: string | null; notes?: string | null
};

/** The caller has already authorized interview leadership for this applicant and picked the rounds in `where`.
 * `withNotes` is false wherever members' closing text is withheld too (anonymous review). */
export async function importedScoreEntries(tx: AppTransactionClient, scope: { clubId: string; applicationId: string }, where: Prisma.ImportedScoreWhereInput, withNotes: boolean): Promise<ImportedScoreEntry[]> {
  const rows = await tx.importedScore.findMany({ where: { ...where, clubId: scope.clubId, applicationId: scope.applicationId },
    select: { id: true, kind: true, roundId: true, score: true, originalScore: true, scale: true, reviewerName: true, reviewerKey: true, reviewerMemberId: true, importedAt: true, finalThoughts: true, applicantQuestions: true, notes: true,
      round: { select: { name: true } },
      reviewerMember: { select: { clubId: true, user: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } } } },
    orderBy: [{ round: { order: "asc" } }, { importedAt: "asc" }, { id: "asc" }] });
  const matched = [...new Set(rows.flatMap(r => r.reviewerMemberId ? [r.reviewerMemberId] : []))];
  const own = matched.length ? await tx.evaluation.findMany({ where: { applicationId: scope.applicationId, interviewerId: { in: matched }, submittedAt: { not: null } }, select: { roundId: true, interviewerId: true } }) : [];
  const written = rows.filter(r => !r.reviewerMemberId);
  const late = written.length ? await tx.evaluation.findMany({ where: { applicationId: scope.applicationId, roundId: { in: [...new Set(written.map(r => r.roundId))] }, submittedAt: { not: null }, interviewer: { clubId: scope.clubId, joinedAt: { gt: written.map(r => r.importedAt).reduce((a, b) => a < b ? a : b) } } },
    select: { roundId: true, interviewer: { select: { id: true, joinedAt: true, user: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } } } }, orderBy: [{ submittedAt: "asc" }, { id: "asc" }] }) : [];
  return rows.map(r => {
    const p = r.reviewerMember?.clubId === scope.clubId ? r.reviewerMember.user.studentProfile : null;
    const joined = r.reviewerMemberId ? [] : late.filter(e => e.roundId === r.roundId && e.interviewer.joinedAt > r.importedAt)
      .map(({ interviewer: m }) => ({ memberId: m.id, first: m.user.studentProfile?.firstName ?? "", last: m.user.studentProfile?.lastName ?? "" }));
    const [mayBe] = likelyMembers(r.reviewerName, joined);
    return { id: r.id, roundName: r.round.name, reviewer: p ? `${p.firstName} ${p.lastName}`.trim() : r.reviewerName, matched: !!p,
      superseded: !withoutOwnReview([r], new Set(own.filter(e => e.roundId === r.roundId).map(e => e.interviewerId))).length,
      score: r.score, originalScore: r.originalScore, scale: r.scale, importedAt: r.importedAt.toISOString(),
      ...(linkedByName(r) ? { byName: true as const } : {}), ...(mayBe ? { mayBe: `${mayBe.first} ${mayBe.last}`.trim() } : {}),
      ...(r.kind === "INTERVIEW" && withNotes ? { finalThoughts: r.finalThoughts, applicantQuestions: r.applicantQuestions, notes: r.notes } : {}) };
  });
}
