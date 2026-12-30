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
import { boundedParse } from "@/lib/bounded-input";
import { hasPermission, type ClubPermission } from "@/lib/permissions";
import { answerErrors, answerText, applicationAnswersKey, wordCount, type ApplicationQuestion } from "@/lib/student-applications";
import { applicationAvailability } from "@/lib/club-settings";
import { emailsBarredFromReapplying } from "@/lib/recruitment-cycle";
import { applicationFormVersion } from "@/lib/application-form-version";
import { hasConfirmedUniversityEmail, verificationRemedyFor } from "@/utils/verified-email-policy";
import { prepareVerifiedSchoolAccount } from "@/utils/school-identity";
import { claimImportedApplications } from "@/utils/imported-application-claim";
import { saveApplicationDraft } from "@/actions/applications";
import { processApplicationClaimEmails } from "@/utils/application-claim-delivery";
import { after } from "next/server";
import {
  APPLICANT_SHEET_MAX_BYTES, APPLICANT_SHEET_MAX_COLUMNS, IMPORT_NOTE_CHARS, IMPORT_NOTE_WORDS, NEEDS_EMAIL_COLUMN,
  applicantSheetPlanKey, applicantSheetSummary, classifyApplicantSheet, matchApplicantColumns, readApplicantSheet,
  type ApplicantRowStatus, type ApplicantSheetRow, type ColumnPlan, type ColumnUse, type ExtraAnswer, type ImportedAnswer, type SheetQuestion,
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
 * - A student the club rejected can't apply again until its next cycle (lib/recruitment-cycle.ts), so they are
 *   neither imported nor emailed.
 */
// Email limits, at least as strict as club invitations (utils/invitation-delivery.ts): per person a
// 15-minute cooldown and at most MAX_SENDS_PER_PERSON emails ever; per club and per sender an hourly cap
// counted from emails actually sent (audit rows) plus those queued.
const RATE_LIMIT = 30, HOUR = 3_600_000, SEND_COOLDOWN_MS = 15 * 60_000, CLUB_SENDS_PER_HOUR = 500, SENDER_SENDS_PER_HOUR = 200, MAX_SENDS_PER_PERSON = 3, SEND_BATCH = 500;
const AUDIT = { preview: "club.applicant-import.preview", import: "club.applicant-import.confirm", send: "club.applicant-import.email.request",
  sent: "club.applicant-import.email.sent", score: "club.applicant-import.score", withdraw: "club.applicant-import.withdraw", claim: "applicant-import.claim", alreadyApplied: "applicant-import.already-applied" } as const;
const IMPORT_CAPS: ClubPermission[] = ["applicants.import", "applicants.identify"];
const REVIEW_CAPS: ClubPermission[] = ["applications.review", "applicants.identify"];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const id = z.string().uuid();
const sheetInput = z.object({ clubId: id, filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."), csv: z.string().max(APPLICANT_SHEET_MAX_BYTES),
  /** What the leader uses each column for (checked by matchApplicantColumns); left out, headings decide. */
  columns: z.array(z.string().max(60)).max(APPLICANT_SHEET_MAX_COLUMNS).optional() }).strict();

async function assertUnderRateLimit(userId: string) {
  const recent = await prisma.auditLog.count({ where: { actorId: userId, action: { in: [AUDIT.preview, AUDIT.import] }, createdAt: { gte: new Date(Date.now() - HOUR) } } });
  if (recent >= RATE_LIMIT) throw new ActionError("Too many applicant uploads in the last hour. Try again later.", "RATE_LIMITED");
}
async function assertSwitch(tx: AppTransactionClient, clubId: string) {
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Applicant imports aren't turned on for this club yet.", "FORBIDDEN");
  // Imported rows must carry an email the club's own students sign in with; only UVA's is known so far
  // (lib/applicant-import-sheet.ts). Another school's club can't import until its domain is added there.
  const club = await tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { school: { select: { key: true } } } });
  if (club.school.key !== "uva") throw new ActionError("Applicant imports aren't available for this school yet.", "FORBIDDEN");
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

