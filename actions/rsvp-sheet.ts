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
import { RSVP_SHEET_IMPORT_PERMISSIONS } from "@/lib/permissions";
import { eventIsPublished } from "@/lib/campus-events";
import { RSVP_SHEET_MAX_BYTES, classifyRsvpSheet, parseRsvpSheet, rsvpSheetPlanKey, rsvpSheetRows, rsvpSheetSummary, type RsvpPerson, type RsvpSheetRow } from "@/lib/rsvp-sheet";
import type { AttendanceInputRow } from "@/lib/attendance-sheet";
import { isAlumniProfile } from "@/lib/graduation";
import { importedRsvpKey } from "@/lib/imported-rsvp-key";

/**
 * RSVPs from another sign-up list (lib/rsvp-sheet.ts), for members the president gave "Upload RSVP lists"
 * who can also see the RSVP list ("meetings.attendance"), in clubs with the csvExport switch on. For one
 * published campus event that hasn't ended. Preview reads only. Approve classifies the same file again
 * under the RSVP lock order (club shared, the event FOR UPDATE as setCampusEventRsvp takes it, then each
 * person's account shared), refuses if anything changed since the preview, and adds one ImportedEventRsvp
 * per ready person. It only adds. Each person must be someone who could RSVP to this event themselves:
 * an account at the club's school, not an alumni account. Accounts at another school are reported as not
 * found. The preview shows back only what the sheet said and sends no account IDs to the browser.
 * Imported RSVPs count toward capacity; rows past it are full. Every preview, approve and removal is
 * audited, and each account may run RATE_LIMIT uploads an hour.
 * Unlike a student's own RSVP, an upload doesn't need the event's OutClass RSVPs to be on or before their
 * deadline: the list comes from the club's own sign-up elsewhere, often because OutClass RSVPs are off.
 * After approval the leader's RSVP list names each person, as it does for any RSVP; that is the same
 * reach as the sign-in sheet, and only people the president gave this permission have it.
 */
