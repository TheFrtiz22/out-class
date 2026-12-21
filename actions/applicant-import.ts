"use server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireAuth, requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { assertClubOperational } from "@/lib/club-suspension";
import { auditSupportAction } from "@/utils/support-audit";
import { clubHasFeature } from "@/utils/club-features";
import { resolveAccountSchool } from "@/utils/school-scope";
import { ActionError, actionResult } from "@/lib/action-result";
import { hasPermission, type ClubPermission } from "@/lib/permissions";
import { answerErrors, wordCount, type ApplicationQuestion } from "@/lib/student-applications";
import { saveApplicationDraft } from "@/actions/applications";
import { processApplicationClaimEmails } from "@/utils/application-claim-delivery";
import { after } from "next/server";
import {
  APPLICANT_SHEET_MAX_BYTES, IMPORT_NOTE_MAX_CHARS, IMPORT_NOTE_MAX_WORDS,
  applicantSheetPlanKey, applicantSheetSummary, classifyApplicantSheet, planApplicantSheet,
  type ApplicantRowStatus, type ExtraAnswer, type ImportedAnswer, type SheetQuestion,
} from "@/lib/applicant-import-sheet";

/**
 * Applicants from another form (lib/applicant-import-sheet.ts; table ImportedApplication, migration
 * 20261221120000_imported_applications). Owner decisions (Dec 21, 2026):
 * - Import needs the grantable "applicants.import" (plus "applicants.identify": the sheet names people)
 *   and the club's csvExport switch.
 * - Imports wait in their own list. Reviewers ("applications.review" + "applicants.identify") read the
 *   answers and leave one score and note; nothing else happens to an import. No Application exists until
 *   the student claims, so no decision, interview, vote or offer can reach it.
 * - Emails go out only when someone with "applicants.import" presses Send.
 * - The student signs in with the same school email, reviews the answers in the club's normal form
 *   and submits it there. The submission marks the import CLAIMED and carries the score and note over
 *   as a reviewer observation (utils/imported-application-claim.ts, called from actions/applications.ts).
 * - A student who already applied in OutClass keeps that application; the import is ALREADY_APPLIED.
 */
const RATE_LIMIT = 30, HOUR = 3_600_000, SEND_COOLDOWN_MS = 15 * 60_000, CLUB_SENDS_PER_HOUR = 500, SEND_BATCH = 500;
const AUDIT = { preview: "club.applicant-import.preview", import: "club.applicant-import.confirm", send: "club.applicant-import.email.request",
  score: "club.applicant-import.score", withdraw: "club.applicant-import.withdraw", claim: "applicant-import.claim", alreadyApplied: "applicant-import.already-applied" } as const;