/** The club's opening and deadline: imported applicants can submit only while applications are open. */
const applicationWindow = (tx: AppTransactionClient, clubId: string) =>
  tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { applicationOpen: true, applicationDeadline: true } });
const windowView = (w: { applicationOpen: boolean; applicationDeadline: Date | null }) => ({ applicationOpen: w.applicationOpen, applicationDeadline: w.applicationDeadline?.toISOString() ?? null });
/** An answer as people read it: "Choose any" answers are stored as a list. */
const readable = (type: ApplicationQuestion["type"] | undefined, response: string) => type ? answerText({ type }, response) || response : response;

async function classifySheet(tx: AppTransactionClient, clubId: string, csv: string, columns?: string[]) {
  const questions = await formQuestions(tx, clubId);
  const sheet = readApplicantSheet(csv), { records } = sheet;
  const plan = matchApplicantColumns(sheet, questions as SheetQuestion[], columns);
  // Without a column saying who applied there is nothing to check yet: the leader chooses one.
  if (plan.needsEmail) return { plan, sheet, rows: [] as ApplicantSheetRow[], questions };
  const pending = await tx.importedApplication.findMany({ where: { clubId, status: "PENDING" }, select: { email: true, submittedAt: true } });
  const draft = classifyApplicantSheet(records, plan, questions as SheetQuestion[], { pendingEmails: new Set(), appliedEmails: new Set() });
  const emails = [...new Set(draft.map(r => r.email).filter(Boolean))];
  const rows = classifyApplicantSheet(records, plan, questions as SheetQuestion[], {
    pendingEmails: new Set(pending.map(p => p.email)), pendingSubmitted: new Map(pending.map(p => [p.email, p.submittedAt?.toISOString() ?? null])),
    appliedEmails: await appliedEmails(tx, clubId, emails), rejectedEmails: await emailsBarredFromReapplying(tx, clubId, emails) });
  return { plan, sheet, rows, questions };
}
/** Confirm must find the same people and the same use of every column as the preview showed. */
const planKeyOf = (rows: ApplicantSheetRow[], plan: ColumnPlan) => hash(JSON.stringify([applicantSheetPlanKey(rows), plan.uses]));

export type ApplicantImportPreview = {
  summary: ReturnType<typeof applicantSheetSummary>; planKey: string; round: string
  matched: { prompt: string; header: string }[]; unanswered: string[]; extraHeaders: string[]
  /** Every column with an example value, and what it is used for; the leader can change it. */
  columns: { header: string; sample: string; use: ColumnUse }[]; questions: { id: string; prompt: string }[]
  needsEmail: boolean; emailHint: string | null
  applications: { applicationOpen: boolean; applicationDeadline: string | null }
  rows: { rowNumber: number; status: ApplicantRowStatus; message: string; email: string; name: string; answered: number }[]
};

async function previewApplicantImportCommand(raw: unknown): Promise<ApplicantImportPreview> {
  const data = boundedParse(sheetInput, raw);
  const { user } = await requireClubPermission(data.clubId, IMPORT_CAPS);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.applicant-import.preview", data.clubId);
  const preview = await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, IMPORT_CAPS, { readOnly: true });
    await assertSwitch(tx, data.clubId);
    const round = await firstRound(tx, data.clubId);
    const { plan, sheet, rows, questions } = await classifySheet(tx, data.clubId, data.csv, data.columns);
    return { summary: applicantSheetSummary(rows), planKey: planKeyOf(rows, plan), round: round.name,
      columns: sheet.headers.map((header, i) => ({ header: header.trim().slice(0, 500), sample: (sheet.records.find(r => r[i]?.trim())?.[i] ?? "").trim().slice(0, 80), use: plan.uses[i] })),
      questions: questions.map(q => ({ id: q.id, prompt: q.prompt })), needsEmail: plan.needsEmail, emailHint: plan.emailHint,
      applications: windowView(await applicationWindow(tx, data.clubId)),
      matched: plan.matched.map(({ prompt, header }) => ({ prompt, header })), unanswered: plan.unanswered.map(u => u.prompt), extraHeaders: plan.extraHeaders,
      rows: rows.map(r => ({ rowNumber: r.rowNumber, status: r.status, message: r.message, email: r.email, name: r.name, answered: r.answers.length })) };
  }, { timeout: 20_000 });
  await prisma.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.preview, details: { fileHash: hash(data.csv), filename: data.filename, ...preview.summary } } });
  return preview;
}

