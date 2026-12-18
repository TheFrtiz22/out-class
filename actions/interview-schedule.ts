"use server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { clubWriteTransaction } from "@/utils/club-write-transaction";
import { auditSupportAction } from "@/utils/support-audit";
import { clubHasFeature } from "@/utils/club-features";
import { ActionError, actionResult } from "@/lib/action-result";
import { activeMemberWhere } from "@/lib/permissions";
import { interviewCapabilities } from "@/lib/interview-access";
import { anonymousApplicantLabel } from "@/lib/anonymous-review";
import { resolveTimeZone } from "@/lib/time-format";
import { lockSchedulingPeople } from "@/utils/panel-publication";
import { assertOfficialPanelConflicts } from "@/utils/official-panel-conflicts";
import { syncBookingPanel } from "@/utils/interview-scheduling-access";
import { notifyInterviewBookingChange } from "@/utils/interview-assignment-notifications";
import {
  SCHEDULE_IMPORT_BOOKING_ACTION, SCHEDULE_IMPORT_ROOM_ACTION, SCHEDULE_SHEET_MAX_BYTES, classifyScheduleSheet, parseScheduleSheet,
  readScheduleTimes, scheduleRoomKey, scheduleSheetPlanKey, scheduleSheetSummary, scheduleWhen, scheduleWrites, splitInterviewers,
  type ScheduleBusy, type ScheduleCandidate, type ScheduleInputRow, type ScheduleMember, type SchedulePreviewRow,
} from "@/lib/interview-schedule-sheet";

/**
 * Interview schedule upload (lib/interview-schedule-sheet.ts). Owners only: confirming books each ready
 * applicant into an OutClass interview room whose approved panel is that row's interviewers, the same
 * room-level approval approveInterviewRoomPanel records, so the upload is the owner's approval.
 * Preview reads only. Confirm classifies the same file again under the booking locks (club, people,
 * applications), refuses if anything changed since the preview, then writes. Applicants are not
 * notified (the club already told them their time); interviewers get the usual assignment notice.
 * Imported rooms and bookings are marked by audit rows, so a later upload can move them, and never
 * touches a time an applicant booked themselves.
 */
const caps = ["interviews.manage", "applicants.identify"] as const;
const input = z.object({
  clubId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(SCHEDULE_SHEET_MAX_BYTES),
}).strict();
const confirmInput = input.extend({ planKey: z.string().max(400_000) }).strict();

export type InterviewSchedulePreview = { rows: SchedulePreviewRow[]; summary: ReturnType<typeof scheduleSheetSummary>; planKey: string; timezone: string };
export type InterviewScheduleResult = { booked: number; moved: number; rooms: number };

type Prepared = Awaited<ReturnType<typeof prepare>>;
/** Applications and interviewers the file names, read before any lock so the people can be locked first. */
async function prepare(tx: AppTransactionClient, clubId: string, rows: ScheduleInputRow[]) {
  const ids = [...new Set(rows.map(row => row.outclassId.toLowerCase()).filter(id => /^[0-9a-f-]{36}$/.test(id)))];
  const computingIds = [...new Set(rows.map(row => row.computingId.trim().toLowerCase()).filter(Boolean))];
  const or = [...(ids.length ? [{ id: { in: ids } }] : []), ...(computingIds.length ? [{ student: { studentProfile: { is: { computingId: { in: computingIds, mode: "insensitive" as const } } } } }] : [])];
  const apps = or.length ? await tx.application.findMany({ where: { clubId, status: { not: "DRAFTING" }, OR: or }, select: { id: true, studentId: true } }) : [];
  const emails = [...new Set(rows.flatMap(row => splitInterviewers(row.interviewers)))];
  const members = emails.length ? await tx.clubMember.findMany({ where: { clubId, ...activeMemberWhere, user: { disabledAt: null, email: { in: emails, mode: "insensitive" } } },
    include: { user: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } }) : [];
  return { apps, members };
}

