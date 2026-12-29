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
import { resolveAccountSchool } from "@/utils/school-scope";
import { ActionError, actionResult } from "@/lib/action-result";
import { ATTENDANCE_SHEET_IMPORT_PERMISSIONS, isActiveMembership } from "@/lib/permissions";
import { canReadMeeting } from "@/lib/meetings";
import {
  ATTENDANCE_SHEET_MAX_BYTES, attendanceSheetPlanKey, attendanceSheetRows, attendanceSheetSummary, classifyAttendanceSheet, parseAttendanceSheet,
  type AttendanceInputRow, type AttendancePerson, type AttendanceSheetRow,
} from "@/lib/attendance-sheet";
import { isAlumniProfile } from "@/lib/graduation";

/**
 * Attendance from a sign-in sheet (lib/attendance-sheet.ts), for members with "meetings.attendance"
 * in clubs with the csvExport switch on. Preview reads only. Confirm classifies the same file again
 * under check-in's lock order (club, meeting, then each person's account, shared), refuses if anything changed
 * since the preview, and marks each ready person present as a QR check-in would: one EventAttendance
 * row per person, at the meeting's start time. It only adds; nothing is removed or changed. Each person
 * must be someone check-in would admit to this meeting (actions/meetings.ts checkInMeeting): a member
 * for a members-only meeting, otherwise a student at the club's school, and never an alumni account.
 * Accounts at another school are reported as not found. The preview shows back only what the sheet
 * said (no profile names, membership or review status) and sends no account IDs to the browser. For a
 * person it would mark present, it also says whether the typed name fits the account, yes or no, so a
 * mistyped ID is caught; the rule is the same for everyone.
 * Sheets are accepted from the meeting's start until UPLOAD_DAYS after its end (or start), every
 * preview and confirm is audited, and each account may run RATE_LIMIT of them an hour.
 */
