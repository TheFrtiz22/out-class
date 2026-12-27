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
import { activeMemberWhere, INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS } from "@/lib/permissions";
import { interviewCapabilities } from "@/lib/interview-access";
import { anonymousApplicantLabel } from "@/lib/anonymous-review";
import { resolveTimeZone } from "@/lib/time-format";
import { lockSchedulingPeople } from "@/utils/panel-publication";
import { assertOfficialPanelConflicts } from "@/utils/official-panel-conflicts";
import { syncBookingPanel } from "@/utils/interview-scheduling-access";
import { notifyInterviewBookingChange, notifyInterviewTimeChange } from "@/utils/interview-assignment-notifications";
import { notifyOwnersPanelsWaiting } from "@/utils/interview-panel-approval";
import {
  SCHEDULE_IMPORT_BOOKING_ACTION, SCHEDULE_IMPORT_ROOM_ACTION, scheduleImportNotificationPrefix, SCHEDULE_SHEET_MAX_BYTES, classifyScheduleSheet, parseScheduleSheet,
  readScheduleTimes, scheduleRoomKey, scheduleSheetPlanKey, scheduleSheetSummary, scheduleWhen, scheduleWrites, splitInterviewers,
  type ScheduleBusy, type ScheduleCandidate, type ScheduleInputRow, type ScheduleMember, type SchedulePreviewRow,
} from "@/lib/interview-schedule-sheet";

/**
 * Interview schedule upload (lib/interview-schedule-sheet.ts), for members granted "interviews.import".
 * Uploading saves the file as the club's one pending schedule (InterviewScheduleImport) and books
 * nothing. Approve new times classifies the stored file again under the booking locks (club, people,
 * applications), refuses if anything changed since the approver's review, then books each ready
 * applicant into an OutClass interview room whose panel is that row's interviewers. Applicants get the
 * usual booking notice then (the InterviewBooking trigger). An interviewer only reaches an interview
 * whose panel an active owner approved (utils/interview-collaboration.ts), so an owner's approval also
 * approves the panels; anyone else's leaves new rooms' panels for an owner under Schedule › Edit schedule ›
 * "Interviewer access and question editors", where approving grants the booked interviews
 * (actions/interview-access-setup.ts). The club's other owners are told then (utils/interview-panel-approval.ts).
 * Imported rooms and bookings are marked by audit rows, so a later upload can move them; a time an
 * applicant booked themselves is never touched. A move that keeps its room and panel stays in the
 * room it is in, whoever approves it: the booking itself moves to the new time, so the panel's access
 * carries over and the applicant gets one "time changed" notice instead of a cancellation and a
 * confirmation. Only a move to a different room or panel is released and booked again.
 * A pending schedule that someone else discards or replaces tells its uploader in OutClass
 * (notifyScheduleUploader); doing it to your own tells no one.
 */
// The same list the Interview schedule page reads to show these controls (lib/interview-schedule-access.ts).
const caps = INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS;
const input = z.object({
  clubId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(SCHEDULE_SHEET_MAX_BYTES),
}).strict();
const pendingInput = z.object({ clubId: z.string().uuid(), importId: z.string().uuid() }).strict();
const approveInput = pendingInput.extend({ planKey: z.string().max(400_000) }).strict();

