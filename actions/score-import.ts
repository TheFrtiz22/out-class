"use server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { assertClubOperational } from "@/lib/club-suspension";
import { auditSupportAction } from "@/utils/support-audit";
import { clubHasFeature } from "@/utils/club-features";
import { ActionError, actionResult } from "@/lib/action-result";
import { boundedParse } from "@/lib/bounded-input";
import { SCORE_IMPORT_PERMISSIONS } from "@/lib/permissions";
import { interviewCapabilities } from "@/lib/interview-access";
import {
  SCORE_SHEET_MAX_BYTES, SCORE_SHEET_NOTE_MAX, classifyScoreSheet, currentApplicationFirst, holdForScale, looksLikeReviewersOwnEmail, readScoreSheet, reviewerNameKey, reviewerQuestions, rowsAboveScale, scoreKindForRound, scoreSheetPlanKey, scoreSheetRows, scoreSheetSummary, unclearEmailUse,
  type EarlierScore, type ScoreApplicant, type ScoreInputRow, type ScoreMember, type ScoreReviewer, type ScoreScale, type ScoreSheetRow, writtenReviewerName,
} from "@/lib/score-sheet";

/**
 * Reviewer scores and interview results from a spreadsheet (lib/score-sheet.ts) for one round. For members the
 * president gave "Upload reviewer scores and interview results" who can identify applicants and already read
 * other reviewers' scores (interview leadership, the same people as the Reviewer scores export), in clubs with
 * the csvExport switch on. Preview reads only. Approve classifies the same file again with the round and each
 * matched application locked shared, refuses if anything changed since the preview, and adds one ImportedScore
 * per ready row. A score that differs from the one already imported for the same reviewer, applicant and round is shown
 * beside it, and takes its place only when the leader chooses that; the audit log keeps both numbers. It never writes or
 * changes an Evaluation, and a member's own review still wins over either. Each applicant must have an application
 * in this club that has reached the round; blind rounds match by OutClass ID only. The preview shows back what
 * the sheet said, whether the reviewer matched a member (yes or no), and the converted score; never account IDs.
 * An email or computing ID finds a person's current application, never one from an archived season. Each ready
 * row is checked for a name that doesn't fit; the answer is only yes or no. A reviewer written by name only who could be
 * a member (the same or a similar name) is never added until the leader says who it is: a member, whose own review
 * then counts instead, or someone else, kept as written. The question names those members; it carries no IDs.
 * A sheet with scores above the picked scale adds nothing until the leader changes the scale or says it is right.
 * A form's own "Email Address" is read as the reviewer's when the rows show it is (unclearEmailUse), and the preview says so.
 * An upload can be undone as a whole (same file, same round) or one score at a time.
 * Every preview, approve and removal is audited, and each account may run RATE_LIMIT uploads an hour.
 */