async function confirmApplicantImportCommand(raw: unknown) {
  const data = boundedParse(sheetInput.extend({ planKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict(), raw);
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
    const { plan, rows } = await classifySheet(tx, data.clubId, data.csv, data.columns);
    if (plan.needsEmail) throw new ActionError(NEEDS_EMAIL_COLUMN, "INVALID");
    if (planKeyOf(rows, plan) !== data.planKey) throw new ActionError("Something changed since the preview (someone applied, was imported or got a decision, or your form changed). Nothing was imported; check the sheet again.", "STALE");
    const ready = rows.filter(r => r.status === "READY");
    if (!ready.length) throw new ActionError("No one on the sheet is ready to import.", "INVALID");
    const created = await tx.importedApplication.createMany({ skipDuplicates: true, data: ready.map(r => ({
      clubId: data.clubId, roundId: round.id, email: r.email, name: r.name, answers: r.answers, extraAnswers: r.extraAnswers,
      submittedAt: r.submittedAt ? new Date(r.submittedAt) : null, fileHash, importedById: user.id })) });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.import,
      details: { fileHash, filename: data.filename, rows: rows.length, imported: created.count, columnsChosen: !!data.columns, ...applicantSheetSummary(rows) } } });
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
    const [questions, rows, account, window] = await Promise.all([
      tx.applicationQuestion.findMany({ where: { clubId }, select: { id: true, prompt: true, type: true, archivedAt: true, order: true }, orderBy: [{ order: "asc" }, { id: "asc" }] }),
      tx.importedApplication.findMany({ where: { clubId, status: { in: ["PENDING", "CLAIMED", "ALREADY_APPLIED"] } }, orderBy: [{ status: "asc" }, { importedAt: "desc" }], take: 2000,
        include: { round: { select: { name: true } }, scoredBy: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } }),
      tx.user.findUnique({ where: { id: user.id }, select: { email: true } }),
      applicationWindow(tx, clubId),
    ]);
    const asked = new Map(questions.map(q => [q.id, q]));
    const waitingEmails = rows.filter(r => r.status === "PENDING").map(r => r.email);
    // Who was rejected is for those who send the emails.
    const applied = await appliedEmails(tx, clubId, waitingEmails), rejected = await emailsBarredFromReapplying(tx, clubId, canImport ? waitingEmails : []);
    const own = account?.email.toLowerCase();
    return {
      canReview, canImport, applications: windowView(window),
      rows: rows.map(r => ({
        id: r.id, revision: r.revision, status: r.status, email: r.email, name: r.name, round: r.round.name,
        submittedAt: r.submittedAt?.toISOString() ?? null, importedAt: r.importedAt.toISOString(),
        // Someone with this email applied in OutClass since (their submission closes this on its own).
        appliedSince: r.status === "PENDING" && applied.has(r.email),
        // The club rejected them, so they can't submit until its next cycle and aren't emailed.
        rejected: r.status === "PENDING" && r.email !== own && !applied.has(r.email) && rejected.has(r.email),
        own: r.email === own,
        answers: (r.answers as ImportedAnswer[]).map(a => ({ prompt: asked.get(a.questionId)?.prompt ?? "Removed question", response: readable(asked.get(a.questionId)?.type, a.response) })),
        extraAnswers: r.extraAnswers as ExtraAnswer[],
        // No one sees the club's score and note on their own application (as with reviewer notes).
        ...(r.email === own ? { score: null, note: null, scoredBy: null, scoredAt: null } : {
          score: r.score, note: r.note,
          scoredBy: r.scoredBy ? (r.scoredBy.studentProfile ? `${r.scoredBy.studentProfile.firstName} ${r.scoredBy.studentProfile.lastName}` : r.scoredBy.email) : null,
          scoredAt: r.scoredAt?.toISOString() ?? null }),
        // Email status is for people who can send (null for reviewers).
        emailStatus: canImport ? r.emailStatus : null, emailSendCount: canImport ? r.emailSendCount : null,
        lastEmailSentAt: canImport ? r.lastEmailSentAt?.toISOString() ?? null : null,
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
    score: z.number().int().min(1).max(10).nullable(), note: z.string().trim().max(IMPORT_NOTE_CHARS) }).strict().parse(raw);
  if (data.note && wordCount(data.note) > IMPORT_NOTE_WORDS) throw new ActionError(`Keep the note within ${IMPORT_NOTE_WORDS} words.`, "TOO_LONG");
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
  const data = boundedParse(z.object({ clubId: id, importIds: z.array(id).min(1).max(SEND_BATCH), sendWhileClosed: z.boolean().optional() }).strict(), raw);
  const { user } = await requireClubPermission(data.clubId, IMPORT_CAPS);
  if (process.env.COMMUNICATIONS_EMAIL_ENABLED === "false") throw new ActionError("OutClass email is paused right now. Nothing was sent; try again later.", "UNAVAILABLE");
  await auditSupportAction("platform.impersonation.applicant-import.send", data.clubId);
  const result = await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, IMPORT_CAPS, { sharedClubLock: true });
    await assertClubOperational(tx, data.clubId);
    await assertSwitch(tx, data.clubId);
    const club = await tx.club.findUniqueOrThrow({ where: { id: data.clubId }, select: { invitationEmailEnabled: true, applicationOpen: true, applicationDeadline: true } });
    if (!club.invitationEmailEnabled) throw new ActionError("This club has invitation emails turned off. Turn them on in the club's settings to send claim emails.", "FORBIDDEN");
    // Students couldn't submit yet, so the leader has to have seen that (the screen asks, then sends this).
    if (!data.sendWhileClosed && !applicationAvailability(club)) throw new ActionError("Your club’s applications are closed, so students couldn’t submit yet. Nothing was sent. To email them anyway, press Send again.", "INVALID");
    const ids = [...new Set(data.importIds)].sort();
    await tx.$queryRaw`SELECT id FROM "ImportedApplication" WHERE id = ANY(${ids}::text[]) AND "clubId" = ${data.clubId} ORDER BY id FOR UPDATE`;
    const rows = await tx.importedApplication.findMany({ where: { id: { in: ids }, clubId: data.clubId } });
    const applied = await appliedEmails(tx, data.clubId, rows.map(r => r.email)), rejected = await emailsBarredFromReapplying(tx, data.clubId, rows.map(r => r.email));
    const since = new Date(Date.now() - HOUR);
    const [clubSent, clubQueued, senderSent, senderQueued] = await Promise.all([
      tx.auditLog.count({ where: { clubId: data.clubId, action: AUDIT.sent, createdAt: { gte: since } } }),
      tx.importedApplication.count({ where: { clubId: data.clubId, emailStatus: "QUEUED" } }),
      tx.auditLog.count({ where: { actorId: user.id, action: AUDIT.sent, createdAt: { gte: since } } }),
      tx.importedApplication.count({ where: { emailRequestedById: user.id, emailStatus: "QUEUED" } }),
    ]);
    let room = Math.max(0, Math.min(CLUB_SENDS_PER_HOUR - clubSent - clubQueued, SENDER_SENDS_PER_HOUR - senderSent - senderQueued));
    const now = Date.now(), queue: string[] = [];
    let skipped = ids.length - rows.length, limited = 0;
    for (const row of rows) {
      const recent = row.lastEmailSentAt && now - +row.lastEmailSentAt < SEND_COOLDOWN_MS;
      if (row.status !== "PENDING" || row.emailStatus === "QUEUED" || recent || row.emailSendCount >= MAX_SENDS_PER_PERSON || applied.has(row.email) || rejected.has(row.email)) { skipped++; continue; }
      if (!room) { limited++; continue; }
      room--; queue.push(row.id);
    }
    if (queue.length) await tx.importedApplication.updateMany({ where: { id: { in: queue } },
      data: { emailStatus: "QUEUED", emailRequestedById: user.id, emailNextAttemptAt: new Date(), emailAttemptCount: 0, revision: { increment: 1 } } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: AUDIT.send, details: { queued: queue.length, skipped, limited } } });
    return { queued: queue.length, skipped, limited };
  }, { maxWait: 5_000, timeout: 30_000 });
  if (result.queued) after(async () => {
    try { await processApplicationClaimEmails(Math.min(result.queued, 10), data.clubId) }
    catch (error) { console.error(JSON.stringify({ event: "applicant-import.email.background-failed", clubId: data.clubId, code: (error as { code?: string })?.code ?? null })) }
  });
  return result;
}