export type InterviewSchedulePreview = { rows: SchedulePreviewRow[]; summary: ReturnType<typeof scheduleSheetSummary>; planKey: string; timezone: string };
export type PendingInterviewSchedule = InterviewSchedulePreview & {
  id: string; filename: string; uploadedBy: string; uploadedAt: string
  /** An owner's approval also approves the panels; anyone else's leaves them for an owner. */
  approvesPanels: boolean
  /** Whether approving now would leave a booked room for an owner (always false for an owner). */
  leavesPanelsWaiting: boolean
};
/** panelsWaiting: booked rooms left for an owner; ownersNotified: owners told about them. */
export type InterviewScheduleResult = { booked: number; moved: number; rooms: number; panelsApproved: boolean; panelsWaiting: number; ownersNotified: number };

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
    // The room's designated panel: an imported room approved by a non-owner has no approved panel yet.
    scheduleRoomKey(room.roundId, room.name, room.location, room.panelMemberIds);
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
 * An uploaded interview keeps its interviewers busy even while its panel waits for an owner (any club).
 * An open time nobody has booked is listed as `open`: it shows as a note and blocks nothing.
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
    students.length ? tx.interviewBooking.findMany({ where: { application: { studentId: { in: students } }, slot: window }, select: { id: true, application: { select: { studentId: true } }, slot: { select: { clubId: true, startTime: true, endTime: true } } } }) : [],
    tx.interviewSlot.findMany({ where: { ...window, OR: [
      { clubId, room: { isOpen: true } },
      ...(memberIds.length ? [{ room: { isOpen: true }, panelScheduleVersionId: { not: null }, publishedPanelMemberIds: { hasSome: memberIds } }, { panelScheduleVersionId: null, room: { isOpen: true, panelApprovedBy: { not: null }, approvedPanelMemberIds: { hasSome: memberIds } } },
        // Booked, whoever approved the panel and even if the room closed since: kept below only if an upload booked it.
        { panelScheduleVersionId: null, bookings: { some: {} }, room: { panelMemberIds: { hasSome: memberIds } } },
        { panelScheduleVersionId: { not: null }, bookings: { some: {} }, publishedPanelMemberIds: { hasSome: memberIds } }] : []),
    ] }, select: { id: true, clubId: true, startTime: true, endTime: true, panelScheduleVersionId: true, publishedPanelMemberIds: true,
      room: { select: { roundId: true, name: true, location: true, isOpen: true, panelMemberIds: true, approvedPanelMemberIds: true } }, bookings: { select: { id: true } } } }),
    interviewerUserIds.length ? tx.interviewPanelAssignment.findMany({ where: { revokedAt: null, member: { userId: { in: interviewerUserIds } }, application: { bookings: { some: { slot: window } } } },
      select: { roundId: true, member: { select: { userId: true } }, application: { select: { clubId: true, bookings: { where: { slot: window }, select: { id: true, roundId: true, slot: { select: { startTime: true, endTime: true } } } } } } } }) : [],
  ]);
  const slotBookingIds = slots.flatMap(s => s.bookings.map(b => b.id));
  const imported = new Set(slotBookingIds.length ? (await tx.auditLog.findMany({ where: { action: SCHEDULE_IMPORT_BOOKING_ACTION, targetId: { in: slotBookingIds } }, select: { targetId: true } })).map(a => a.targetId) : []);
  // Another club's calendar is never described: no time, no club, just that the time is taken.
  const when = (s: { startTime: Date; endTime: Date }, club: string) => club === clubId ? ` (${scheduleWhen(s.startTime, s.endTime, zone)})` : " at that time";
  const busy: ScheduleBusy[] = [];
  // The interviewers' grants for an imported slot carry its key too, so a row can join a group whose panel is approved.
  const slotKeys = new Map<string, string>();
  for (const b of studentBookings) busy.push({ who: `user:${b.application.studentId}`, start: b.slot.startTime, end: b.slot.endTime, label: `another interview the applicant has${when(b.slot, b.slot.clubId)}`, bookingId: b.id });
  for (const slot of slots) {
    const uploaded = slot.bookings.some(b => imported.has(b.id));
    if (!uploaded && !slot.room!.isOpen) continue;
    const panel = slot.panelScheduleVersionId ? slot.publishedPanelMemberIds : uploaded ? slot.room!.panelMemberIds : slot.room!.approvedPanelMemberIds.filter(id => slot.room!.panelMemberIds.includes(id));
    const users = panel.flatMap(id => userOfMember.has(id) ? [userOfMember.get(id)!] : []);
    const mine = slot.clubId === clubId;
    const entries = (extra: Partial<ScheduleBusy>) => {
      for (const userId of users) busy.push({ who: `user:${userId}`, start: slot.startTime, end: slot.endTime, label: `another interview on this interviewer’s panel${when(slot, slot.clubId)}`, ...extra });
      if (mine) busy.push({ who: `location:${slot.room!.location.trim().toLowerCase()}`, start: slot.startTime, end: slot.endTime, label: `another interview room at ${slot.room!.location}${when(slot, slot.clubId)}`, ...extra });
    };
    const importedBookings = slot.bookings.filter(b => imported.has(b.id));
    if (mine && importedBookings.length && importedBookings.length === slot.bookings.length) {
      const slotKey = JSON.stringify([roomKeyOf(slot.room!), slot.startTime.toISOString(), slot.endTime.toISOString()]);
      for (const b of importedBookings) { slotKeys.set(b.id, slotKey); entries({ bookingId: b.id, slotKey }); }
    } else if (!slot.bookings.length) entries({ open: { room: mine ? slot.room!.name : null } }); // an open time nobody has booked: a note, not a clash
    else entries({});
  }
  for (const g of grants) for (const b of g.application.bookings.filter(b => b.roundId === g.roundId))
    busy.push({ who: `user:${g.member.userId}`, start: b.slot.startTime, end: b.slot.endTime, label: `another interview this interviewer is assigned to${when(b.slot, g.application.clubId)}`, bookingId: b.id, slotKey: slotKeys.get(b.id) });
  return busy;
}