const IMPORT_CAPS: ClubPermission[] = ["applicants.import", "applicants.identify"];
const REVIEW_CAPS: ClubPermission[] = ["applications.review", "applicants.identify"];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const id = z.string().uuid();
const sheetInput = z.object({ clubId: id, filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."), csv: z.string().max(APPLICANT_SHEET_MAX_BYTES) }).strict();

async function assertUnderRateLimit(userId: string) {
  const recent = await prisma.auditLog.count({ where: { actorId: userId, action: { in: [AUDIT.preview, AUDIT.import] }, createdAt: { gte: new Date(Date.now() - HOUR) } } });
  if (recent >= RATE_LIMIT) throw new ActionError("Too many applicant uploads in the last hour. Try again later.", "RATE_LIMITED");
}
async function assertSwitch(tx: AppTransactionClient, clubId: string) {
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Applicant imports aren't turned on for this club yet.", "FORBIDDEN");
}
/** The club's form as students see it now, in order. */
const formQuestions = (tx: AppTransactionClient, clubId: string) =>
  tx.applicationQuestion.findMany({ where: { clubId, archivedAt: null }, orderBy: [{ order: "asc" }, { id: "asc" }],
    select: { id: true, prompt: true, type: true, options: true, required: true, wordLimit: true, characterLimit: true, showIf: true } });
/** Where a claimed application starts: the club's first round, as for any new application. */
async function firstRound(tx: AppTransactionClient, clubId: string) {
  const round = await tx.pipelineRound.findFirst({ where: { clubId, archivedAt: null }, orderBy: { order: "asc" }, select: { id: true, name: true } });
  if (!round) throw new ActionError("Set up the club's application rounds before importing applicants.", "INVALID");
  return round;
}
/** Students with an application this club can see (submitted, any outcome but a past rejection). */
async function appliedEmails(tx: AppTransactionClient, clubId: string, emails: string[]) {
  if (!emails.length) return new Set<string>();
  const rows = await tx.application.findMany({ where: { clubId, status: { notIn: ["DRAFTING", "REJECTED"] }, student: { email: { in: emails, mode: "insensitive" } } }, select: { student: { select: { email: true } } } });
  return new Set(rows.map(r => r.student.email.toLowerCase()));
}

async function classifySheet(tx: AppTransactionClient, clubId: string, csv: string) {
  const questions = await formQuestions(tx, clubId);
  const { plan, records } = planApplicantSheet(csv, questions as SheetQuestion[]);
  const pending = await tx.importedApplication.findMany({ where: { clubId, status: "PENDING" }, select: { email: true } });
  const draft = classifyApplicantSheet(records, plan, questions as SheetQuestion[], { pendingEmails: new Set(), appliedEmails: new Set() });
  const emails = [...new Set(draft.map(r => r.email).filter(Boolean))];
  const rows = classifyApplicantSheet(records, plan, questions as SheetQuestion[], { pendingEmails: new Set(pending.map(p => p.email)), appliedEmails: await appliedEmails(tx, clubId, emails) });
  return { plan, rows, questions };
}

export type ApplicantImportPreview = {
  summary: ReturnType<typeof applicantSheetSummary>; planKey: string; round: string
  matched: { prompt: string; header: string }[]; unanswered: string[]; extraHeaders: string[]
  rows: { rowNumber: number; status: ApplicantRowStatus; message: string; email: string; name: string; answered: number }[]
};

async function previewApplicantImportCommand(raw: unknown): Promise<ApplicantImportPreview> {
  const data = sheetInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, IMPORT_CAPS);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.applicant-import.preview", data.clubId);
  const preview = await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, IMPORT_CAPS, { readOnly: true });
    await assertSwitch(tx, data.clubId);
    const round = await firstRound(tx, data.clubId);
    const { plan, rows } = await classifySheet(tx, data.clubId, data.csv);
    return { summary: applicantSheetSummary(rows), planKey: hash(applicantSheetPlanKey(rows)), round: round.name,
      matched: plan.matched.map(({ prompt, header }) => ({ prompt, header })), unanswered: plan.unanswered.map(u => u.prompt), extraHeaders: plan.extraHeaders,
      rows: rows.map(r => ({ rowNumber: r.rowNumber, status: r.status, message: r.message, email: r.email, name: r.name, answered: r.answers.length })) };
  }, { timeout: 20_000 });
  await prisma.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.preview, details: { fileHash: hash(data.csv), filename: data.filename, ...preview.summary } } });
  return preview;
}

