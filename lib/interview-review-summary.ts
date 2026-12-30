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
/** A score a leader imported from a sheet (lib/imported-scores.ts), already converted to /10. */
export type ImportedRoundScore = { id: string; score: number };
/**
 * The round average. Imported scores (owner decision, Dec 29) count in the average and in `submitted`, and
 * are counted again in `imported` so every label can say so. They never fill or excuse a panel seat:
 * `required` and `provisional` come from members' own reviews only.
 */
export function submittedScoreSummary(reviews: { interviewerId: string; score: number; submittedAt: Date | string | null }[], assignedIds: string[], imported: readonly ImportedRoundScore[] = []): RoundScoreSummary {
  const submitted = new Map<string, number>();
  for (const r of reviews) if (r.submittedAt && Number.isFinite(r.score) && r.score >= 1 && r.score <= 10 && !submitted.has(r.interviewerId)) submitted.set(r.interviewerId, r.score);
  const required = new Set([...assignedIds, ...submitted.keys()]).size;
  const own = submitted.size;
  // Imported keys can't collide with member IDs. Same 1–10 rule as a submitted review.
  for (const r of imported) if (Number.isFinite(r.score) && r.score >= 1 && r.score <= 10 && !submitted.has(`imported:${r.id}`)) submitted.set(`imported:${r.id}`, r.score);
  // Keep the existing contributor/validation rules, but sum in stable member
  // order so a different SQL plan cannot change floating-point rounding.
  const ordered = [...submitted].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const summary: RoundScoreSummary = { average: submitted.size ? ordered.reduce((sum, [, score]) => sum + score, 0) / submitted.size : null, submitted: submitted.size, required, provisional: assignedIds.some(id => !submitted.has(id)) };
  if (submitted.size > own) summary.imported = submitted.size - own;
  return summary;
}
/** Averages display to one decimal; the stored/calculated value keeps full precision. No qualifying score is "Not scored", never 0. */
export function formatAverage(score: number | null) { return score === null ? "Not scored" : new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(score); }
/** An individual submitted 1–10 score exactly as submitted (half-point steps, e.g. "9", "8.5"; legacy precision kept), never rounded. */
export function formatScore(score: number | null) { return score === null ? "Not scored" : new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(score); }
/** The count behind an average: scored, submitted evaluations only, saying how many were imported from a sheet. */
export function scoredEvaluationsLabel(count: number, imported = 0) { return `${count} scored evaluation${count === 1 ? "" : "s"}${imported ? `, ${imported} imported` : ""}`; }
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
