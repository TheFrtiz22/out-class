import { randomUUID } from "node:crypto";
import { prisma } from "@/utils/prisma";
import { IMPORT_NOTE_CONTEXT, IMPORT_NOTE_MAX_CHARS } from "@/lib/applicant-import-sheet";

/**
 * Called after a student's submission commits (actions/applications.ts): their waiting import for this
 * club, if any, becomes CLAIMED, and the club's score and note become a reviewer observation on the new
 * application. Its own transaction: a failure here never undoes the submission (the import then stays
 * in the waiting list flagged "Applied in OutClass", where a leader can withdraw it).
 */
/** Server-only: never exported from a "use server" module, which would make it callable from the browser. */
export async function claimImportedApplications(userId: string, clubId: string, applicationId: string) {
  await prisma.$transaction(async tx => {
    const account = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!account) return;
    const email = account.email.toLowerCase();
    const waiting = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ImportedApplication" WHERE "clubId" = ${clubId} AND email = ${email} AND status = 'PENDING' FOR UPDATE`;
    if (!waiting.length) return;
    const app = await tx.application.findFirst({ where: { id: applicationId, studentId: userId, clubId, status: { not: "DRAFTING" } }, select: { id: true, roundId: true, recruitmentCycleId: true, round: { select: { anonymousReview: true } } } });
    if (!app) return;
    for (const { id: importId } of waiting) {
      const row = await tx.importedApplication.findUniqueOrThrow({ where: { id: importId } });
      await tx.importedApplication.update({ where: { id: row.id }, data: { status: "CLAIMED", claimedUserId: userId, claimedAt: new Date(), applicationId: app.id,
        emailStatus: row.emailStatus === "QUEUED" ? "NONE" : row.emailStatus, emailNextAttemptAt: null, ...(row.emailStatus === "QUEUED" ? { emailRequestedById: null } : {}), revision: { increment: 1 } } });
      if (row.scoredById && (row.score !== null || row.note)) {
        const body = [row.score !== null ? `Score before the student claimed: ${row.score}/10.` : "", row.note ?? ""].filter(Boolean).join(" ").slice(0, IMPORT_NOTE_MAX_CHARS);
        const observationId = randomUUID();
        const history = [{ revision: 1, requestId: randomUUID(), body, interactionContext: IMPORT_NOTE_CONTEXT, actorId: row.scoredById, at: new Date().toISOString(), removed: false, reason: "" }];
        await tx.applicantObservation.create({ data: { id: observationId, applicationId: app.id, authorId: row.scoredById, clubId, cycleId: app.recruitmentCycleId, roundId: app.roundId,
          kind: "ADDITIONAL", anonymousReview: app.round.anonymousReview, body, interactionContext: IMPORT_NOTE_CONTEXT, revision: 1, history } });
      }
      await tx.auditLog.create({ data: { actorId: userId, clubId, targetId: row.id, action: "applicant-import.claim", details: { applicationId: app.id, carriedScore: row.score !== null || !!row.note } } });
    }
  }, { maxWait: 5_000, timeout: 15_000 });
}