async function confirmApplicantImportCommand(raw: unknown) {
  const data = sheetInput.extend({ planKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict().parse(raw);
  const { user } = await requireClubPermission(data.clubId, IMPORT_CAPS);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.applicant-import.confirm", data.clubId);
  const fileHash = hash(data.csv);
  return prisma.$transaction(async tx => {
    // Club FOR SHARE (concurrent imports and the one-pending-per-email index sort out duplicates);
    // suspension and permission are re-checked under the lock.
    await authorizeClubTransaction(tx, data.clubId, user.id, IMPORT_CAPS, { sharedClubLock: true });
    await assertClubOperational(tx, data.clubId);
    await assertSwitch(tx, data.clubId);
    const round = await firstRound(tx, data.clubId);
    const { rows } = await classifySheet(tx, data.clubId, data.csv);
    if (hash(applicantSheetPlanKey(rows)) !== data.planKey) throw new ActionError("Something changed since the preview (someone applied or was imported). Nothing was imported; check the sheet again.", "STALE");
    const ready = rows.filter(r => r.status === "READY");
    if (!ready.length) throw new ActionError("No one on the sheet is ready to import.", "INVALID");
    const created = await tx.importedApplication.createMany({ skipDuplicates: true, data: ready.map(r => ({
      clubId: data.clubId, roundId: round.id, email: r.email, name: r.name, answers: r.answers, extraAnswers: r.extraAnswers,
      submittedAt: r.submittedAt ? new Date(r.submittedAt) : null, fileHash, importedById: user.id })) });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.import,
      details: { fileHash, filename: data.filename, rows: rows.length, imported: created.count, ...applicantSheetSummary(rows) } } });
    return { imported: created.count };
  }, { maxWait: 5_000, timeout: 30_000 });
}

/** The waiting list. Reviewers see names, answers and scores; importers also see email status. */
async function listImportedApplicationsCommand(raw: unknown) {
  const { clubId } = z.object({ clubId: id }).strict().parse(raw);
  const { user, membership } = await requireClubPermission(clubId, ["applicants.identify"]);
  const canReview = hasPermission(membership, "applications.review"), canImport = hasPermission(membership, "applicants.import");
  if (!canReview && !canImport) throw new ActionError("You don't have access to imported applicants.", "FORBIDDEN");
  await auditSupportAction("platform.impersonation.applicant-import.list", clubId);
  return prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, clubId, user.id, ["applicants.identify"], { readOnly: true });
    const [questions, rows, account] = await Promise.all([
      tx.applicationQuestion.findMany({ where: { clubId }, select: { id: true, prompt: true, archivedAt: true, order: true }, orderBy: [{ order: "asc" }, { id: "asc" }] }),
      tx.importedApplication.findMany({ where: { clubId, status: { in: ["PENDING", "CLAIMED", "ALREADY_APPLIED"] } }, orderBy: [{ status: "asc" }, { importedAt: "desc" }], take: 2000,
        include: { round: { select: { name: true } }, scoredBy: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } }),
      tx.user.findUnique({ where: { id: user.id }, select: { email: true } }),
    ]);
    const prompt = new Map(questions.map(q => [q.id, q.prompt]));
    const applied = await appliedEmails(tx, clubId, rows.filter(r => r.status === "PENDING").map(r => r.email));
    const own = account?.email.toLowerCase();
    return {
      canReview, canImport,
      rows: rows.map(r => ({
        id: r.id, revision: r.revision, status: r.status, email: r.email, name: r.name, round: r.round.name,
        submittedAt: r.submittedAt?.toISOString() ?? null, importedAt: r.importedAt.toISOString(),
        // Someone with this email applied in OutClass since (their submission closes this on its own).
        appliedSince: r.status === "PENDING" && applied.has(r.email),
        own: r.email === own,
        answers: (r.answers as ImportedAnswer[]).map(a => ({ prompt: prompt.get(a.questionId) ?? "Removed question", response: a.response })),
        extraAnswers: r.extraAnswers as ExtraAnswer[],
        score: r.score, note: r.note,
        scoredBy: r.scoredBy ? (r.scoredBy.studentProfile ? `${r.scoredBy.studentProfile.firstName} ${r.scoredBy.studentProfile.lastName}` : r.scoredBy.email) : null,
        scoredAt: r.scoredAt?.toISOString() ?? null,
        ...(canImport ? { emailStatus: r.emailStatus, emailSendCount: r.emailSendCount, lastEmailSentAt: r.lastEmailSentAt?.toISOString() ?? null } : {}),
        applicationId: r.applicationId,
      })),
    };
  }, { timeout: 20_000 });
}