type ScheduleImportOutcome = "discarded" | "replaced";
/**
 * Tells the uploader, in OutClass only, that someone else discarded or replaced their pending schedule.
 * Runs in the transaction that decided it, so the notice exists exactly when the decision does.
 * Nothing is sent when they did it themselves, or once they are no longer an active member of the club.
 */
async function notifyScheduleUploader(tx: AppTransactionClient, clubId: string, actorId: string, pending: { id: string; uploadedById: string; filename: string }, outcome: ScheduleImportOutcome) {
  if (pending.uploadedById === actorId) return;
  const uploader = await tx.clubMember.findFirst({ where: { clubId, userId: pending.uploadedById, ...activeMemberWhere, user: { disabledAt: null } }, select: { id: true } });
  if (!uploader) return;
  const actor = await tx.studentProfile.findUnique({ where: { userId: actorId }, select: { firstName: true, lastName: true } });
  const who = actor ? `${actor.firstName} ${actor.lastName}` : "A club leader";
  // One notice per upload: a pending schedule is decided once (the status check in the caller's update).
  const eventKey = `${scheduleImportNotificationPrefix}${pending.id}:${outcome}`;
  const created = await tx.userNotification.createMany({ skipDuplicates: true, data: [{ userId: pending.uploadedById, clubId, type: "INTERVIEW", eventKey,
    title: outcome === "discarded" ? "Your interview schedule was discarded" : "Your interview schedule was replaced",
    body: outcome === "discarded" ? `${who} discarded ${pending.filename} before it was approved. Nothing in it was booked.`
      : `${who} uploaded a new schedule in place of ${pending.filename}. Nothing in yours was booked.`,
    href: `/club/${encodeURIComponent(clubId)}/workspace?section=recruitment&tool=interviews&interviewTab=schedule` }] });
  // In OutClass only: the insert trigger queued an email for this notice; it is never sent.
  if (created.count) await tx.notificationEmailOutbox.updateMany({ where: { status: "PENDING", notification: { userId: pending.uploadedById, eventKey } }, data: { status: "SUPPRESSED" } });
}

/**
 * Whether a non-owner's approval of these rows would book anyone into a room no owner has approved. It mirrors
 * Approve new times: the only rows that keep an owner's approval are moves within their own approved imported
 * room (same round, name, location and panel) that neither leave nor enter a time with its own published panel.
 * Every other row lands in a new room, or in an imported room still waiting, whose panel an owner approves.
 */
