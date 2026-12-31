import { z } from "zod";
import type { InterviewDraft, KitQuestion } from "@/lib/interview-kits";

export const submittedQuestionsSchema = z.array(z.object({ id: z.string().uuid(), prompt: z.string().max(3000), notes: z.string().max(10000), offScript: z.boolean() }).strict()).max(80);
/** Deliberate publication at submission; never derive this from a legacy private draft on read. */
export function snapshotSubmittedQuestions(questions: KitQuestion[], draft: InterviewDraft) {
  const completed = new Set(draft.completedQuestionIds || []);
  return submittedQuestionsSchema.parse([
    ...questions.filter(q => completed.has(q.id) || draft.questionNotes.some(n => n.questionId === q.id)).map(q => ({ id: q.id, prompt: q.prompt, notes: draft.questionNotes.find(n => n.questionId === q.id)?.notes || "", offScript: false })),
    ...draft.additionalQuestions.map(q => ({ id: q.id, prompt: q.question, notes: q.notes, offScript: !q.bankQuestion })),
  ]);
}
export type RoundScoreSummary = { average: number | null; submitted: number; required: number; provisional: boolean; imported?: number };
/** A score a leader imported from a sheet (lib/imported-scores.ts), already converted to /10. `reviewerMemberId` is
 * the club member it was matched to, if any. */
export type ImportedRoundScore = { id: string; score: number; reviewerMemberId?: string | null };
/**
 * The round average. Imported scores (owner decision, Dec 29) count in the average and in `submitted`, and
 * are counted again in `imported` so every label can say so. They never fill or excuse a panel seat:
 * `required` and `provisional` come from members' own reviews only. One person counts once: an imported score
 * steps aside when the member it was matched to has submitted their own review, whichever came first.
 * `reviews` may already hold imported rows flagged `imported` (the voting reads mix them in); they count the same way.
 */
export function submittedScoreSummary(reviews: { interviewerId: string; score: number; submittedAt: Date | string | null; imported?: boolean }[], assignedIds: string[], imported: readonly ImportedRoundScore[] = []): RoundScoreSummary {
  const submitted = new Map<string, number>(), reviewed = new Set<string>(), flagged = new Set<string>();
  for (const r of reviews) {
    if (r.submittedAt && !r.imported) reviewed.add(r.interviewerId);
    if (!r.submittedAt || !Number.isFinite(r.score) || r.score < 1 || r.score > 10 || submitted.has(r.interviewerId)) continue;
    submitted.set(r.interviewerId, r.score);
    if (r.imported) flagged.add(r.interviewerId);
  }
  const required = new Set([...assignedIds, ...[...submitted.keys()].filter(id => !flagged.has(id))]).size;
  const own = submitted.size - flagged.size;
  // Imported keys can't collide with member IDs. Same 1–10 rule as a submitted review.
  for (const r of withoutOwnReview(imported, reviewed)) if (Number.isFinite(r.score) && r.score >= 1 && r.score <= 10 && !submitted.has(`imported:${r.id}`)) submitted.set(`imported:${r.id}`, r.score);
  // Keep the existing contributor/validation rules, but sum in stable member
  // order so a different SQL plan cannot change floating-point rounding.
  const ordered = [...submitted].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const summary: RoundScoreSummary = { average: submitted.size ? ordered.reduce((sum, [, score]) => sum + score, 0) / submitted.size : null, submitted: submitted.size, required, provisional: assignedIds.some(id => !submitted.has(id)) };
  if (submitted.size > own) summary.imported = submitted.size - own;
  return summary;
}
/** The imported scores that still count: not those whose matched member submitted their own review of the same
 * applicant in the same round (`reviewed`, member IDs). */
export function withoutOwnReview<T extends { reviewerMemberId?: string | null }>(imported: readonly T[], reviewed: ReadonlySet<string>): T[] {
  return imported.filter(r => !r.reviewerMemberId || !reviewed.has(r.reviewerMemberId));
}
/** Averages display to one decimal; the stored/calculated value keeps full precision. No qualifying score is "Not scored", never 0. */
export function formatAverage(score: number | null) { return score === null ? "Not scored" : new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(score); }
/** An individual submitted 1–10 score exactly as submitted (half-point steps, e.g. "9", "8.5"; legacy precision kept), never rounded. */
export function formatScore(score: number | null) { return score === null ? "Not scored" : new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(score); }
/** The count behind an average: scored, submitted evaluations only, saying how many were imported from a sheet. */
export function scoredEvaluationsLabel(count: number, imported = 0) { return `${count} scored evaluation${count === 1 ? "" : "s"}${imported ? `, ${imported} imported` : ""}`; }
/** "1/2 reviews, 1 imported": members' own reviews against those expected, then any imported scores. */
export function reviewProgressLabel(score: { submitted: number; required: number; imported?: number }) {
  return `${score.submitted - (score.imported ?? 0)}/${score.required} reviews${score.imported ? `, ${score.imported} imported` : ""}`;
}
/** The one rule for reading a round's score summary (detail and list): your own submitted
 * review always counts; otherwise leadership may read, except while also on this
 * applicant's current-round panel (independent scoring). */
export function canReadRoundScore(v: { readClosing: boolean; currentRound: boolean; assigned: boolean; ownSubmitted: boolean }) {
  return v.ownSubmitted || (v.readClosing && !(v.currentRound && v.assigned));
}
/** What a list row may carry: the average and its count, never per-reviewer scores. */
export type ListRoundScore = { average: number | null; submitted: number; imported?: number };
/** Compact row label phrased like the detail: "8.5 / 10", the count only when several or any imported. Null when not scored. */
export function compactRoundScore(score: ListRoundScore | null | undefined) {
  if (!score || score.average === null) return null;
  return `${formatAverage(score.average)} / 10${score.submitted > 1 || score.imported ? ` · ${scoredEvaluationsLabel(score.submitted, score.imported)}` : ""}`;
}