async function lockedImport(tx: AppTransactionClient, clubId: string, importId: string, revision?: number) {
  await tx.$queryRaw`SELECT id FROM "ImportedApplication" WHERE id = ${importId} AND "clubId" = ${clubId} FOR UPDATE`;
  const row = await tx.importedApplication.findFirst({ where: { id: importId, clubId } });
  if (!row) throw new ActionError("That imported application is unavailable. Reload the list.", "NOT_FOUND");
  if (revision !== undefined && row.revision !== revision) throw new ActionError("Someone else changed this imported application. Reload to see their change.", "STALE");
  if (row.status !== "PENDING") throw new ActionError("This application was already claimed or withdrawn. Reload the list.", "STALE");
  return row;
}

async function scoreImportedApplicationCommand(raw: unknown) {
  const data = z.object({ clubId: id, importId: id, revision: z.number().int().min(1),
    score: z.number().int().min(1).max(10).nullable(), note: z.string().trim().max(IMPORT_NOTE_MAX_CHARS) }).strict().parse(raw);
  if (data.note && wordCount(data.note) > IMPORT_NOTE_MAX_WORDS) throw new ActionError(`Keep the note within ${IMPORT_NOTE_MAX_WORDS} words.`, "TOO_LONG");
  const { user } = await requireClubPermission(data.clubId, REVIEW_CAPS);
  await auditSupportAction("platform.impersonation.applicant-import.score", data.clubId);
  return prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, REVIEW_CAPS, { sharedClubLock: true });
    await assertClubOperational(tx, data.clubId);
    const row = await lockedImport(tx, data.clubId, data.importId, data.revision);
    const me = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { email: true } });
    if (row.email === me.email.toLowerCase()) throw new ActionError("You can't review your own application.", "FORBIDDEN");
    const clear = data.score === null && !data.note;
    const updated = await tx.importedApplication.update({ where: { id: row.id }, data: clear
      ? { score: null, note: null, scoredById: null, scoredAt: null, revision: { increment: 1 } }
      : { score: data.score, note: data.note || null, scoredById: user.id, scoredAt: new Date(), revision: { increment: 1 } } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: row.id, action: AUDIT.score, details: { score: data.score, noted: !!data.note, previousScorer: row.scoredById } } });
    return { revision: updated.revision };
  }, { maxWait: 5_000, timeout: 15_000 });
}

async function withdrawImportedApplicationCommand(raw: unknown) {
  const data = z.object({ clubId: id, importId: id, revision: z.number().int().min(1) }).strict().parse(raw);
  const { user } = await requireClubPermission(data.clubId, ["applicants.import"]);
  await auditSupportAction("platform.impersonation.applicant-import.withdraw", data.clubId);
  await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, ["applicants.import"], { sharedClubLock: true });
    const row = await lockedImport(tx, data.clubId, data.importId, data.revision);
    await tx.importedApplication.update({ where: { id: row.id }, data: { status: "WITHDRAWN", closedById: user.id, closedAt: new Date(),
      emailStatus: row.emailStatus === "QUEUED" ? "NONE" : row.emailStatus, emailNextAttemptAt: null, ...(row.emailStatus === "QUEUED" ? { emailRequestedById: null } : {}), revision: { increment: 1 } } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: row.id, action: AUDIT.withdraw, details: {} } });
  }, { maxWait: 5_000, timeout: 15_000 });
  return { withdrawn: true };
}

