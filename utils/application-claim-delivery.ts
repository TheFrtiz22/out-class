import { Prisma } from "@prisma/client";
import { prisma } from "@/utils/prisma";
import { sendApplicationClaimEmail } from "@/utils/email";
import { optionalEmailAllowed } from "@/lib/communications-policy";

/**
 * Claim emails for imported applications (ImportedApplication.emailStatus = QUEUED), queued only when a
 * leader presses Send (actions/applicant-import.ts). Run right after Send and by the invitation-delivery
 * cron. Each row is leased before SMTP (attempt counted, next try 15 minutes out) inside a short
 * transaction, sent outside any transaction, then marked SENT. A crash between the send and the mark
 * can repeat one email after the lease; a provider rejection fails the row; three uncertain attempts
 * fail it. Suspended clubs, withdrawn or claimed imports, and people who turned invitation emails off
 * are never sent to.
 */
const LEASE_MS = 15 * 60_000, MAX_ATTEMPTS = 3;
const emptyFilter = Prisma.empty;
const prismaClubFilter = (clubId: string) => Prisma.sql`AND i."clubId" = ${clubId}`;

export async function processApplicationClaimEmails(limit = 10, clubId?: string) {
  if (process.env.COMMUNICATIONS_EMAIL_ENABLED === "false") return { sent: 0, failed: 0, cancelled: 0, paused: true };
  let sent = 0, failed = 0, cancelled = 0;
  const started = Date.now();
  for (let i = 0; i < limit && Date.now() - started < 25_000; i++) {
    const leased = await prisma.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id FROM "ImportedApplication" i JOIN "Club" c ON c.id = i."clubId" AND c."suspendedAt" IS NULL
        WHERE i."emailStatus" = 'QUEUED' AND i."emailNextAttemptAt" <= now() ${clubId ? prismaClubFilter(clubId) : emptyFilter}
        ORDER BY i."emailNextAttemptAt" LIMIT 1 FOR UPDATE OF i SKIP LOCKED`;
      if (!row) return null;
      const current = await tx.importedApplication.findUniqueOrThrow({ where: { id: row.id }, include: { club: { select: { name: true, logoUrl: true } } } });
      const stop = (reason: string) => tx.importedApplication.update({ where: { id: current.id }, data: { emailStatus: "NONE", emailNextAttemptAt: null, emailRequestedById: null } }).then(() => ({ stopped: reason }) as const);
      if (current.status !== "PENDING") return stop("closed");
      const person = await tx.user.findFirst({ where: { email: { equals: current.email, mode: "insensitive" } }, select: { disabledAt: true, notificationPreferences: true } });
      if (person?.disabledAt || (person && !optionalEmailAllowed(person.notificationPreferences ?? null, "INVITATION"))) return stop("opted-out");
      if (current.emailAttemptCount >= MAX_ATTEMPTS) {
        await tx.importedApplication.update({ where: { id: current.id }, data: { emailStatus: "FAILED", emailNextAttemptAt: null, emailRequestedById: null } });
        return { stopped: "failed" } as const;
      }
      await tx.importedApplication.update({ where: { id: current.id }, data: { emailAttemptCount: { increment: 1 }, emailNextAttemptAt: new Date(Date.now() + LEASE_MS) } });
      return { row: current } as const;
    });
    if (!leased) break;
    if ("stopped" in leased) { if (leased.stopped === "failed") failed++; else cancelled++; continue; }
    const { row } = leased;
    try {
      await sendApplicationClaimEmail({ recipient: row.email, importId: row.id, organizationName: row.club.name, organizationLogoUrl: row.club.logoUrl, deliveryKey: `${row.id}-${row.emailSendCount + 1}` });
      await prisma.$transaction(async tx => {
        const now = new Date();
        // Only if still leased by this run: a withdrawal meanwhile already set NONE.
        const done = await tx.importedApplication.updateMany({ where: { id: row.id, emailStatus: "QUEUED" },
          data: { emailStatus: "SENT", emailNextAttemptAt: null, lastEmailSentAt: now, emailSendCount: { increment: 1 }, emailAttemptCount: 0 } });
        await tx.auditLog.create({ data: { actorId: row.emailRequestedById!, clubId: row.clubId, targetId: row.id, action: "club.applicant-import.email.sent", details: { recorded: done.count === 1 } } });
      });
      sent++;
    } catch (error) {
      const code = error && typeof error === "object" && "responseCode" in error ? Number(error.responseCode) : 0;
      if (code >= 400 && code < 600) {
        await prisma.importedApplication.updateMany({ where: { id: row.id, emailStatus: "QUEUED" }, data: { emailStatus: "FAILED", emailNextAttemptAt: null, emailRequestedById: null } });
        failed++;
      }
      // Anything else stays leased and is retried after the lease, up to MAX_ATTEMPTS.
    }
  }
  return { sent, failed, cancelled };
}