async function classify(tx: AppTransactionClient, clubId: string, userId: string, rows: ScheduleInputRow[], lock: boolean) {
  const member = await authorizeClubTransaction(tx, clubId, userId, caps, lock ? { sharedClubLock: true } : { readOnly: true });
  // Owners who still hold interview rights (not one kept only to hand over the club), as panel approval requires.
  if (!interviewCapabilities(member).manageGrants) throw new ActionError("Only club owners can upload an interview schedule, because the upload approves the interview panels.", "FORBIDDEN");
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("Interview schedule uploads aren't turned on for this club yet.", "FORBIDDEN");
  const reader = await tx.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const zone = resolveTimeZone(reader?.timezone);
  const { apps: found, members: memberRows }: Prepared = await prepare(tx, clubId, rows);
  if (lock) {
    // Booking's lock order (reserveInterview): people, then applications, then sessions.
    await lockSchedulingPeople(tx, { exclusive: [...found.map(app => app.studentId), ...memberRows.map(m => m.userId)] });
    if (found.length) await tx.$queryRaw`SELECT id FROM "Application" WHERE "clubId"=${clubId} AND id=ANY(${found.map(app => app.id)}::text[]) ORDER BY id FOR UPDATE`;
  }
  const appIds = found.map(app => app.id);
  const apps = appIds.length ? await tx.application.findMany({ where: { clubId, id: { in: appIds } },
    select: { id: true, status: true, roundId: true, studentId: true,
      round: { select: { name: true, type: true, anonymousReview: true, archivedAt: true } },
      student: { select: { studentProfile: { select: { firstName: true, lastName: true, computingId: true } } } },
      bookings: { select: { id: true, roundId: true, slotId: true, slot: { select: { startTime: true, endTime: true, roomId: true,
        room: { select: { id: true, roundId: true, name: true, location: true, panelMemberIds: true, approvedPanelMemberIds: true } } } } } } } }) : [];
  const bookingIds = apps.flatMap(app => app.bookings.map(b => b.id));
  const imported = new Set(bookingIds.length ? (await tx.auditLog.findMany({ where: { clubId, action: SCHEDULE_IMPORT_BOOKING_ACTION, targetId: { in: bookingIds } }, select: { targetId: true } })).map(a => a.targetId) : []);
  const roomKeyOf = (room: { roundId: string; name: string; location: string; panelMemberIds: string[]; approvedPanelMemberIds: string[] }) =>
    scheduleRoomKey(room.roundId, room.name, room.location, room.approvedPanelMemberIds.filter(id => room.panelMemberIds.includes(id)));
  const candidates: ScheduleCandidate[] = apps.map(app => {
    const profile = app.student.studentProfile, anonymous = app.round.anonymousReview;
    const booking = app.bookings.find(b => b.roundId === app.roundId);
    return { id: app.id, status: app.status, roundId: app.roundId, roundName: app.round.name, roundType: app.round.type, roundAnonymous: anonymous, roundArchived: !!app.round.archivedAt,
      label: anonymous ? anonymousApplicantLabel(app.id) : profile ? `${profile.firstName} ${profile.lastName}` : "Applicant",
      computingId: anonymous ? null : profile?.computingId ?? null, studentId: app.studentId,
      booking: booking ? { id: booking.id, slotId: booking.slotId, roomId: booking.slot.roomId, start: booking.slot.startTime, end: booking.slot.endTime,
        imported: imported.has(booking.id), roomKey: booking.slot.room ? roomKeyOf(booking.slot.room) : null } : null };
  });
  const members = new Map<string, ScheduleMember>(memberRows.map(m => [m.user.email.toLowerCase(), {
    id: m.id, userId: m.userId, email: m.user.email.toLowerCase(),
    name: m.user.studentProfile ? `${m.user.studentProfile.firstName} ${m.user.studentProfile.lastName}` : m.user.email,
    eligible: interviewCapabilities(m).participate }]));
  const busy = await commitments(tx, clubId, rows, zone, candidates, memberRows.map(m => m.userId), roomKeyOf);
  const preview = classifyScheduleSheet(rows, { candidates, members, busy, importerZone: zone, now: Date.now() });
  return { member, preview, zone, candidates };
}

/**
 * Everything already on the calendars of the applicants, interviewers and locations in the file,
 * across the uploaded time range: the applicants' other bookings (any club; described without the
 * club), interviewers' official panels and grants (any club), and this club's rooms at the same location.
 * Imported bookings are listed one by one (a move frees the old time) with their slot key, so a row
 * joining an existing imported slot shares it instead of clashing with it.
 */