/** Queues claim emails for the chosen pending imports; delivery runs after the response and by cron. */
async function sendClaimEmailsCommand(raw: unknown) {
  const data = z.object({ clubId: id, importIds: z.array(id).min(1).max(SEND_BATCH) }).strict().parse(raw);
  const { user } = await requireClubPermission(data.clubId, IMPORT_CAPS);
  await auditSupportAction("platform.impersonation.applicant-import.send", data.clubId);
  const result = await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, IMPORT_CAPS, { sharedClubLock: true });
    await assertClubOperational(tx, data.clubId);
    await assertSwitch(tx, data.clubId);
    const ids = [...new Set(data.importIds)].sort();
    await tx.$queryRaw`SELECT id FROM "ImportedApplication" WHERE id = ANY(${ids}::text[]) AND "clubId" = ${data.clubId} ORDER BY id FOR UPDATE`;
    const rows = await tx.importedApplication.findMany({ where: { id: { in: ids }, clubId: data.clubId } });
    const now = Date.now();
    const sentLastHour = await tx.importedApplication.count({ where: { clubId: data.clubId, OR: [{ emailStatus: "QUEUED" }, { lastEmailSentAt: { gte: new Date(now - HOUR) } }] } });
    let room = Math.max(0, CLUB_SENDS_PER_HOUR - sentLastHour);
    const queue: string[] = [];
    let skipped = 0, limited = 0;
    for (const row of rows) {
      const recent = row.lastEmailSentAt && now - +row.lastEmailSentAt < SEND_COOLDOWN_MS;
      if (row.status !== "PENDING" || row.emailStatus === "QUEUED" || recent) { skipped++; continue; }
      if (!room) { limited++; continue; }
      room--; queue.push(row.id);
    }
    if (queue.length) await tx.importedApplication.updateMany({ where: { id: { in: queue } },
      data: { emailStatus: "QUEUED", emailRequestedById: user.id, emailNextAttemptAt: new Date(), emailAttemptCount: 0, revision: { increment: 1 } } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.send, details: { queued: queue.length, skipped, limited } } });
    return { queued: queue.length, skipped, limited: limited + (data.importIds.length - rows.length) };
  }, { maxWait: 5_000, timeout: 30_000 });
  if (result.queued) after(async () => {
    try { await processApplicationClaimEmails(Math.min(result.queued, 10), data.clubId) }
    catch { console.error("Claim email background delivery unavailable; queued emails retained.") }
  });
  return result;
}

// ---- Student side ----

type ClaimView = {
  id: string; status: "PENDING" | "CLAIMED" | "ALREADY_APPLIED"; club: { id: string; name: string; logoUrl: string | null }
  submittedAt: string | null; answers: { prompt: string; response: string }[]; alsoOnForm: ExtraAnswer[]; toAnswer: string[]; applicationId: string | null
};
/** The import for the signed-in account: its school email must be the one the application was sent
 * with, and its school the club's. Anything else reads as not found. */
async function claimableImport(tx: AppTransactionClient, userId: string, importId: string) {
  const account = await tx.user.findUnique({ where: { id: userId }, select: { email: true, disabledAt: true } });
  const row = await tx.importedApplication.findUnique({ where: { id: importId }, include: { club: { select: { id: true, name: true, logoUrl: true, schoolId: true, suspendedAt: true } } } });
  const school = await resolveAccountSchool(userId, tx);
  if (!account || account.disabledAt || !row || row.email !== account.email.toLowerCase() || row.club.schoolId !== school.id || row.club.suspendedAt
    || !["PENDING", "CLAIMED", "ALREADY_APPLIED"].includes(row.status))
    throw new ActionError("This application link isn't available to your account. Sign in with the school email you applied with.", "NOT_FOUND");
  return row;
}

async function getImportedApplicationCommand(raw: unknown): Promise<ClaimView> {
  const importId = id.parse(raw);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const row = await claimableImport(tx, user.id, importId);
    const questions = await formQuestions(tx, row.clubId);
    const prompt = new Map(questions.map(q => [q.id, q.prompt]));
    const answers = (row.answers as ImportedAnswer[]);
    const answered = new Set(answers.map(a => a.questionId));
    return {
      id: row.id, status: row.status as ClaimView["status"], club: { id: row.club.id, name: row.club.name, logoUrl: row.club.logoUrl },
      submittedAt: row.submittedAt?.toISOString() ?? null,
      answers: answers.filter(a => prompt.has(a.questionId)).map(a => ({ prompt: prompt.get(a.questionId)!, response: a.response })),
      alsoOnForm: row.extraAnswers as ExtraAnswer[],
      toAnswer: questions.filter(q => !answered.has(q.id)).map(q => q.prompt),
      applicationId: row.applicationId,
    };
  }, { timeout: 15_000 });
}

