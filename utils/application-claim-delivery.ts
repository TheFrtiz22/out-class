import { Prisma } from "@prisma/client";
import { prisma } from "@/utils/prisma";
import { invitationEmailConfig, sendApplicationClaimEmail } from "@/utils/email";
import { optionalEmailAllowed } from "@/lib/communications-policy";
import { hasPermission } from "@/lib/permissions";
import { emailsBarredFromReapplying } from "@/lib/recruitment-cycle";

/**
 * Claim emails for imported applications (ImportedApplication.emailStatus = QUEUED), queued only when a
 * leader presses Send (actions/applicant-import.ts). Run right after Send and by the invitation-delivery
 * cron. Like club invitations (utils/invitation-delivery.ts), an email is sent at most once per Send:
 * each row is leased (attempt counted) in a short transaction, sent outside any transaction, then marked
 * SENT. A row found still leased by a later run (a crash, a timeout or a lost reply after the send) is
 * marked FAILED rather than emailed again; the leader can press Send once more.
 * Nothing is sent, and no row is touched, while email is paused or not configured. A rejected mail
 * login stops the run and puts the row back. Suspended clubs, clubs with invitation emails off,
 * senders who no longer hold the import permission, withdrawn or claimed imports, students the club
 * rejected this cycle, and people who turned invitation emails off are never sent to.
 */
const LEASE_MS = 15 * 60_000, RETRY_LOGIN_MS = 15 * 60_000;
const emptyFilter = Prisma.empty;
const clubFilter = (clubId: string) => Prisma.sql`AND i."clubId" = ${clubId}`;
const log = (event: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ event: `applicant-import.email.${event}`, ...fields }));

export async function processApplicationClaimEmails(limit = 10, clubId?: string, deadline = Date.now() + 25_000) {
  if (process.env.COMMUNICATIONS_EMAIL_ENABLED === "false") return { sent: 0, failed: 0, cancelled: 0, paused: true };
  try { invitationEmailConfig(); } catch { log("not-configured", {}); return { sent: 0, failed: 0, cancelled: 0, paused: true }; }
  let sent = 0, failed = 0, cancelled = 0;
  for (let i = 0; i < limit && Date.now() < deadline; i++) {
    const leased = await prisma.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id FROM "ImportedApplication" i JOIN "Club" c ON c.id = i."clubId" AND c."suspendedAt" IS NULL
        WHERE i."emailStatus" = 'QUEUED' AND i."emailNextAttemptAt" <= now() ${clubId ? clubFilter(clubId) : emptyFilter}
        ORDER BY i."emailNextAttemptAt" LIMIT 1 FOR UPDATE OF i SKIP LOCKED`;
      if (!row) return null;
      const current = await tx.importedApplication.findUniqueOrThrow({ where: { id: row.id }, include: { club: { select: { name: true, logoUrl: true, invitationEmailEnabled: true, applicationOpen: true, applicationDeadline: true, applicationDeadlineTimezone: true } } } });
      const stop = async (reason: string, status: "NONE" | "FAILED") => {
        await tx.importedApplication.update({ where: { id: current.id }, data: { emailStatus: status, emailNextAttemptAt: null, emailRequestedById: null } });
        await tx.auditLog.create({ data: { actorId: current.emailRequestedById!, clubId: current.clubId, targetId: current.id, action: "club.applicant-import.email.not-sent", details: { reason } } });
        return { stopped: reason, status } as const;
      };
      if (current.status !== "PENDING") return stop("closed", "NONE");
      if (current.emailAttemptCount >= 1) return stop("uncertain", "FAILED");
      if (!current.club.invitationEmailEnabled) return stop("club-emails-off", "FAILED");
      // Rejected since Send was pressed: they couldn't submit it.
      if ((await emailsBarredFromReapplying(tx, current.clubId, [current.email])).size) return stop("rejected", "NONE");
      const sender = await tx.clubMember.findUnique({ where: { userId_clubId: { userId: current.emailRequestedById!, clubId: current.clubId } } });
      if (!sender || sender.status !== "ACTIVE" || !hasPermission(sender, "applicants.import")) return stop("sender-lost-access", "FAILED");
      // An exact, index-friendly match on the lower-cased email (no pattern matching).
      const [match] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE lower("email") = ${current.email} LIMIT 1`;
      const person = match ? await tx.user.findUnique({ where: { id: match.id }, select: { disabledAt: true, notificationPreferences: true, timezone: true } }) : null;
      if (person?.disabledAt || (person && !optionalEmailAllowed(person.notificationPreferences ?? null, "INVITATION"))) return stop("recipient-opted-out", "FAILED");
      await tx.importedApplication.update({ where: { id: current.id }, data: { emailAttemptCount: { increment: 1 }, emailNextAttemptAt: new Date(Date.now() + LEASE_MS) } });
      return { row: current, timeZone: person?.timezone ?? null } as const;
    });
    if (!leased) break;
    if ("stopped" in leased) { if (leased.status === "FAILED") failed++; else cancelled++; continue; }
    const { row, timeZone } = leased;
    try {
      await sendApplicationClaimEmail({ recipient: row.email, importId: row.id, organizationName: row.club.name, organizationLogoUrl: row.club.logoUrl,
        applicationOpen: row.club.applicationOpen, applicationDeadline: row.club.applicationDeadline, timeZone: timeZone ?? row.club.applicationDeadlineTimezone, deliveryKey: `${row.id}-${row.emailSendCount + 1}` });
    } catch (error) {
      const code = error && typeof error === "object" && "responseCode" in error ? Number(error.responseCode) : 0;
      if (code === 530 || code === 535) {
        // The mail login was refused: nothing was sent. Put the row back and stop this run.
        await prisma.importedApplication.updateMany({ where: { id: row.id, emailStatus: "QUEUED" }, data: { emailAttemptCount: 0, emailNextAttemptAt: new Date(Date.now() + RETRY_LOGIN_MS) } });
        log("login-refused", { importId: row.id, code });
        break;
      }
      // Rejected by the provider, or unknown (a timeout may still have delivered): never resend automatically.
      await prisma.importedApplication.updateMany({ where: { id: row.id, emailStatus: "QUEUED" }, data: { emailStatus: "FAILED", emailNextAttemptAt: null, emailRequestedById: null } });
      log("failed", { importId: row.id, code: code || null });
      failed++;
      continue;
    }
    sent++;
    // Recorded after the send; if this fails, the next run finds the row still leased and marks it FAILED
    // without sending again.
    try {
      await prisma.$transaction(async tx => {
        await tx.importedApplication.updateMany({ where: { id: row.id, emailStatus: "QUEUED" },
          data: { emailStatus: "SENT", emailNextAttemptAt: null, lastEmailSentAt: new Date(), emailSendCount: { increment: 1 }, emailAttemptCount: 0 } });
        await tx.auditLog.create({ data: { actorId: row.emailRequestedById!, clubId: row.clubId, targetId: row.id, action: "club.applicant-import.email.sent", details: {} } });
      });
    } catch (error) { log("record-failed", { importId: row.id, code: (error as { code?: string })?.code ?? null }); }
  }
  return { sent, failed, cancelled };
}