const RATE_LIMIT = 30, HOUR = 3_600_000;
const AUDIT = "event.rsvp.sheet-import", PREVIEW_AUDIT = "event.rsvp.sheet-preview", REMOVE_AUDIT = "event.rsvp.import-remove";
const caps = RSVP_SHEET_IMPORT_PERMISSIONS;
const input = z.object({
  clubId: z.string().uuid(), eventId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255).regex(/\.csv$/i, "Choose a CSV file."),
  csv: z.string().max(RSVP_SHEET_MAX_BYTES),
}).strict();
const confirmInput = input.extend({ planKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const removeInput = z.object({ clubId: z.string().uuid(), eventId: z.string().uuid(), rsvpKey: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

export type RsvpSheetPreview = { event: string; rows: RsvpSheetRow[]; summary: ReturnType<typeof rsvpSheetSummary>; planKey: string };
export type RsvpSheetResult = { added: number };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function assertUnderRateLimit(userId: string) {
  const recent = await prisma.auditLog.count({ where: { actorId: userId, action: { in: [AUDIT, PREVIEW_AUDIT] }, createdAt: { gte: new Date(Date.now() - HOUR) } } });
  if (recent >= RATE_LIMIT) throw new ActionError("Too many RSVP list uploads in the last hour. Try again later.", "RATE_LIMITED");
}

async function eventFor(tx: AppTransactionClient, clubId: string, eventId: string, lock: boolean) {
  // setCampusEventRsvp's order: the club (shared, by authorizeClubTransaction), then the event row FOR UPDATE.
  if (lock) await tx.$queryRaw`SELECT id FROM "Event" WHERE id=${eventId} AND "clubId"=${clubId} FOR UPDATE`;
  const event = await tx.meeting.findFirst({ where: { id: eventId, clubId, publication: { isNot: null } },
    select: { id: true, title: true, date: true, endDate: true, clubId: true, isPublic: true, audience: true, revision: true,
      club: { select: { schoolId: true, suspendedAt: true } }, publication: true,
      _count: { select: { rsvps: true, importedRsvps: true } } } });
  if (!event?.publication) throw new ActionError("Event unavailable. Reload the events list.", "NOT_FOUND");
  return event;
}

async function classify(tx: AppTransactionClient, clubId: string, eventId: string, userId: string, rows: AttendanceInputRow[], lock: boolean) {
  await authorizeClubTransaction(tx, clubId, userId, caps, lock ? { sharedClubLock: true } : { readOnly: true });
  if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ActionError("RSVP list uploads aren't turned on for this club yet.", "FORBIDDEN");
  if (lock) await assertClubOperational(tx, clubId);
  const event = await eventFor(tx, clubId, eventId, lock);
  if (!eventIsPublished(event)) throw new ActionError("This event isn't on the Corkboard. RSVPs can be uploaded once it's published.", "INVALID");
  if (+(event.endDate ?? event.date) <= Date.now()) throw new ActionError("This event has ended. Upload who came as a sign-in sheet instead.", "INVALID");
  const ids = [...new Set(rows.map(r => r.computingId.toLowerCase()).filter(Boolean))], emails = [...new Set(rows.map(r => r.email.toLowerCase()).filter(Boolean))];
  const or = [...(ids.length ? [{ studentProfile: { is: { computingId: { in: ids, mode: "insensitive" as const } } } }] : []), ...(emails.length ? [{ email: { in: emails, mode: "insensitive" as const } }] : [])];
  const found = or.length ? await tx.user.findMany({ where: { disabledAt: null, OR: or }, select: { id: true } }) : [];
  // Shared locks on the people, in ID order, as the sign-in sheet takes them: an account can't be disabled
  // or deleted mid-upload, and two uploads never block each other. The event row lock above already makes
  // this event's own RSVPs wait, so the count and capacity can't change under the upload.
  const lockIds = found.map(u => u.id).sort();
  if (lock && lockIds.length) await tx.$queryRaw`SELECT id FROM "User" WHERE id=ANY(${lockIds}::text[]) ORDER BY id FOR SHARE`;
  const users = found.length ? await tx.user.findMany({ where: { id: { in: found.map(u => u.id) }, disabledAt: null },
    select: { id: true, email: true, studentProfile: { select: { computingId: true, graduatedAt: true, firstName: true, lastName: true } },
      eventRsvps: { where: { eventId }, select: { eventId: true } }, importedEventRsvps: { where: { eventId }, select: { eventId: true } } } }) : [];
  const byComputingId = new Map<string, RsvpPerson>(), byEmail = new Map<string, RsvpPerson>();
  for (const u of users) {
    // RSVP is for the club's own school (setCampusEventRsvp); another school's account reads like no account.
    if ((await resolveAccountSchool(u.id, tx)).id !== event.club.schoolId) continue;
    const person: RsvpPerson = { userId: u.id, rsvped: u.eventRsvps.length + u.importedEventRsvps.length > 0,
      refusal: isAlumniProfile(u.studentProfile) ? "They've graduated; alumni accounts can't RSVP." : null,
      name: u.studentProfile ? { first: u.studentProfile.firstName, last: u.studentProfile.lastName } : null };
    byEmail.set(u.email.toLowerCase(), person);
    if (u.studentProfile?.computingId) byComputingId.set(u.studentProfile.computingId.toLowerCase(), person);
  }
  const capacity = event.publication!.capacity;
  const seatsLeft = capacity === null ? null : Math.max(0, capacity - event._count.rsvps - event._count.importedRsvps);
  return { event, preview: classifyRsvpSheet(rows, { byComputingId, byEmail, seatsLeft }) };
}

async function previewRsvpSheetCommand(raw: unknown): Promise<RsvpSheetPreview> {
  const data = input.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseRsvpSheet(data.csv);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.rsvp-sheet.preview", data.clubId);
  const result = await prisma.$transaction(async tx => {
    const { event, preview } = await classify(tx, data.clubId, data.eventId, user.id, rows, false);
    return { eventId: event.id, preview: { event: event.title, rows: rsvpSheetRows(preview), summary: rsvpSheetSummary(preview), planKey: hash(rsvpSheetPlanKey(preview)) } };
  }, { timeout: 20000 });
  await prisma.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: result.eventId, action: PREVIEW_AUDIT,
    details: { fileHash: hash(data.csv), filename: data.filename, rows: result.preview.rows.length, ...result.preview.summary } } });
  return result.preview;
}

async function confirmRsvpSheetCommand(raw: unknown): Promise<RsvpSheetResult> {
  const data = confirmInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  const rows = parseRsvpSheet(data.csv);
  await assertUnderRateLimit(user.id);
  await auditSupportAction("platform.impersonation.rsvp-sheet.confirm", data.clubId);
  const fileHash = hash(data.csv);
  const result = await prisma.$transaction(async tx => {
    const { event, preview } = await classify(tx, data.clubId, data.eventId, user.id, rows, true);
    if (hash(rsvpSheetPlanKey(preview)) !== data.planKey) throw new ActionError("Some RSVPs or the event's capacity changed since the preview. Nothing was added; check the list again.", "STALE");
    const ready = preview.filter(r => r.status === "READY");
    if (!ready.length) throw new ActionError("No one on the list is ready to add.", "INVALID");
    const added = await tx.importedEventRsvp.createMany({ data: ready.map(r => ({ eventId: event.id, userId: r.userId!, importedById: user.id, fileHash })), skipDuplicates: true });
    const summary = rsvpSheetSummary(preview);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: event.id, action: AUDIT,
      details: { fileHash, filename: data.filename, rows: preview.length, added: added.count, already: summary.already, full: summary.full, problems: summary.problems } } });
    return { added: added.count };
  }, { maxWait: 5_000, timeout: 30_000 });
  revalidatePath("/", "layout");
  return result;
}

/** Takes one imported RSVP off the list (a mistake on the sheet). Same people as the upload. An RSVP the
 * student made in OutClass is theirs and can't be removed here. */
async function removeImportedRsvpCommand(raw: unknown): Promise<{ removed: boolean }> {
  const data = removeInput.parse(raw);
  const { user } = await requireClubPermission(data.clubId, [...caps]);
  await auditSupportAction("platform.impersonation.rsvp-sheet.remove", data.clubId);
  const removed = await prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, data.clubId, user.id, caps, { sharedClubLock: true });
    await assertClubOperational(tx, data.clubId);
    const event = await eventFor(tx, data.clubId, data.eventId, true);
    const imported = await tx.importedEventRsvp.findMany({ where: { eventId: event.id }, select: { userId: true } });
    let target: string | null = null;
    for (const row of imported) if (importedRsvpKey(event.id, row.userId) === data.rsvpKey) target = row.userId;
    if (!target) return false;
    await tx.importedEventRsvp.delete({ where: { eventId_userId: { eventId: event.id, userId: target } } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: event.id, action: REMOVE_AUDIT, details: { removedUserId: target } } });
    return true;
  }, { maxWait: 5_000, timeout: 15_000 });
  if (removed) revalidatePath("/", "layout");
  return { removed };
}

export async function previewRsvpSheet(raw: unknown) {
  return actionResult(() => previewRsvpSheetCommand(raw), "previewRsvpSheet");
}
export async function confirmRsvpSheet(raw: unknown) {
  return actionResult(() => confirmRsvpSheetCommand(raw), "confirmRsvpSheet");
}
export async function removeImportedRsvp(raw: unknown) {
  return actionResult(() => removeImportedRsvpCommand(raw), "removeImportedRsvp");
}