/**
 * Opens the imported answers in the club's normal form, as a draft the student reviews and submits.
 * A student who already applied keeps that application (the import becomes ALREADY_APPLIED). A draft
 * they started keeps its answers; the import fills only the questions it left blank. Answers that no
 * longer fit the form (changed choices) are left for the student.
 */
async function startImportedApplicationCommand(raw: unknown) {
  const importId = id.parse(raw);
  const { user } = await requireAuth();
  const plan = await prisma.$transaction(async tx => {
    const row = await claimableImport(tx, user.id, importId);
    const existing = await tx.application.findFirst({ where: { studentId: user.id, clubId: row.clubId, status: { not: "REJECTED" } }, orderBy: { createdAt: "desc" },
      select: { id: true, status: true, answers: { select: { questionId: true, response: true } } } });
    if (row.status !== "PENDING") return { href: row.applicationId ? `/applications?applicationId=${row.applicationId}` : "/applications" };
    if (existing && existing.status !== "DRAFTING") {
      await tx.$queryRaw`SELECT id FROM "ImportedApplication" WHERE id = ${row.id} FOR UPDATE`;
      const marked = await tx.importedApplication.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "ALREADY_APPLIED", claimedUserId: user.id, claimedAt: new Date(), applicationId: existing.id,
        emailStatus: row.emailStatus === "QUEUED" ? "NONE" : row.emailStatus, emailNextAttemptAt: null, ...(row.emailStatus === "QUEUED" ? { emailRequestedById: null } : {}), revision: { increment: 1 } } });
      if (marked.count) await tx.auditLog.create({ data: { actorId: user.id, clubId: row.clubId, targetId: row.id, action: AUDIT.alreadyApplied, details: { applicationId: existing.id } } });
      return { href: `/applications?applicationId=${existing.id}`, alreadyApplied: true };
    }
    const questions = await formQuestions(tx, row.clubId) as unknown as ApplicationQuestion[];
    const current = new Map(questions.map(q => [q.id, q]));
    const kept = (existing?.answers ?? []).filter(a => current.has(a.questionId) && a.response.trim());
    const filled = new Set(kept.map(a => a.questionId));
    const imported = (row.answers as ImportedAnswer[]).filter(a => current.has(a.questionId) && !filled.has(a.questionId))
      .filter(a => !Object.keys(answerErrors(questions, [...kept, a], false)).includes(a.questionId));
    return { clubId: row.clubId, answers: [...kept, ...imported] };
  }, { timeout: 15_000 });
  if ("href" in plan) return plan;
  const saved = await saveApplicationDraft({ clubId: plan.clubId, answers: plan.answers });
  if (!saved.ok) throw new ActionError(saved.error, saved.code);
  return { href: `/applications?applicationId=${saved.data.applicationId}` };
}

export async function previewApplicantImport(raw: unknown) { return actionResult(() => previewApplicantImportCommand(raw), "previewApplicantImport"); }
export async function confirmApplicantImport(raw: unknown) {
  return actionResult(async () => { const r = await confirmApplicantImportCommand(raw); revalidatePath("/", "layout"); return r; }, "confirmApplicantImport");
}
export async function listImportedApplications(raw: unknown) { return actionResult(() => listImportedApplicationsCommand(raw), "listImportedApplications"); }
export async function scoreImportedApplication(raw: unknown) { return actionResult(() => scoreImportedApplicationCommand(raw), "scoreImportedApplication"); }
export async function withdrawImportedApplication(raw: unknown) { return actionResult(() => withdrawImportedApplicationCommand(raw), "withdrawImportedApplication"); }
export async function sendClaimEmails(raw: unknown) { return actionResult(() => sendClaimEmailsCommand(raw), "sendClaimEmails"); }
export async function getImportedApplication(raw: unknown) { return actionResult(() => getImportedApplicationCommand(raw), "getImportedApplication"); }
export async function startImportedApplication(raw: unknown) { return actionResult(() => startImportedApplicationCommand(raw), "startImportedApplication"); }