async function leavesPanelsWaiting(tx: AppTransactionClient, clubId: string, preview: SchedulePreviewRow[], candidates: ScheduleCandidate[]) {
  const writes = preview.filter(row => scheduleWrites.includes(row.status));
  const roomIds = [...new Set(candidates.flatMap(c => c.booking?.imported && c.booking.roomId ? [c.booking.roomId] : []))];
  const approved = new Set(roomIds.length ? (await tx.interviewRoom.findMany({ where: { id: { in: roomIds }, clubId, isOpen: true, panelApprovedBy: { not: null } }, select: { id: true } })).map(r => r.id) : []);
  for (const row of writes) {
    const booking = row.status === "MOVE" ? candidates.find(c => c.id === row.applicationId)?.booking : null;
    if (!booking?.imported || !booking.roomId || !approved.has(booking.roomId) || booking.roomKey !== row.plan!.roomKey) return true;
    const published = await tx.interviewSlot.count({ where: { roomId: booking.roomId, panelScheduleVersionId: { not: null },
      OR: [{ id: booking.slotId }, { startTime: new Date(row.plan!.start), endTime: new Date(row.plan!.end) }] } });
    if (published) return true;
  }
  return false;
}

const fileHash = (csv: string) => createHash("sha256").update(csv).digest("hex");
const readCommand = { timeout: 20000 };
/** The database's limit on one time (InterviewSlot_positive_window). */
const SLOT_MAX_APPLICANTS = 20;
const writeLimits = { maxWait: 5_000, timeout: 60_000 };

async function previewInterviewScheduleCommand(raw: unknown): Promise<InterviewSchedulePreview> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseScheduleSheet(data.csv);
  await auditSupportAction("platform.impersonation.interview-schedule.preview", data.clubId);
  return prisma.$transaction(async tx => {
    const { preview, zone } = await classify(tx, data.clubId, user.id, rows, false);
    return { rows: preview, summary: scheduleSheetSummary(preview), planKey: scheduleSheetPlanKey(preview), timezone: zone };
  }, readCommand);
}

/** Saves the file as the club's pending schedule, replacing an earlier pending one. Books nothing and tells no
 * applicant or interviewer; someone else's replaced schedule tells its uploader. */
async function saveInterviewScheduleCommand(raw: unknown): Promise<{ id: string }> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseScheduleSheet(data.csv);
  await auditSupportAction("platform.impersonation.interview-schedule.save", data.clubId);
  return clubWriteTransaction(async tx => {
    // The club row exclusively, so two uploads at once replace each other in turn instead of racing.
    await authorizeClubTransaction(tx, data.clubId, user.id, caps);
    const { preview } = await classify(tx, data.clubId, user.id, rows, false);
    if (!preview.some(row => scheduleWrites.includes(row.status))) throw new ActionError("No rows are ready to book, so there's nothing to save.", "INVALID");
    const replaced = await tx.interviewScheduleImport.updateManyAndReturn({ where: { clubId: data.clubId, status: "PENDING" },
      data: { status: "DISCARDED", csv: null, decidedById: user.id, decidedAt: new Date() }, select: { id: true, uploadedById: true, filename: true } });
    for (const earlier of replaced) await notifyScheduleUploader(tx, data.clubId, user.id, earlier, "replaced");
    const saved = await tx.interviewScheduleImport.create({ data: { clubId: data.clubId, filename: data.filename, fileHash: fileHash(data.csv), csv: data.csv, uploadedById: user.id } });
    const summary = scheduleSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: saved.id, action: "interview.schedule-import.upload",
      details: { fileHash: saved.fileHash, filename: data.filename, rows: preview.length, ready: summary.ready, moves: summary.moves, problems: summary.problems, replacedPending: replaced.length } } });
    return { id: saved.id };
  }, writeLimits);
}

/** The club's pending schedule, checked again now (applicants and calendars may have changed). */
async function getPendingInterviewScheduleCommand(clubId: string): Promise<PendingInterviewSchedule | null> {
  z.string().uuid().parse(clubId);
  const { user } = await requireClubPermission(clubId, [...caps]);
  await auditSupportAction("platform.impersonation.interview-schedule.read", clubId);
  return prisma.$transaction(async tx => {
    const pending = await tx.interviewScheduleImport.findFirst({ where: { clubId, status: "PENDING" },
      include: { uploadedBy: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } });
    if (!pending?.csv) return null;
    const { member, preview, zone, candidates } = await classify(tx, clubId, user.id, parseScheduleSheet(pending.csv), false);
    const p = pending.uploadedBy.studentProfile, approvesPanels = interviewCapabilities(member).manageGrants;
    return { id: pending.id, filename: pending.filename, uploadedBy: p ? `${p.firstName} ${p.lastName}` : pending.uploadedBy.email, uploadedAt: pending.uploadedAt.toISOString(),
      rows: preview, summary: scheduleSheetSummary(preview), planKey: scheduleSheetPlanKey(preview), timezone: zone, approvesPanels,
      leavesPanelsWaiting: !approvesPanels && await leavesPanelsWaiting(tx, clubId, preview, candidates) };
  }, readCommand);
}