// ---- Student side ----

type ClaimView = {
  id: string; status: "PENDING" | "CLAIMED" | "ALREADY_APPLIED"; club: { id: string; name: string; logoUrl: string | null }
  submittedAt: string | null; answers: { prompt: string; response: string }[]
  /** Answers that no longer fit the form (a changed choice or limit): shown so the student can re-enter them. */
  reenter: { prompt: string; response: string }[]
  alsoOnForm: ExtraAnswer[]; toAnswer: string[]; applicationId: string | null
};
/** The student's identity, as strong as accepting a club invitation (actions/club-access.ts): a school
 * email proven by mailbox confirmation, under the verified-email policy. */
async function verifiedStudent() {
  const account = await requireAuth({ verifyEmail: true });
  if (!hasConfirmedUniversityEmail(account)) throw new ActionError(verificationRemedyFor(account) === "provider"
    ? "Verify your UVA email to open this application: sign out, then sign in with Microsoft again."
    : "Verify your UVA email to open this application: send yourself a password reset from Account settings, then sign in again.", "FORBIDDEN");
  await prepareVerifiedSchoolAccount(account);
  return account.user;
}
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
/** Imported answers split into those the current form accepts and those it no longer does. */
function fitAnswers(questions: ApplicationQuestion[], answers: ImportedAnswer[], kept: ImportedAnswer[] = []) {
  const current = new Map(questions.map(q => [q.id, q]));
  const fit: ImportedAnswer[] = [], misfit: ImportedAnswer[] = [];
  for (const a of answers) {
    if (!current.has(a.questionId)) continue;
    (Object.keys(answerErrors(questions, [...kept, a], false)).includes(a.questionId) ? misfit : fit).push(a);
  }
  return { fit, misfit, prompt: (id: string) => current.get(id)?.prompt ?? "", type: (id: string) => current.get(id)?.type };
}