async function commitments(tx: AppTransactionClient, clubId: string, rows: ScheduleInputRow[], zone: string, candidates: ScheduleCandidate[], interviewerUserIds: string[],
  roomKeyOf: (room: { roundId: string; name: string; location: string; panelMemberIds: string[]; approvedPanelMemberIds: string[] }) => string): Promise<ScheduleBusy[]> {
  const times = rows.map(row => readScheduleTimes(row, zone)).filter((t): t is { start: Date; end: Date; timezone: string } => "start" in t);
  if (!times.length) return [];
  const window = { startTime: { lt: new Date(Math.max(...times.map(t => +t.end)) + 3600000) }, endTime: { gt: new Date(Math.min(...times.map(t => +t.start)) - 3600000) } };
  const students = [...new Set(candidates.map(c => c.studentId))];
  const memberships = interviewerUserIds.length ? await tx.clubMember.findMany({ where: { userId: { in: interviewerUserIds } }, select: { id: true, userId: true } }) : [];
  const userOfMember = new Map(memberships.map(m => [m.id, m.userId])), memberIds = memberships.map(m => m.id);
  const [studentBookings, slots, grants] = await Promise.all([
    students.length ? tx.interviewBooking.findMany({ where: { application: { studentId: { in: students } }, slot: window }, select: { id: true, application: { select: { studentId: true } }, slot: { select: { startTime: true, endTime: true } } } }) : [],
    tx.interviewSlot.findMany({ where: { ...window, room: { isOpen: true }, OR: [
      { clubId },
      ...(memberIds.length ? [{ panelScheduleVersionId: { not: null }, publishedPanelMemberIds: { hasSome: memberIds } }, { panelScheduleVersionId: null, room: { panelApprovedBy: { not: null }, approvedPanelMemberIds: { hasSome: memberIds } } }] : []),
    ] }, select: { id: true, clubId: true, startTime: true, endTime: true, panelScheduleVersionId: true, publishedPanelMemberIds: true,
      room: { select: { roundId: true, name: true, location: true, panelMemberIds: true, approvedPanelMemberIds: true } }, bookings: { select: { id: true } } } }),
    interviewerUserIds.length ? tx.interviewPanelAssignment.findMany({ where: { revokedAt: null, member: { userId: { in: interviewerUserIds } }, application: { bookings: { some: { slot: window } } } },
      select: { roundId: true, member: { select: { userId: true } }, application: { select: { bookings: { where: { slot: window }, select: { id: true, roundId: true, slot: { select: { startTime: true, endTime: true } } } } } } } }) : [],
  ]);
  const slotBookingIds = slots.flatMap(s => s.bookings.map(b => b.id));
  const imported = new Set(slotBookingIds.length ? (await tx.auditLog.findMany({ where: { clubId, action: SCHEDULE_IMPORT_BOOKING_ACTION, targetId: { in: slotBookingIds } }, select: { targetId: true } })).map(a => a.targetId) : []);
  const when = (s: { startTime: Date; endTime: Date }) => scheduleWhen(s.startTime, s.endTime, zone);
  const busy: ScheduleBusy[] = [];
  for (const b of studentBookings) busy.push({ who: `user:${b.application.studentId}`, start: b.slot.startTime, end: b.slot.endTime, label: `another interview the applicant has booked (${when(b.slot)})`, bookingId: b.id });
  for (const slot of slots) {
    const panel = slot.panelScheduleVersionId ? slot.publishedPanelMemberIds : slot.room!.approvedPanelMemberIds.filter(id => slot.room!.panelMemberIds.includes(id));
    const users = panel.flatMap(id => userOfMember.has(id) ? [userOfMember.get(id)!] : []);
    const mine = slot.clubId === clubId;
    const entries = (extra: Partial<ScheduleBusy>) => {
      for (const userId of users) busy.push({ who: `user:${userId}`, start: slot.startTime, end: slot.endTime, label: `another interview on this interviewer’s panel (${when(slot)})`, ...extra });
      if (mine) busy.push({ who: `location:${slot.room!.location.trim().toLowerCase()}`, start: slot.startTime, end: slot.endTime, label: `another interview room at ${slot.room!.location} (${when(slot)})`, ...extra });
    };
    const importedBookings = slot.bookings.filter(b => imported.has(b.id));
    if (mine && importedBookings.length && importedBookings.length === slot.bookings.length) {
      const slotKey = JSON.stringify([roomKeyOf(slot.room!), slot.startTime.toISOString(), slot.endTime.toISOString()]);
      for (const b of importedBookings) entries({ bookingId: b.id, slotKey });
    } else entries({});
  }
  for (const g of grants) for (const b of g.application.bookings.filter(b => b.roundId === g.roundId))
    busy.push({ who: `user:${g.member.userId}`, start: b.slot.startTime, end: b.slot.endTime, label: `another interview this interviewer is assigned to (${when(b.slot)})`, bookingId: b.id });
  return busy;
}