const UPLOAD_DAYS = 14, DAY = 86_400_000, RATE_LIMIT = 30, HOUR = 3_600_000;
const AUDIT = "meeting.attendance.sheet-import", PREVIEW_AUDIT = "meeting.attendance.sheet-preview";
// A president-granted upload (lib/permissions.ts OWNER_DELEGATED_PERMISSIONS) plus meeting attendance.
const caps = ATTENDANCE_SHEET_IMPORT_PERMISSIONS;
const input = z.object({
  clubId: z.string().uuid(), meetingId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(ATTENDANCE_SHEET_MAX_BYTES),
}).strict();
const confirmInput = input.extend({ planKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

export type AttendanceSheetPreview = { meeting: string; rows: AttendanceSheetRow[]; summary: ReturnType<typeof attendanceSheetSummary>; planKey: string };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Uploads are audited; the audit rows are the rate limit, so it holds across server instances. */
async function assertUnderRateLimit(userId: string) {
  const recent = await prisma.auditLog.count({ where: { actorId: userId, action: { in: [AUDIT, PREVIEW_AUDIT] }, createdAt: { gte: new Date(Date.now() - HOUR) } } });
  if (recent >= RATE_LIMIT) throw new ActionError("Too many sign-in sheet uploads in the last hour. Try again later.", "RATE_LIMITED");
}
export type AttendanceSheetResult = { marked: number };

async function classify(tx: AppTransactionClient, clubId: string, meetingId: string, userId: string, rows: AttendanceInputRow[], lock: boolean) {
  await authorizeClubTransaction(tx, clubId, userId, caps, lock ? { sharedClubLock: true } : { readOnly: true });
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Sign-in sheet uploads aren't turned on for this club yet.", "FORBIDDEN");
  if (lock) { await assertClubOperational(tx, clubId); await tx.$queryRaw`SELECT id FROM "Event" WHERE id=${meetingId} AND "clubId"=${clubId} FOR SHARE`; }
  const meeting = await tx.meeting.findFirst({ where: { id: meetingId, clubId }, include: { publication: true, club: { select: { schoolId: true } } } });
  if (!meeting) throw new ActionError("Meeting unavailable. Reload the meetings list.", "NOT_FOUND");
  if (+meeting.date > Date.now()) throw new ActionError("This meeting hasn't started yet. Upload its sign-in sheet after it begins.", "INVALID");
  if (+(meeting.endDate ?? meeting.date) + UPLOAD_DAYS * DAY < Date.now()) throw new ActionError(`Sign-in sheets can be uploaded up to ${UPLOAD_DAYS} days after a meeting ends.`, "INVALID");
  const ids = [...new Set(rows.map(r => r.computingId.toLowerCase()).filter(Boolean))], emails = [...new Set(rows.map(r => r.email.toLowerCase()).filter(Boolean))];
  const or = [...(ids.length ? [{ studentProfile: { is: { computingId: { in: ids, mode: "insensitive" as const } } } }] : []), ...(emails.length ? [{ email: { in: emails, mode: "insensitive" as const } }] : [])];
  const found = or.length ? await tx.user.findMany({ where: { disabledAt: null, OR: or }, select: { id: true } }) : [];
  // Check-in's order (club, meeting, then the person's account). Shared locks: an account can't be
  // disabled or deleted mid-upload and a QR check-in for that person (FOR UPDATE on their own row)
  // waits its turn, yet two uploads never block each other. authorizeClubTransaction already holds the
  // uploader's row FOR SHARE, so an exclusive lock here deadlocked two uploads listing each other's
  // leader (native test). The unique (eventId, studentId) row and skipDuplicates keep attendance single.
  const lockIds = found.map(u => u.id).sort();
  if (lock && lockIds.length) await tx.$queryRaw`SELECT id FROM "User" WHERE id=ANY(${lockIds}::text[]) ORDER BY id FOR SHARE`;
  const users = found.length ? await tx.user.findMany({ where: { id: { in: found.map(u => u.id) }, disabledAt: null },
    select: { id: true, email: true, studentProfile: { select: { computingId: true, graduatedAt: true, firstName: true, lastName: true } },
      memberships: { where: { clubId } }, attendances: { where: { eventId: meetingId }, select: { id: true } } } }) : [];
  const byComputingId = new Map<string, AttendancePerson>(), byEmail = new Map<string, AttendancePerson>();
  for (const u of users) {
    const membership = u.memberships[0] ?? null;
    // Another school's account is reported exactly like no account: the sheet never reveals who exists elsewhere.
    if (!isActiveMembership(membership) && (await resolveAccountSchool(u.id, tx)).id !== meeting.club.schoolId) continue;
    // Check-in refuses alumni accounts (assertNotAlumni) and non-members at members-only meetings.
    const refusal = isAlumniProfile(u.studentProfile) ? "They've graduated; alumni accounts can't check in."
      : canReadMeeting(meeting, membership) ? null : "This meeting is for members, and they aren't an active member.";
    const person: AttendancePerson = { userId: u.id, attended: u.attendances.length > 0, refusal,
      // Compared with the typed name on the server (signInNameDiffers); attendanceSheetRows never sends it.
      name: u.studentProfile ? { first: u.studentProfile.firstName, last: u.studentProfile.lastName } : null };
    byEmail.set(u.email.toLowerCase(), person);
    if (u.studentProfile?.computingId) byComputingId.set(u.studentProfile.computingId.toLowerCase(), person);
  }
  return { meeting, preview: classifyAttendanceSheet(rows, { byComputingId, byEmail }) };
}

async function previewAttendanceSheetCommand(raw: unknown): Promise<AttendanceSheetPreview> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseAttendanceSheet(data.csv);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.attendance-sheet.preview", data.clubId);
  const result = await prisma.$transaction(async tx => {
    const { meeting, preview } = await classify(tx, data.clubId, data.meetingId, user.id, rows, false);
    return { meetingId: meeting.id, preview: { meeting: meeting.title, rows: attendanceSheetRows(preview), summary: attendanceSheetSummary(preview), planKey: hash(attendanceSheetPlanKey(preview)) } };
  }, { timeout: 20000 });
  await prisma.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: result.meetingId, action: PREVIEW_AUDIT,
    details: { fileHash: hash(data.csv), filename: data.filename, rows: result.preview.rows.length, ...result.preview.summary } } });
  return result.preview;
}

async function confirmAttendanceSheetCommand(raw: unknown): Promise<AttendanceSheetResult> {
  const data = confirmInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseAttendanceSheet(data.csv);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.attendance-sheet.confirm", data.clubId);
  const result = await prisma.$transaction(async tx => {
    const { meeting, preview } = await classify(tx, data.clubId, data.meetingId, user.id, rows, true);
    if (hash(attendanceSheetPlanKey(preview)) !== data.planKey) throw new ActionError("Some people's attendance or membership changed since the preview. Nothing was marked; check the sheet again.", "STALE");
    const ready = preview.filter(r => r.status === "READY");
    if (!ready.length) throw new ActionError("No one on the sheet is ready to mark present.", "INVALID");
    // Present as of the meeting's start: the sheet records who came, not when they signed.
    const marked = await tx.eventAttendance.createMany({ data: ready.map(r => ({ eventId: meeting.id, studentId: r.userId!, checkedInAt: meeting.date })), skipDuplicates: true });
    const summary = attendanceSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: meeting.id, action: AUDIT,
      details: { fileHash: hash(data.csv), filename: data.filename, rows: preview.length, marked: marked.count, already: summary.already, problems: summary.problems } } });
    return { marked: marked.count };
  }, { maxWait: 5_000, timeout: 30_000 });
  revalidatePath("/", "layout");
  return result;
}

export async function previewAttendanceSheet(raw: unknown) {
  return actionResult(() => previewAttendanceSheetCommand(raw), "previewAttendanceSheet");
}
export async function confirmAttendanceSheet(raw: unknown) {
  return actionResult(() => confirmAttendanceSheetCommand(raw), "confirmAttendanceSheet");
}