async function getImportedApplicationCommand(raw: unknown): Promise<ClaimView> {
  const importId = id.parse(raw);
  const user = await verifiedStudent();
  await auditSupportAction("platform.impersonation.applicant-import.view", importId);
  return prisma.$transaction(async tx => {
    const row = await claimableImport(tx, user.id, importId);
    const questions = await formQuestions(tx, row.clubId) as unknown as ApplicationQuestion[];
    const answers = row.answers as ImportedAnswer[];
    const { fit, misfit, prompt, type } = fitAnswers(questions, answers);
    const answered = new Set(fit.map(a => a.questionId));
    return {
      id: row.id, status: row.status as ClaimView["status"], club: { id: row.club.id, name: row.club.name, logoUrl: row.club.logoUrl },
      submittedAt: row.submittedAt?.toISOString() ?? null,
      answers: fit.map(a => ({ prompt: prompt(a.questionId), response: readable(type(a.questionId), a.response) })),
      reenter: misfit.map(a => ({ prompt: prompt(a.questionId), response: readable(type(a.questionId), a.response) })),
      alsoOnForm: row.extraAnswers as ExtraAnswer[],
      toAnswer: questions.filter(q => !answered.has(q.id) && !misfit.some(m => m.questionId === q.id)).map(q => q.prompt),
      applicationId: row.applicationId,
    };
  }, { timeout: 15_000 });
}