const RATE_LIMIT = 30, HOUR = 3_600_000;
const AUDIT = "recruitment.scores.sheet-import", PREVIEW_AUDIT = "recruitment.scores.sheet-preview", REMOVE_AUDIT = "recruitment.scores.import-remove", UNDO_AUDIT = "recruitment.scores.sheet-undo", REPLACE_AUDIT = "recruitment.scores.import-replace";
const caps = SCORE_IMPORT_PERMISSIONS;
const input = z.object({
  clubId: z.string().uuid(), roundId: z.string().uuid(),
  scale: z.union([z.literal(5), z.literal(10), z.literal(100)]),
  /** The leader says the scale is right although some scores are above it; those rows are left out. */
  scaleChecked: z.boolean().optional(),
  /** The leader chose to replace earlier scores that differ from this sheet's. */
  replaceChanged: z.boolean().optional(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(SCORE_SHEET_MAX_BYTES),
  /** Who a reviewer written by name only is: a member by memberToken, or null for someone else. */
  reviewers: z.array(z.object({ name: z.string().trim().min(1).max(SCORE_SHEET_NOTE_MAX), member: z.string().regex(/^[0-9a-f]{32}$/).nullable() }).strict()).max(500).optional(),
}).strict();
const confirmInput = input.extend({ planKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const undoInput = z.object({ clubId: z.string().uuid(), roundId: z.string().uuid(), csv: z.string().max(SCORE_SHEET_MAX_BYTES) }).strict();
const removeInput = z.object({ clubId: z.string().uuid(), importedScoreId: z.string().uuid() }).strict();

export type ScoreSheetPreview = { round: string; kind: "REVIEW" | "INTERVIEW"; scale: ScoreScale; blind: boolean; rows: ScoreSheetRow[]; summary: ReturnType<typeof scoreSheetSummary>; planKey: string;
  /** Scores now in this round that came from this same file, so the upload can be undone. */
  fromThisSheet: number;
  /** Rows with a score above the picked scale. Nothing is ready until the scale is changed or checked. */
  aboveScale: number[];
  /** A plain email column: whose the rows show it is, or that it looks like the reviewers' own while nothing else names the applicant. */
  email: { heading: string; use: "applicant" | "reviewer" | "neither" | "only" } | null;
  /** Reviewers written by name only who could be members, with whom to offer; `answer` is what this preview used. */
  askReviewers: { name: string; rows: number[]; options: { member: string; label: string }[]; answer: string | null | undefined }[] };
export type ScoreSheetResult = { added: number; replaced?: number };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** Stands for a member in the browser, so no ID leaves the server. Only a member the name could be is ever accepted. */
const memberToken = (clubId: string, memberId: string) => hash(`score-reviewer:${clubId}:${memberId}`).slice(0, 32);

async function assertUnderRateLimit(userId: string) {
  const recent = await prisma.auditLog.count({ where: { actorId: userId, action: { in: [AUDIT, PREVIEW_AUDIT] }, createdAt: { gte: new Date(Date.now() - HOUR) } } });
  if (recent >= RATE_LIMIT) throw new ActionError("Too many score uploads in the last hour. Try again later.", "RATE_LIMITED");
}

/** The upload's own permissions, plus reading other reviewers' scores (interview leadership). */
async function authorize(tx: AppTransactionClient, clubId: string, userId: string, lock: boolean) {
  const member = await authorizeClubTransaction(tx, clubId, userId, caps, lock ? { sharedClubLock: true } : { readOnly: true });
  if (!interviewCapabilities(member).readClosing) throw new ActionError("Only interview leadership, who can read other reviewers' scores, can upload them.", "FORBIDDEN");
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Score uploads aren't turned on for this club yet.", "FORBIDDEN");
  if (lock) await assertClubOperational(tx, clubId);
  return member;
}

// As for members' own reviews: never the uploader's own application, nor one they are recused from. Such rows read as not found.
const notOwnOrRecused = (userId: string, memberId: string) => ({ studentId: { not: userId }, recusals: { none: { memberId, liftedAt: null } } });

/** What one file added to one round, except on the reader's own application or one they stepped away from. */
const thisSheet = (clubId: string, roundId: string, fileHash: string, userId: string, memberId: string) =>
  ({ clubId, roundId, fileHash, application: { clubId, ...notOwnOrRecused(userId, memberId) } });

async function classify(tx: AppTransactionClient, clubId: string, roundId: string, { scale, replace }: { scale: ScoreScale; replace?: boolean }, userId: string, rows: ScoreInputRow[], lock: boolean, said: z.infer<typeof input>["reviewers"] = []) {
  const member = await authorize(tx, clubId, userId, lock);
  if (lock) await tx.$queryRaw`SELECT id FROM "PipelineRound" WHERE id=${roundId} AND "clubId"=${clubId} FOR SHARE`;
  const round = await tx.pipelineRound.findFirst({ where: { id: roundId, clubId, archivedAt: null }, select: { id: true, name: true, order: true, type: true, anonymousReview: true } });
  if (!round) throw new ActionError("Round unavailable. Reload the applicants list.", "NOT_FOUND");
  const kind = scoreKindForRound(round.type), blind = round.anonymousReview;
  const lower = (values: string[]) => [...new Set(values.map(v => v.trim().toLowerCase()).filter(Boolean))];
  const appIds = lower(rows.map(r => r.outclassId)).filter(id => z.string().uuid().safeParse(id).success);
  const computingIds = blind ? [] : lower(rows.map(r => r.computingId)), emails = blind ? [] : lower(rows.flatMap(r => [r.email, r.unclearEmail]));
  const or = [
    ...(appIds.length ? [{ id: { in: appIds } }] : []),
    ...(computingIds.length ? [{ student: { studentProfile: { is: { computingId: { in: computingIds, mode: "insensitive" as const } } } } }] : []),
    ...(emails.length ? [{ student: { email: { in: emails, mode: "insensitive" as const } } }] : []),
  ];
  // Never the uploader's own application. One they stepped away from is read only so that an older application of the
  // same person can't take its place; it is never matched, and its rows read as not found.
  const found = or.length ? await tx.application.findMany({ where: { clubId, status: { not: "DRAFTING" }, OR: or, studentId: { not: userId } },
    select: { id: true, studentId: true, recusals: { where: { memberId: member.id, liftedAt: null }, select: { id: true } }, status: true, submittedAt: true, recruitmentCycle: { select: { archivedAt: true } }, round: { select: { order: true, clubId: true, anonymousReview: true } },
      student: { select: { email: true, studentProfile: { select: { computingId: true, firstName: true, lastName: true } } } } } }) : [];
  const steppedAway = new Set(found.filter(a => a.recusals.length).map(a => a.id)), apps = found.filter(a => !steppedAway.has(a.id));
  // Approve holds each matched application shared, so none is deleted or moved mid-upload.
  const lockIds = apps.map(a => a.id).sort();
  if (lock && lockIds.length) await tx.$queryRaw`SELECT id FROM "Application" WHERE id=ANY(${lockIds}::text[]) ORDER BY id FOR SHARE`;
  const byOutclassId = new Map<string, ScoreApplicant>(), byComputingId = new Map<string, ScoreApplicant>(), byEmail = new Map<string, ScoreApplicant>();
  const taken = new Set<string>();
  for (const a of [...found].sort(currentApplicationFirst)) {
    const profile = a.student.studentProfile, computingId = profile?.computingId?.toLowerCase(), email = a.student.email.toLowerCase();
    // Reached the round: its current round is this one or later. Same club by the query.
    const person: ScoreApplicant = { applicationId: a.id, inRound: a.round.clubId === clubId && a.round.order >= round.order, personId: a.studentId, earlierSeason: !!a.recruitmentCycle?.archivedAt,
      // Names are compared only where this leader reads the applicant's name.
      name: profile && !blind && !a.round.anonymousReview ? { first: profile.firstName, last: profile.lastName } : null };
    if (!steppedAway.has(a.id)) byOutclassId.set(a.id.toLowerCase(), person);
    // Current application first, so an earlier season's never takes its place.
    if (blind || taken.has(a.studentId)) continue;
    taken.add(a.studentId);
    if (steppedAway.has(a.id)) continue;
    byEmail.set(email, person);
    if (computingId) byComputingId.set(computingId, person);
  }
  // Reviewers: this club's members, by sign-in email or computing ID. Their names only tell a leader that a reviewer
  // written by name alone is probably a member.
  const members = await tx.clubMember.findMany({ where: { clubId }, select: { id: true, user: { select: { email: true, studentProfile: { select: { computingId: true, firstName: true, lastName: true } } } } } });
  const reviewerByEmail = new Map<string, ScoreReviewer>(), reviewerByComputingId = new Map<string, ScoreReviewer>(), membersByName = new Map<string, string[]>();
  const people: (ScoreMember & { computingId: string })[] = [], memberByToken = new Map<string, string>();
  for (const m of members) {
    const profile = m.user.studentProfile, name = profile ? `${profile.firstName} ${profile.lastName}`.trim() : "", reviewer: ScoreReviewer = { memberId: m.id, ...(name ? { name } : {}) };
    reviewerByEmail.set(m.user.email.toLowerCase(), reviewer);
    if (profile?.computingId) reviewerByComputingId.set(profile.computingId.toLowerCase(), reviewer);
    if (profile && name) people.push({ memberId: m.id, first: profile.firstName, last: profile.lastName, computingId: profile.computingId ?? "" });
    memberByToken.set(memberToken(clubId, m.id), m.id);
    if (name) membersByName.set(reviewerNameKey(name), [...(membersByName.get(reviewerNameKey(name)) ?? []), m.id]);
  }
  const answers = new Map<string, string | null>();
  for (const answer of said) {
    const memberId = answer.member === null ? null : memberByToken.get(answer.member);
    if (memberId !== undefined) answers.set(reviewerNameKey(answer.name), memberId);
  }
  const ids = apps.map(a => a.id);
  const [imported, reviewed] = ids.length ? await Promise.all([
    tx.importedScore.findMany({ where: { clubId, roundId, applicationId: { in: ids } }, select: { id: true, applicationId: true, reviewerKey: true, reviewerMemberId: true, score: true, finalThoughts: true, applicantQuestions: true, notes: true } }),
    tx.evaluation.findMany({ where: { roundId, applicationId: { in: ids }, submittedAt: { not: null }, interviewer: { clubId } }, select: { applicationId: true, interviewerId: true } }),
  ]) : [[], []];
  const earlier = new Map<string, EarlierScore>(imported.map(r => [`${r.applicationId}:${r.reviewerKey}`, r]));
  const matching = { blind, byOutclassId, byComputingId, byEmail, reviewerByEmail, members: people };
  const preview = classifyScoreSheet(rows, { ...matching, roundName: round.name, scale, kind, reviewerByComputingId, membersByName, answers,
    imported: new Set(earlier.keys()), earlier, replace, reviewed: new Set(reviewed.map(r => `${r.applicationId}:${r.interviewerId}`)) });
  const asked = reviewerQuestions(preview, answers).map(({ name, key, couldBe, rows: on }) => {
    const options = couldBe.flatMap(id => people.filter(p => p.memberId === id)).map(p => ({ ...p, full: `${p.first} ${p.last}`.trim() }));
    // The computing ID only tells two members with the same name apart.
    return { name, rows: on, answer: answers.has(key) ? (id => id ? memberToken(clubId, id) : null)(answers.get(key)) : undefined,
      options: options.map(p => ({ member: memberToken(clubId, p.memberId), label: options.filter(o => o.full === p.full).length > 1 && p.computingId ? `${p.full} (${p.computingId})` : p.full })) };
  });
  return { round, kind, blind, preview, member, asked, emailUse: unclearEmailUse(rows, matching), onlyReviewers: looksLikeReviewersOwnEmail(rows, matching) };
}

async function previewScoreSheetCommand(raw: unknown): Promise<ScoreSheetPreview> {
  const data = boundedParse(input, raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await assertUnderRateLimit(user.id);
  const { rows, unclearEmail, onlyEmail } = readScoreSheet(data.csv);
  await auditSupportAction("platform.impersonation.score-sheet.preview", data.clubId);
  const result = await prisma.$transaction(async tx => {
    const { round, kind, blind, preview: classified, member, asked, emailUse, onlyReviewers } = await classify(tx, data.clubId, data.roundId, { scale: data.scale, replace: data.replaceChanged }, user.id, rows, false, data.reviewers);
    const aboveScale = rowsAboveScale(rows, data.scale), preview = data.scaleChecked ? classified : holdForScale(classified, aboveScale);
    const fromThisSheet = await tx.importedScore.count({ where: thisSheet(data.clubId, round.id, hash(data.csv), user.id, member.id) });
    const email: ScoreSheetPreview["email"] = unclearEmail && emailUse ? { heading: unclearEmail, use: emailUse } : onlyEmail && onlyReviewers ? { heading: onlyEmail, use: "only" } : null;
    return { roundId: round.id, preview: { email, fromThisSheet, aboveScale, askReviewers: asked, round: round.name, kind, scale: data.scale, blind, rows: scoreSheetRows(preview), summary: scoreSheetSummary(preview), planKey: hash(scoreSheetPlanKey(preview)) } };
  }, { timeout: 20000 });
  await prisma.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: result.roundId, action: PREVIEW_AUDIT,
    details: { fileHash: hash(data.csv), filename: data.filename, scale: data.scale, rows: result.preview.rows.length, ...result.preview.summary } } });
  return result.preview;
}

async function confirmScoreSheetCommand(raw: unknown): Promise<ScoreSheetResult> {
  const data = boundedParse(confirmInput, raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await assertUnderRateLimit(user.id);
  const { rows } = readScoreSheet(data.csv);
  await auditSupportAction("platform.impersonation.score-sheet.confirm", data.clubId);
  const fileHash = hash(data.csv);
  const result = await prisma.$transaction(async tx => {
    const { round, kind, preview: classified } = await classify(tx, data.clubId, data.roundId, { scale: data.scale, replace: data.replaceChanged }, user.id, rows, true, data.reviewers);
    const preview = data.scaleChecked ? classified : holdForScale(classified, rowsAboveScale(rows, data.scale));
    if (hash(scoreSheetPlanKey(preview)) !== data.planKey) throw new ActionError("Some scores, reviews or applicants changed since the preview. Nothing was added; check the sheet again.", "STALE");
    const replacing = preview.filter(r => r.status === "REPLACE"), ready = preview.filter(r => r.status === "READY" || r.status === "REPLACE");
    if (!ready.length) throw new ActionError("No row on the sheet is ready to add.", "INVALID");
    const byRow = new Map(rows.map(r => [r.rowNumber, r]));
    // Each corrected score takes the place of the one the preview showed. If someone else changed one of those meanwhile,
    // nothing is saved.
    if (replacing.length) {
      const { count } = await tx.importedScore.deleteMany({ where: { clubId: data.clubId, roundId: round.id, id: { in: replacing.map(r => r.replaces!) } } });
      if (count !== replacing.length) throw new ActionError("Some of the earlier scores changed since the preview. Nothing was saved; check the sheet again.", "STALE");
      await tx.auditLog.createMany({ data: replacing.map(r => ({ actorId: user.id, clubId: data.clubId, targetId: r.applicationId!, action: REPLACE_AUDIT,
        details: { importedScoreId: r.replaces, roundId: round.id, from: r.earlierScore, to: r.score, fileHash } })) });
    }
    const added = await tx.importedScore.createMany({ skipDuplicates: true, data: ready.map(r => ({
      clubId: data.clubId, applicationId: r.applicationId!, roundId: round.id, kind,
      reviewerMemberId: r.reviewerMemberId, reviewerName: writtenReviewerName(r.reviewerById ? "" : byRow.get(r.rowNumber)?.reviewer ?? ""), reviewerKey: r.reviewerKey!,
      score: r.score!, originalScore: r.original!, scale: data.scale,
      finalThoughts: r.finalThoughts, applicantQuestions: r.applicantQuestions, notes: r.notes,
      fileHash, importedById: user.id,
    })) });
    const summary = scoreSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: round.id, action: AUDIT,
      details: { fileHash, filename: data.filename, scale: data.scale, kind, rows: preview.length, added: added.count - replacing.length, replaced: replacing.length, unmatched: summary.unmatched, already: summary.already, problems: summary.problems } } });
    return { added: added.count - replacing.length, ...(replacing.length ? { replaced: replacing.length } : {}) };
  }, { maxWait: 5_000, timeout: 30_000 });
  revalidatePath("/", "layout");
  return result;
}

