"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { auditSupportAction } from "@/utils/support-audit";
import { ActionError, actionResult } from "@/lib/action-result";
import { canRemoveAttendance } from "@/lib/permissions";

const input = z.object({ clubId: z.string().uuid(), meetingId: z.string().uuid(), attendanceId: z.string().uuid() }).strict();

/**
 * Takes one mistaken record off a meeting's attendance, for example someone marked present by a mistyped
 * sign-in sheet. One record per call, chosen by a leader on the meeting's page; nothing else removes
 * attendance, and a sign-in sheet still only adds. The person can scan the code or be uploaded again.
 * Who may: canRemoveAttendance (lib/permissions.ts), checked again under the club's lock. The audit row
 * keeps who removed whom and the original time, so a removal can be traced and put back.
 */
async function removeMeetingAttendanceCommand(raw: unknown): Promise<{ removed: true }> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, ["meetings.attendance"]);
  await auditSupportAction("platform.impersonation.attendance.remove", data.clubId);
  await prisma.$transaction(async tx => {
    // Check-in's lock order: club (shared; membership and suspension changes wait), then the meeting.
    const member = await authorizeClubTransaction(tx, data.clubId, user.id, ["meetings.attendance"], { sharedClubLock: true });
    if (!canRemoveAttendance(member)) throw new ActionError("You can see attendance but not change it. Ask a club owner for access.", "FORBIDDEN");
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id=${data.meetingId} AND "clubId"=${data.clubId} FOR SHARE`;
    const where = { id: data.attendanceId, eventId: data.meetingId, event: { clubId: data.clubId } };
    const record = await tx.eventAttendance.findFirst({ where, select: { studentId: true, checkedInAt: true } });
    // Two leaders, or a double press: only one delete counts, and the other is told.
    if (!record || (await tx.eventAttendance.deleteMany({ where })).count !== 1)
      throw new ActionError("This person is no longer on the list. Refresh to see the latest attendance.", "NOT_FOUND");
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.meetingId, action: "meeting.attendance.remove",
      details: { attendanceId: data.attendanceId, studentId: record.studentId, checkedInAt: record.checkedInAt.toISOString() } } });
  });
  revalidatePath("/", "layout");
  return { removed: true };
}

export async function removeMeetingAttendance(raw: unknown) {
  return actionResult(() => removeMeetingAttendanceCommand(raw), "removeMeetingAttendance");
}