const fileHash = (csv: string) => createHash("sha256").update(csv).digest("hex");

async function previewInterviewScheduleCommand(raw: unknown): Promise<InterviewSchedulePreview> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseScheduleSheet(data.csv);
  await auditSupportAction("platform.impersonation.interview-schedule.preview", data.clubId);
  return prisma.$transaction(async tx => {
    const { preview, zone } = await classify(tx, data.clubId, user.id, rows, false);
    return { rows: preview, summary: scheduleSheetSummary(preview), planKey: scheduleSheetPlanKey(preview), timezone: zone };
  }, { timeout: 20000 });
}

async function confirmInterviewScheduleCommand(raw: unknown): Promise<InterviewScheduleResult> {
  const data = confirmInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseScheduleSheet(data.csv);
  await auditSupportAction("platform.impersonation.interview-schedule.confirm", data.clubId);
  const result = await clubWriteTransaction(async tx => {
    const { preview } = await classify(tx, data.clubId, user.id, rows, true);
    if (scheduleSheetPlanKey(preview) !== data.planKey) throw new ActionError("Some applicants or calendars changed since the preview. Nothing was booked; check the sheet again.", "STALE");
    const writes = preview.filter(row => scheduleWrites.includes(row.status));
    if (!writes.length) throw new ActionError("No rows are ready to book.", "INVALID");
    const hash = fileHash(data.csv);
    // Rooms this club imported before, by identity (round, name, location, panel), still open.
    const importedRoomIds = (await tx.auditLog.findMany({ where: { clubId: data.clubId, action: SCHEDULE_IMPORT_ROOM_ACTION }, select: { targetId: true } })).map(a => a.targetId);
    const existingRooms = importedRoomIds.length ? await tx.interviewRoom.findMany({ where: { id: { in: importedRoomIds }, clubId: data.clubId, isOpen: true } }) : [];
    const rooms = new Map(existingRooms.map(room => [scheduleRoomKey(room.roundId, room.name, room.location, room.approvedPanelMemberIds.filter(id => room.panelMemberIds.includes(id))), room]));
    let created = 0;
    const touchedSlots: { id: string; startTime: string; endTime: string; buffer: number; userIds?: string[] }[] = [];
    const memberUsers = new Map((await tx.clubMember.findMany({ where: { id: { in: [...new Set(writes.flatMap(r => r.plan!.memberIds))] }, clubId: data.clubId }, select: { id: true, userId: true } })).map(m => [m.id, m.userId]));
    // Moves first: an old imported time is released before anything new is booked.
    for (const row of writes.filter(r => r.status === "MOVE")) {
      const old = await tx.interviewBooking.findUniqueOrThrow({ where: { id: row.expectedBookingId! }, include: { slot: { include: { _count: { select: { bookings: true, availabilityOverrides: true } } } } } });
      await notifyInterviewBookingChange(tx, old);
      await tx.interviewBooking.delete({ where: { id: old.id } });
      await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: old.id, action: "interview.schedule-import.booking.move", details: { applicationId: row.applicationId, fileHash: hash, rowNumber: row.rowNumber } } });
      // An imported slot left empty is removed, so its panel no longer counts as busy then.
      if (old.slot._count.bookings === 1 && !old.slot._count.availabilityOverrides) await tx.interviewSlot.delete({ where: { id: old.slotId } });
    }
    for (const row of writes) {
      const plan = row.plan!;
      let room = rooms.get(plan.roomKey);
      const minutes = Math.round((+new Date(plan.end) - +new Date(plan.start)) / 60000);
      if (!room) {
        room = await tx.interviewRoom.create({ data: { clubId: data.clubId, roundId: plan.roundId, name: plan.roomName, location: plan.location,
          kind: /^https:\/\//i.test(plan.location) ? "VIRTUAL" : "IN_PERSON", timezone: plan.timezone, duration: Math.min(180, Math.max(5, minutes)), buffer: 0,
          interviewersNeeded: Math.min(8, plan.memberIds.length), panelMemberIds: plan.memberIds, approvedPanelMemberIds: plan.memberIds, panelApprovedBy: user.id, panelApprovalRevision: 1 } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: SCHEDULE_IMPORT_ROOM_ACTION, details: { fileHash: hash, roundId: plan.roundId } } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: "interview.room.create", details: { source: "interview-schedule" } } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: "interview.room.panel.approve", details: { members: plan.memberIds, source: "interview-schedule" } } });
        rooms.set(plan.roomKey, room); created++;
      } else if (room.panelApprovedBy !== user.id) {
        // This upload is the owner's approval of the same panel.
        room = await tx.interviewRoom.update({ where: { id: room.id }, data: { panelApprovedBy: user.id, approvedPanelMemberIds: plan.memberIds, panelApprovalRevision: { increment: 1 } } });
        rooms.set(plan.roomKey, room);
      }
      const startTime = new Date(plan.start), endTime = new Date(plan.end);
      let slot = await tx.interviewSlot.findFirst({ where: { roomId: room.id, startTime, endTime }, include: { _count: { select: { bookings: true } } } });
      if (!slot) slot = { ...(await tx.interviewSlot.create({ data: { clubId: data.clubId, roomId: room.id, startTime, endTime, location: plan.location, capacity: 1 } })), _count: { bookings: 0 } };
      else await tx.$queryRaw`SELECT id FROM "InterviewSlot" WHERE id=${slot.id} FOR UPDATE`;
      // A group interview: every applicant planned into this slot fits.
      if (slot._count.bookings + 1 > slot.capacity) await tx.interviewSlot.update({ where: { id: slot.id }, data: { capacity: slot._count.bookings + 1 } });
      const booking = await tx.interviewBooking.create({ data: { slotId: slot.id, applicationId: row.applicationId!, roundId: plan.roundId } });
      await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: booking.id, action: SCHEDULE_IMPORT_BOOKING_ACTION,
        details: { applicationId: row.applicationId, roomId: room.id, startTime: plan.start, endTime: plan.end, fileHash: hash, rowNumber: row.rowNumber, moved: row.status === "MOVE" } } });
      // Interview access for the panel, exactly as an applicant's own booking grants it.
      await syncBookingPanel(tx, row.applicationId!, plan.roundId, user.id);
      touchedSlots.push({ id: slot.id, startTime: plan.start, endTime: plan.end, buffer: 0, userIds: plan.memberIds.map(id => memberUsers.get(id)!).filter(Boolean) });
    }
    // Final guard against any official panel commitment the preview couldn't see.
    const interviewerUserIds = [...new Set(touchedSlots.flatMap(s => s.userIds ?? []))];
    try { await assertOfficialPanelConflicts(tx, interviewerUserIds, touchedSlots); }
    catch { throw new ActionError("An interviewer is now on another panel at one of these times. Nothing was booked; check the sheet again.", "STALE"); }
    const summary = scheduleSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: "interview.schedule-import",
      details: { fileHash: hash, filename: data.filename, rows: preview.length, booked: summary.ready, moved: summary.moves, unchanged: summary.unchanged, problems: summary.problems, roomsCreated: created } } });
    return { booked: summary.ready, moved: summary.moves, rooms: created };
  }, { maxWait: 5_000, timeout: 60_000 });
  revalidatePath("/", "layout");
  return result;
}

export async function previewInterviewSchedule(raw: unknown) {
  return actionResult(() => previewInterviewScheduleCommand(raw), "previewInterviewSchedule");
}
export async function confirmInterviewSchedule(raw: unknown) {
  return actionResult(() => confirmInterviewScheduleCommand(raw), "confirmInterviewSchedule");
}