async function discardInterviewScheduleCommand(raw: unknown): Promise<{ discarded: true }> {
  const data = pendingInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await auditSupportAction("platform.impersonation.interview-schedule.discard", data.clubId);
  return clubWriteTransaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, caps, { sharedClubLock: true });
    const done = await tx.interviewScheduleImport.updateManyAndReturn({ where: { id: data.importId, clubId: data.clubId, status: "PENDING" },
      data: { status: "DISCARDED", csv: null, decidedById: user.id, decidedAt: new Date() }, select: { id: true, uploadedById: true, filename: true } });
    if (!done.length) throw new ActionError("This schedule was already approved or discarded.", "STALE");
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.importId, action: "interview.schedule-import.discard" } });
    await notifyScheduleUploader(tx, data.clubId, user.id, done[0], "discarded");
    return { discarded: true as const };
  }, writeLimits);
}

/** Books the pending schedule exactly as the approver reviewed it (planKey), or refuses and books nothing. */
async function approveInterviewScheduleCommand(raw: unknown): Promise<InterviewScheduleResult> {
  const data = approveInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await auditSupportAction("platform.impersonation.interview-schedule.approve", data.clubId);
  const result = await clubWriteTransaction(async tx => {
    // Club first (as every club write), then the pending row, so two approvals of one upload can't both book it.
    // Exclusively: a student booking an open time (club row shared) then sees these interviews, or this review sees theirs.
    await authorizeClubTransaction(tx, data.clubId, user.id, caps);
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "InterviewScheduleImport" WHERE id=${data.importId} AND "clubId"=${data.clubId} AND status='PENDING' FOR UPDATE`;
    const pending = locked.length ? await tx.interviewScheduleImport.findUnique({ where: { id: data.importId } }) : null;
    if (!pending?.csv) throw new ActionError("This schedule was already approved or discarded.", "STALE");
    const rows = parseScheduleSheet(pending.csv);
    const { member, preview } = await classify(tx, data.clubId, user.id, rows, true);
    if (scheduleSheetPlanKey(preview) !== data.planKey) throw new ActionError("Some applicants or calendars changed since you reviewed this schedule. Nothing was booked; review it again.", "STALE");
    const writes = preview.filter(row => scheduleWrites.includes(row.status));
    if (!writes.length) throw new ActionError("No rows are ready to book.", "INVALID");
    // Owners who still hold interview rights approve the panels with the times; anyone else leaves them for an owner.
    const approvesPanels = interviewCapabilities(member).manageGrants;
    const hash = pending.fileHash;
    // Rooms this club imported before, by identity (round, name, location, panel), still open.
    const importedRoomIds = (await tx.auditLog.findMany({ where: { clubId: data.clubId, action: SCHEDULE_IMPORT_ROOM_ACTION }, select: { targetId: true } })).map(a => a.targetId);
    const existingRooms = importedRoomIds.length ? await tx.interviewRoom.findMany({ where: { id: { in: importedRoomIds }, clubId: data.clubId, isOpen: true } }) : [];
    const openImportedRooms = new Map(existingRooms.map(room => [room.id, room]));
    // Someone who isn't an owner never adds applicants to a panel an owner approved: their rows go to a
    // room of their own, whose panel waits for an owner like any new one. (An applicant already in the
    // room isn't added to it: a move that keeps the room and panel stays there, below.)
    const rooms = new Map(existingRooms.filter(room => approvesPanels || !room.panelApprovedBy)
      .map(room => [scheduleRoomKey(room.roundId, room.name, room.location, room.panelMemberIds), room]));
    let created = 0;
    // Rooms these bookings land in whose panel no owner has approved: their interviewers can't open them yet.
    const waiting = new Map<string, { id: string; roundId: string }>();
    const touchedSlots: { id: string; startTime: string; endTime: string; buffer: number; userIds?: string[] }[] = [];
    const memberUsers = new Map((await tx.clubMember.findMany({ where: { id: { in: [...new Set(writes.flatMap(r => r.plan!.memberIds))] }, clubId: data.clubId }, select: { id: true, userId: true } })).map(m => [m.id, m.userId]));
    // Moves first: an old imported time is released before anything new is booked. A move within its
    // own room (same round, name, location and panel) isn't released: its booking changes time in place.
    const staying = new Map<number, { id: string; slotId: string; roomId: string; released?: boolean }>();
    const importedBooking = (id: string) => tx.interviewBooking.findUniqueOrThrow({ where: { id }, include: { slot: { include: { _count: { select: { bookings: true, availabilityOverrides: true } } } } } });
    const release = async (row: SchedulePreviewRow, old: Awaited<ReturnType<typeof importedBooking>>) => {
      await notifyInterviewBookingChange(tx, old);
      await tx.interviewBooking.delete({ where: { id: old.id } });
      await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: old.id, action: "interview.schedule-import.booking.move", details: { applicationId: row.applicationId, fileHash: hash, rowNumber: row.rowNumber } } });
      // An imported slot left empty is removed, so its panel no longer counts as busy then.
      if (old.slot._count.bookings === 1 && !old.slot._count.availabilityOverrides) await tx.interviewSlot.delete({ where: { id: old.slotId } });
    };
    for (const row of writes.filter(r => r.status === "MOVE")) {
      const old = await importedBooking(row.expectedBookingId!);
      const oldRoom = old.slot.roomId ? openImportedRooms.get(old.slot.roomId) : undefined;
      if (oldRoom && scheduleRoomKey(oldRoom.roundId, oldRoom.name, oldRoom.location, oldRoom.panelMemberIds) === row.plan!.roomKey) {
        // An owner can publish a different panel for one time in a room. Moving to or from such a time changes
        // who interviews the applicant, so it isn't a non-owner's to do in place: it waits for an owner, as below.
        const published = approvesPanels ? 0 : await tx.interviewSlot.count({ where: { roomId: oldRoom.id, panelScheduleVersionId: { not: null },
          OR: [{ id: old.slotId }, { startTime: new Date(row.plan!.start), endTime: new Date(row.plan!.end) }] } });
        if (!published) {
          staying.set(row.rowNumber, { id: old.id, slotId: old.slotId, roomId: oldRoom.id }); continue;
        }
      }
      await release(row, old);
    }
    // A time holds at most 20 applicants, so nobody can move into a full one, as in a swap, until someone leaves it.
    // Whoever is leaving such a time gives up their seat first and is booked again in the same room.
    const vacatedSlotIds = [...staying.values()].map(stay => stay.slotId);
    for (const slot of vacatedSlotIds.length ? await tx.interviewSlot.findMany({ where: { id: { in: vacatedSlotIds } }, include: { _count: { select: { bookings: true } } } }) : []) {
      const arriving = writes.filter(row => (staying.get(row.rowNumber)?.roomId ?? rooms.get(row.plan!.roomKey)?.id) === slot.roomId && +new Date(row.plan!.start) === +slot.startTime && +new Date(row.plan!.end) === +slot.endTime).length;
      if (!arriving || slot._count.bookings + arriving <= SLOT_MAX_APPLICANTS) continue;
      for (const row of writes) {
        const stay = staying.get(row.rowNumber);
        if (stay?.slotId !== slot.id) continue;
        await release(row, await importedBooking(stay.id));
        stay.released = true;
      }
    }
    // Capacity raised to let a row in, by slot, with what it was: settled once every row is placed.
    const raised = new Map<string, number>();
    for (const row of writes) {
      const plan = row.plan!, stay = staying.get(row.rowNumber);
      let room = stay ? openImportedRooms.get(stay.roomId) : rooms.get(scheduleRoomKey(plan.roundId, plan.roomName, plan.location, plan.memberIds));
      const minutes = Math.round((+new Date(plan.end) - +new Date(plan.start)) / 60000);
      if (!room) {
        room = await tx.interviewRoom.create({ data: { clubId: data.clubId, roundId: plan.roundId, name: plan.roomName, location: plan.location,
          kind: /^https:\/\//i.test(plan.location) ? "VIRTUAL" : "IN_PERSON", timezone: plan.timezone, duration: Math.min(180, Math.max(5, minutes)), buffer: 0,
          interviewersNeeded: Math.min(8, plan.memberIds.length), panelMemberIds: plan.memberIds,
          ...(approvesPanels ? { approvedPanelMemberIds: plan.memberIds, panelApprovedBy: user.id, panelApprovalRevision: 1 } : {}) } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: SCHEDULE_IMPORT_ROOM_ACTION, details: { fileHash: hash, roundId: plan.roundId, importId: pending.id } } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: "interview.room.create", details: { source: "interview-schedule" } } });
        if (approvesPanels) await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: "interview.room.panel.approve", details: { members: plan.memberIds, source: "interview-schedule" } } });
        rooms.set(scheduleRoomKey(plan.roundId, plan.roomName, plan.location, plan.memberIds), room); created++;
      } else if (approvesPanels && room.panelApprovedBy !== user.id) {
        // This owner's approval of the same panel (an earlier one may have been left for an owner).
        room = await tx.interviewRoom.update({ where: { id: room.id }, data: { panelApprovedBy: user.id, approvedPanelMemberIds: plan.memberIds, panelApprovalRevision: { increment: 1 } } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: room.id, action: "interview.room.panel.approve", details: { members: plan.memberIds, source: "interview-schedule" } } });
        openImportedRooms.set(room.id, room);
        // Later rows for this room see the approval, so it's recorded once. (A club may hold two rooms with one identity.)
        const key = scheduleRoomKey(plan.roundId, plan.roomName, plan.location, plan.memberIds);
        if (rooms.get(key)?.id === room.id) rooms.set(key, room);
      }
      const startTime = new Date(plan.start), endTime = new Date(plan.end);
      let slot = await tx.interviewSlot.findFirst({ where: { roomId: room.id, startTime, endTime }, include: { _count: { select: { bookings: true } } } });
      if (!slot) slot = { ...(await tx.interviewSlot.create({ data: { clubId: data.clubId, roomId: room.id, startTime, endTime, location: plan.location, capacity: 1 } })), _count: { bookings: 0 } };
      else await tx.$queryRaw`SELECT id FROM "InterviewSlot" WHERE id=${slot.id} FOR UPDATE`;
      // A group interview: every applicant planned into this slot fits.
      if (slot._count.bookings + 1 > slot.capacity) {
        if (!raised.has(slot.id)) raised.set(slot.id, slot.capacity);
        await tx.interviewSlot.update({ where: { id: slot.id }, data: { capacity: slot._count.bookings + 1 } });
      }
      if (stay && !stay.released) {
        // The same booking at a new time: the InterviewBooking trigger sends the applicant one "time changed"
        // notice, and the panel's grants (tied to this booking) are neither revoked nor granted again.
        const kept = (await tx.interviewPanelAssignment.findMany({ where: { applicationId: row.applicationId!, roundId: plan.roundId, revokedAt: null }, select: { id: true } })).map(g => g.id);
        const booking = await tx.interviewBooking.update({ where: { id: stay.id }, data: { slotId: slot.id } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: booking.id, action: "interview.schedule-import.booking.move",
          details: { applicationId: row.applicationId, roomId: room.id, keptRoom: true, startTime: plan.start, endTime: plan.end, fileHash: hash, importId: pending.id, rowNumber: row.rowNumber } } });
        // The old slot, left empty, is removed, so its panel no longer counts as busy then.
        const left = await tx.interviewSlot.findUnique({ where: { id: stay.slotId }, select: { _count: { select: { bookings: true, availabilityOverrides: true } } } });
        if (left && !left._count.bookings && !left._count.availabilityOverrides) { await tx.interviewSlot.delete({ where: { id: stay.slotId } }); raised.delete(stay.slotId); }
        await syncBookingPanel(tx, row.applicationId!, plan.roundId, user.id);
        // Interviewers who keep their access are told the time changed, once.
        await notifyInterviewTimeChange(tx, booking, pending.id, kept);
      } else {
        // The InterviewBooking trigger tells the applicant now, as for any booking.
        const booking = await tx.interviewBooking.create({ data: { slotId: slot.id, applicationId: row.applicationId!, roundId: plan.roundId } });
        await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: booking.id, action: SCHEDULE_IMPORT_BOOKING_ACTION,
          details: { applicationId: row.applicationId, roomId: room.id, startTime: plan.start, endTime: plan.end, fileHash: hash, importId: pending.id, rowNumber: row.rowNumber, moved: row.status === "MOVE" } } });
        // Interview access for an approved panel, exactly as an applicant's own booking grants it (none until an owner approves).
        await syncBookingPanel(tx, row.applicationId!, plan.roundId, user.id);
      }
      if (!room.panelApprovedBy) waiting.set(room.id, { id: room.id, roundId: plan.roundId });
      if (room.panelApprovedBy) touchedSlots.push({ id: slot.id, startTime: plan.start, endTime: plan.end, buffer: 0, userIds: plan.memberIds.map(id => memberUsers.get(id)!).filter(Boolean) });
    }
    // A slot that only needed the extra place while two applicants swapped times goes back to what it holds.
    for (const [slotId, was] of raised) {
      const holds = await tx.interviewBooking.count({ where: { slotId } });
      await tx.interviewSlot.update({ where: { id: slotId }, data: { capacity: Math.max(was, holds) } });
    }
    // Final guard against any official panel commitment the review couldn't see. As in the review,
    // only booked interviews clash; an open time nobody has booked doesn't.
    const interviewerUserIds = [...new Set(touchedSlots.flatMap(s => s.userIds ?? []))];
    try { await assertOfficialPanelConflicts(tx, interviewerUserIds, touchedSlots, { bookedOnly: true }); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("An official interview panel commitment overlaps")) throw new ActionError("An interviewer is now on another panel at one of these times. Nothing was booked; review the schedule again.", "STALE");
      throw error;
    }
    await tx.interviewScheduleImport.update({ where: { id: pending.id }, data: { status: "APPROVED", csv: null, decidedById: user.id, decidedAt: new Date() } });
    const summary = scheduleSheetSummary(preview);
    const ownersNotified = await notifyOwnersPanelsWaiting(tx, { clubId: data.clubId, actorId: user.id, importId: pending.id, rooms: [...waiting.values()] });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: pending.id, action: "interview.schedule-import.approve",
      details: { fileHash: hash, filename: pending.filename, uploadedById: pending.uploadedById, rows: preview.length, booked: summary.ready, moved: summary.moves, unchanged: summary.unchanged, problems: summary.problems, roomsCreated: created, panelsApproved: approvesPanels, panelsWaiting: waiting.size, ownersNotified } } });
    return { booked: summary.ready, moved: summary.moves, rooms: created, panelsApproved: approvesPanels, panelsWaiting: waiting.size, ownersNotified };
  }, writeLimits);
  revalidatePath("/", "layout");
  return result;
}

export async function previewInterviewSchedule(raw: unknown) {
  return actionResult(() => previewInterviewScheduleCommand(raw), "previewInterviewSchedule");
}
export async function saveInterviewSchedule(raw: unknown) {
  return actionResult(() => saveInterviewScheduleCommand(raw), "saveInterviewSchedule");
}
export async function getPendingInterviewSchedule(clubId: string) {
  return actionResult(() => getPendingInterviewScheduleCommand(clubId), "getPendingInterviewSchedule");
}
export async function approveInterviewSchedule(raw: unknown) {
  return actionResult(() => approveInterviewScheduleCommand(raw), "approveInterviewSchedule");
}
export async function discardInterviewSchedule(raw: unknown) {
  return actionResult(() => discardInterviewScheduleCommand(raw), "discardInterviewSchedule");
}