/** Takes one imported score off (a mistake on the sheet). Same people as the upload. */
async function removeImportedScoreCommand(raw: unknown): Promise<{ removed: boolean }> {
  const data = removeInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await auditSupportAction("platform.impersonation.score-sheet.remove", data.clubId);
  const removed = await prisma.$transaction(async tx => {
    // The upload's own check, switch included: whoever may upload may take a mistake off.
    const member = await authorize(tx, data.clubId, user.id, true);
    const row = await tx.importedScore.findFirst({ where: { id: data.importedScoreId, clubId: data.clubId, application: { clubId: data.clubId, ...notOwnOrRecused(user.id, member.id) } }, select: { id: true, applicationId: true, roundId: true } });
    if (!row) return false;
    await tx.importedScore.delete({ where: { id: row.id } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: row.applicationId, action: REMOVE_AUDIT, details: { importedScoreId: row.id, roundId: row.roundId } } });
    return true;
  }, { maxWait: 5_000, timeout: 15_000 });
  if (removed) revalidatePath("/", "layout");
  return { removed };
}

/** Takes off everything one file added to a round: the whole upload was a mistake. Same people as the upload; the file
 * itself says which upload, so nothing else can be removed this way. */
async function undoScoreSheetCommand(raw: unknown): Promise<{ removed: number }> {
  const data = undoInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await auditSupportAction("platform.impersonation.score-sheet.undo", data.clubId);
  const fileHash = hash(data.csv);
  const removed = await prisma.$transaction(async tx => {
    const member = await authorize(tx, data.clubId, user.id, true);
    const { count } = await tx.importedScore.deleteMany({ where: thisSheet(data.clubId, data.roundId, fileHash, user.id, member.id) });
    if (count) await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.roundId, action: UNDO_AUDIT, details: { fileHash, removed: count } } });
    return count;
  }, { maxWait: 5_000, timeout: 15_000 });
  if (removed) revalidatePath("/", "layout");
  return { removed };
}

export async function previewScoreSheet(raw: unknown) {
  return actionResult(() => previewScoreSheetCommand(raw), "previewScoreSheet");
}
export async function confirmScoreSheet(raw: unknown) {
  return actionResult(() => confirmScoreSheetCommand(raw), "confirmScoreSheet");
}
export async function undoScoreSheet(raw: unknown) {
  return actionResult(() => undoScoreSheetCommand(raw), "undoScoreSheet");
}
export async function removeImportedScore(raw: unknown) {
  return actionResult(() => removeImportedScoreCommand(raw), "removeImportedScore");
}