/**
 * Opens the imported answers in the club's normal form, as a draft the student reviews and submits.
 * A student who applied in OutClass before the import keeps that application (ALREADY_APPLIED); one who
 * submitted after it was imported is claiming it (the claim step runs again, in case it failed after
 * that submission). A draft they started keeps its answers; the import fills only the questions it left
 * blank, guarded by the draft's own answers and form version so another tab's save isn't overwritten.
 */
async function startImportedApplicationCommand(raw: unknown) {
  const importId = id.parse(raw);
  const user = await verifiedStudent();
  const plan = await prisma.$transaction(async tx => {
    const hint = await claimableImport(tx, user.id, importId);
    await tx.$queryRaw`SELECT id FROM "ImportedApplication" WHERE id = ${hint.id} FOR UPDATE`;
    const row = await claimableImport(tx, user.id, importId);
    if (row.status !== "PENDING") return { kind: "open" as const, href: row.applicationId ? `/applications?applicationId=${row.applicationId}` : "/applications" };
    const existing = await tx.application.findFirst({ where: { studentId: user.id, clubId: row.clubId, status: { not: "REJECTED" } }, // at most one open per student and club (Application_one_open_per_student_club)
      select: { id: true, status: true, submittedAt: true, answers: { select: { questionId: true, response: true, question: { select: { archivedAt: true } } } } } });
    if (existing && existing.status !== "DRAFTING") {
      if (existing.submittedAt && existing.submittedAt >= row.importedAt) return { kind: "recover" as const, applicationId: existing.id, clubId: row.clubId };
      await tx.importedApplication.update({ where: { id: row.id }, data: { status: "ALREADY_APPLIED", claimedUserId: user.id, claimedAt: new Date(), applicationId: existing.id,
        emailNextAttemptAt: null, ...(row.emailStatus === "QUEUED" ? { emailStatus: "NONE", emailRequestedById: null } : {}), revision: { increment: 1 } } });
      await tx.auditLog.create({ data: { actorId: user.id, clubId: row.clubId, targetId: row.id, action: AUDIT.alreadyApplied, details: { applicationId: existing.id } } });
      return { kind: "already" as const, href: `/applications?applicationId=${existing.id}` };
    }
    const questions = await formQuestions(tx, row.clubId) as unknown as ApplicationQuestion[];
    const current = (existing?.answers ?? []).filter(a => !a.question.archivedAt).map(({ questionId, response }) => ({ questionId, response }));
    const kept = current.filter(a => a.response.trim());
    const filled = new Set(kept.map(a => a.questionId));
    const { fit } = fitAnswers(questions, (row.answers as ImportedAnswer[]).filter(a => !filled.has(a.questionId)), kept);
    return { kind: "draft" as const, clubId: row.clubId, answers: [...kept, ...fit], formVersion: applicationFormVersion(questions as never),
      expectedAnswers: existing ? applicationAnswersKey(current) : undefined };
  }, { timeout: 15_000 });
  if (plan.kind === "open") return { href: plan.href };
  if (plan.kind === "already") return { href: plan.href, alreadyApplied: true };
  if (plan.kind === "recover") {
    await claimImportedApplications(user.id, plan.clubId, plan.applicationId);
    return { href: `/applications?applicationId=${plan.applicationId}` };
  }
  const saved = await saveApplicationDraft({ clubId: plan.clubId, answers: plan.answers, formVersion: plan.formVersion, ...(plan.expectedAnswers !== undefined ? { expectedAnswers: plan.expectedAnswers } : {}) });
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
