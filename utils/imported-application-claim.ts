import { randomUUID } from "node:crypto";
import { prisma } from "@/utils/prisma";
import { hasPermission } from "@/lib/permissions";
import { IMPORT_NOTE_CONTEXT, IMPORT_NOTE_MAX_CHARS, importedNoteBody } from "@/lib/applicant-import-sheet";
import { wordCount } from "@/lib/student-applications";
import { DECISION_NOTE_MAX_WORDS } from "@/lib/decision-sheet";

/**
 * After a student's submission commits (actions/applications.ts), and again when they press "Review and
 * submit" on an import they already submitted: their waiting import for this club becomes CLAIMED.
 * Server-only: never exported from a "use server" module, which would make it callable from the browser.
 *
 * Two transactions. The claim never depends on the score: the club's score and note are carried into the
 * pipeline as a reviewer note only where one is allowed (an active recruitment cycle, a round that isn't
 * blind review, a scorer who still reviews for the club, and within the note limits). Otherwise they stay
 * on the import, which the club still sees under Imported applicants › Claimed.
 */
export async function claimImportedApplications(userId: string, clubId: string, applicationId: string) {
  // Almost no submission has an import waiting: one indexed read, no transaction or lock, keeps the
  // normal submit a single statement (tests/application-single-statement-native.test.cjs).
  const [waitingHint] = await prisma.$queryRaw<{ id: string }[]>`SELECT i.id FROM "ImportedApplication" i JOIN "User" u ON lower(u."email") = i."email"
    WHERE u."id" = ${userId} AND i."clubId" = ${clubId} AND i."status" = 'PENDING' LIMIT 1`;
  if (!waitingHint) return [];
  const claimed = await prisma.$transaction(async tx => {
    const [account] = await tx.$queryRaw<{ email: string }[]>`SELECT lower("email") AS email FROM "User" WHERE "id" = ${userId}`;
    if (!account) return [];
    const app = await tx.application.findFirst({ where: { id: applicationId, studentId: userId, clubId, status: { not: "DRAFTING" } }, select: { id: true } });
    if (!app) return [];
    const waiting = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ImportedApplication" WHERE "clubId" = ${clubId} AND email = ${account.email} AND status = 'PENDING' ORDER BY id FOR UPDATE`;
    const done: string[] = [];
    for (const { id } of waiting) {
      const row = await tx.importedApplication.findUniqueOrThrow({ where: { id } });
      await tx.importedApplication.update({ where: { id }, data: { status: "CLAIMED", claimedUserId: userId, claimedAt: new Date(), applicationId: app.id,
        emailNextAttemptAt: null, ...(row.emailStatus === "QUEUED" ? { emailStatus: "NONE", emailRequestedById: null } : {}), revision: { increment: 1 } } });
      await tx.auditLog.create({ data: { actorId: userId, clubId, targetId: id, action: "applicant-import.claim", details: { applicationId: app.id } } });
      done.push(id);
    }
    return done;
  }, { maxWait: 5_000, timeout: 15_000 });
  for (const importId of claimed) {
    try { await carryScore(importId, clubId, applicationId); }
    catch (error) { console.error(JSON.stringify({ event: "applicant-import.score-carry.failed", importId, applicationId, code: (error as { code?: string })?.code ?? null })); }
  }
  return claimed;
}

async function carryScore(importId: string, clubId: string, applicationId: string) {
  await prisma.$transaction(async tx => {
    const row = await tx.importedApplication.findUniqueOrThrow({ where: { id: importId } });
    if (!row.scoredById || (row.score === null && !row.note)) return;
    const body = importedNoteBody(row.score, row.note);
    const app = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, select: { roundId: true, recruitmentCycleId: true, round: { select: { anonymousReview: true } } } });
    const scorer = await tx.clubMember.findUnique({ where: { userId_clubId: { userId: row.scoredById, clubId } } });
    const stillReviews = !!scorer && scorer.status === "ACTIVE" && hasPermission(scorer, "applications.review") && hasPermission(scorer, "applicants.identify");
    if (!app.recruitmentCycleId || app.round.anonymousReview || !stillReviews || wordCount(body) > DECISION_NOTE_MAX_WORDS || body.length > IMPORT_NOTE_MAX_CHARS) {
      await tx.auditLog.create({ data: { actorId: row.scoredById, clubId, targetId: importId, action: "applicant-import.score-kept-on-import",
        details: { applicationId, reason: !app.recruitmentCycleId ? "no-cycle" : app.round.anonymousReview ? "blind-round" : !stillReviews ? "scorer-left" : "too-long" } } });
      return;
    }
    const history = [{ revision: 1, requestId: randomUUID(), body, interactionContext: IMPORT_NOTE_CONTEXT, actorId: row.scoredById, at: new Date().toISOString(), removed: false, reason: "" }];
    await tx.applicantObservation.create({ data: { id: randomUUID(), applicationId, authorId: row.scoredById, clubId, cycleId: app.recruitmentCycleId, roundId: app.roundId,
      kind: "ADDITIONAL", anonymousReview: false, body, interactionContext: IMPORT_NOTE_CONTEXT, revision: 1, history } });
  }, { maxWait: 5_000, timeout: 15_000 });
}
