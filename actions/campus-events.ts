"use server";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { prisma, type AppTransactionClient } from "@/utils/prisma";
import { clubWriteTransaction, isWriteContention } from "@/utils/club-write-transaction";
import { requireAuth, requireClubPermission } from "@/utils/auth";
import { requirePlatformAdmin } from "@/utils/platform-admin";
import { RSVP_SHEET_IMPORT_PERMISSIONS, hasPermission } from "@/lib/permissions";
import { importedRsvpKey } from "@/lib/imported-rsvp-key";
import {
  eventEditorSchema,
  eventCommandSchema,
  eventReviewSchema,
  eventFiltersSchema,
} from "@/lib/campus-event-schemas";
import {
  eventDateWindow,
  eventIsPublished,
  type CampusEvent,
  type ManagedCampusEvent,
  type EventFilters,
} from "@/lib/campus-events";
import { revalidatePath } from "next/cache";
import { clubPageCache, revalidatePublicClub } from "@/lib/public-club-cache";
import { resolveViewerSchool, viewerBlockedClubIds } from "@/utils/school-scope";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ActionError, actionResult } from "@/lib/action-result";
import { adminActionResult } from "@/lib/admin-failure";
import { alumniRefusal, assertNotAlumni } from "@/utils/graduation";
const eventSelect = {
  id: true,
  clubId: true,
  title: true,
  description: true,
  date: true,
  endDate: true,
  allDay: true,
  location: true,
  isPublic: true,
  audience: true,
  revision: true,
  club: { select: { name: true, suspendedAt: true, schoolId: true } },
  publication: { select: { status: true, category: true, contact: true, rsvpEnabled: true, rsvpRequired: true, capacity: true, rsvpDeadline: true, template: true, flyerId: true, submittedAt: true, submittedBy: true, reviewedAt: true, rejectionReason: true, approvedRevision: true, publishedAt: true } },
  // Imported RSVPs (actions/rsvp-sheet.ts) count in every headcount and capacity check, never in calendars or emails.
  _count: { select: { rsvps: true, importedRsvps: true } },
} as const;
export type EventRecord = Prisma.MeetingGetPayload<{
  select: typeof eventSelect;
}>;
/** What the public board shows and eventIsPublished checks: no reviewer, submitter or rejection fields. */
const publicEventSelect = {
  ...eventSelect,
  publication: { select: { status: true, category: true, contact: true, rsvpEnabled: true, rsvpRequired: true, capacity: true, rsvpDeadline: true, template: true, flyerId: true, approvedRevision: true } },
} as const;
type PublicEventRecord = Prisma.MeetingGetPayload<{ select: typeof publicEventSelect }>;
function present(e: PublicEventRecord, preview = false): CampusEvent {
  const p = e.publication!;
  return {
    id: e.id,
    clubId: e.clubId,
    clubName: e.club.name,
    title: e.title,
    description: e.description || "",
    allDay: e.allDay,
    date: e.date.toISOString(),
    endDate: (e.endDate || e.date).toISOString(),
    location: e.location,
    revision: e.revision,
    category: p.category,
    contact: p.contact,
    rsvpEnabled: p.rsvpEnabled,
    rsvpRequired: p.rsvpRequired,
    capacity: p.capacity,
    rsvpDeadline: p.rsvpDeadline?.toISOString() || null,
    template: p.template,
    flyerUrl: p.flyerId
      ? `/api/event-flyers?eventId=${e.id}&revision=${e.revision}${preview ? "&preview=1" : ""}`
      : null,
    rsvpCount: rsvpHeadcount(e),
  };
}
/** Everyone holding a seat: RSVPs made in OutClass plus imported ones. A person is never in both. */
const rsvpHeadcount = (e: { _count: { rsvps: number; importedRsvps: number } }) => e._count.rsvps + e._count.importedRsvps;
function managed(e: EventRecord): ManagedCampusEvent {
  return {
    ...present(e, true),
    status: e.publication!.status,
    submittedAt: e.publication!.submittedAt?.toISOString() || null,
    rejectionReason: e.publication!.rejectionReason,
    reviewedAt: e.publication!.reviewedAt?.toISOString() || null,
    publishedAt: e.publication!.publishedAt?.toISOString() || null,
  };
}
/** After commit. `clubId` when the write changes what the club's page lists (not RSVP counts, which it does not show). */
function refresh(clubId?: string) {
  revalidatePath("/corkboard");
  revalidatePath("/", "layout");
  revalidatePath("/platform/events");
  // The default public board (and its RSVP counts) is a school-wide list.
  revalidatePublicClub(clubId, { directory: true });
}
/** Expected refusals that a student can act on. Production redacts thrown
 * server-action messages, so RSVP returns these as values. */
class EventUnavailable extends Error { constructor() { super("Event unavailable."); } }
class RsvpRefused extends Error {}
export type RsvpResult = { ok: true; going: boolean; count: number } | { ok: false; error: string };
async function locked(
  tx: AppTransactionClient,
  eventId: string,
  clubId?: string,
  revision?: number,
) {
  await tx.$queryRaw`SELECT id FROM "Event" WHERE id=${eventId} FOR UPDATE`;
  const e = await tx.meeting.findUnique({
    where: { id: eventId },
    select: eventSelect,
  });
  if (!e?.publication || (clubId && e.clubId !== clubId))
    throw new EventUnavailable();
  if (revision !== undefined && e.revision !== revision)
    throw new ActionError("Event changed. Reload before continuing.");
  return e;
}
/** One school's board (utils/school-scope.ts resolves which); other schools' events never match.
 * `blocked` leaves out clubs the viewer blocked, except when the board is asked for one club by id. */
async function readPublicCorkboard(schoolId: string, f: z.infer<typeof eventFiltersSchema>, savedUserId: string | null, blocked: string[] = []) {
  const range = eventDateWindow(f.period, f.date);
  const where: Prisma.MeetingWhereInput = {
    ...(savedUserId ? { saves: { some: { userId: savedUserId } } } : {}),
    club: { is: { suspendedAt: null, schoolId } },
    audience: "RECRUITMENT",
    isPublic: true,
    publication: {
      is: {
        status: "PUBLISHED",
        ...(f.category ? { category: f.category } : {}),
        ...(f.required ? { rsvpRequired: true } : {}),
      },
    },
    ...(f.clubId ? { clubId: f.clubId } : blocked.length ? { clubId: { notIn: blocked } } : {}),
    ...(f.location
      ? { location: { contains: f.location, mode: "insensitive" } }
      : {}),
    ...(range
      ? {
          date: { lt: range.end },
          OR: [
            { endDate: { gt: range.start } },
            { endDate: null, date: { gte: range.start } },
          ],
        }
      : {
          OR: [
            { endDate: { gt: new Date() } },
            { endDate: null, date: { gte: new Date() } },
          ],
        }),
    ...(f.query
      ? {
          AND: [
            {
              OR: [
                { title: { contains: f.query, mode: "insensitive" } },
                { description: { contains: f.query, mode: "insensitive" } },
                { club: { name: { contains: f.query, mode: "insensitive" } } },
                { location: { contains: f.query, mode: "insensitive" } },
              ],
            },
          ],
        }
      : {}),
  };
  const [records, total, clubs] = await Promise.all([
    prisma.meeting.findMany({
      where,
      select: publicEventSelect,
      orderBy:
        f.sort === "name"
          ? [{ title: "asc" }, { id: "asc" }]
          : [{ date: f.sort === "latest" ? "desc" : "asc" }, { id: "asc" }],
      take: 60,
      skip: f.page * 60,
    }),
    prisma.meeting.count({ where }),
    prisma.club.findMany({
      where: {
        schoolId,
        suspendedAt: null,
        ...(blocked.length ? { id: { notIn: blocked } } : {}),
        events: {
          some: {
            isPublic: true,
            audience: "RECRUITMENT",
            publication: { is: { status: "PUBLISHED" } },
          },
        },
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  return {
    events: records.filter(eventIsPublished).map((e) => present(e)),
    total,
    hasMore: (f.page + 1) * 60 < total,
    clubs,
  };
}
export async function getPublicCorkboard(input: EventFilters = {}) {
  const f = eventFiltersSchema.parse(input);
  const savedUser = f.savedOnly ? (await requireAuth()).user : null;
  const [school, blocked] = await Promise.all([resolveViewerSchool(), viewerBlockedClubIds()]);
  return readPublicCorkboard(school.id, f, savedUser?.id ?? null, blocked);
}
/** The unfiltered board for the server-rendered /corkboard page, cached per school (the school id is in the key). */
let defaultBoard: ((schoolId: string) => ReturnType<typeof readPublicCorkboard>) | undefined;
export async function getDefaultPublicCorkboard() {
  const [school, blocked] = await Promise.all([resolveViewerSchool(), viewerBlockedClubIds()]);
  // The cached board is the whole school's; someone who blocked a club reads their own.
  if (blocked.length) return readPublicCorkboard(school.id, eventFiltersSchema.parse({}), null, blocked);
  if (!defaultBoard) {
    const { unstable_cache } = await import("next/cache");
    defaultBoard = unstable_cache((schoolId: string) => readPublicCorkboard(schoolId, eventFiltersSchema.parse({}), null), ["public-corkboard-default"], { revalidate: 60, tags: ["club-directory"] });
  }
  return defaultBoard(school.id);
}
/**
 * One club's published public events, as its profile page lists them (the same visibility as
 * getPublicCorkboard({ clubId })). Club pages are the apply-surge path, so the list is shared across
 * requests (lib/public-club-cache.ts): keyed by the viewer's school and the club id, tagged with that club,
 * at most 30 s old. Every event writer revalidates the club's tag after commit (refresh(clubId), meetings,
 * flyers, Admin edits). Only the board's public projection is held: no RSVPs, saves or member-only meetings.
 */
export async function getPublicClubEvents(clubId: string) {
  const filters = eventFiltersSchema.parse({ clubId });
  if (!filters.clubId) return [];
  const school = await resolveViewerSchool();
  return clubPageCache("public-club-events-v2", filters.clubId, async (schoolId: string, clubId: string) =>
    (await readPublicCorkboard(schoolId, eventFiltersSchema.parse({ clubId }), null)).events,
  )(school.id, filters.clubId);
}
export async function getPublicCampusEvent(eventId: string) {
  z.string().uuid().parse(eventId);
  const school = await resolveViewerSchool();
  const e = await prisma.meeting.findFirst({
    where: { id: eventId, club: { is: { schoolId: school.id } } },
    select: publicEventSelect,
  });
  return e && eventIsPublished(e) ? present(e) : null;
}

export async function getSavedCampusEventIds() {
  const { user } = await requireAuth();
  const rows = await prisma.savedCampusEvent.findMany({
    where: { userId: user.id }, select: { eventId: true },
  });
  return rows.map(row => row.eventId);
}

/** Explicit, idempotent saves. Never accept a user ID from the browser. */
async function setSavedCampusEventCommand(input: unknown) {
  const { eventId, saved } = z.object({ eventId: z.string().uuid(), saved: z.boolean() }).strict().parse(input);
  const { user } = await requireAuth();
  // Alumni accounts are read-only (lib/graduation.ts): saved events are neither added nor removed.
  await assertNotAlumni(prisma, user.id, "save");
  if (!saved) {
    // Allow removal even after cancellation or withdrawal.
    await prisma.savedCampusEvent.deleteMany({ where: { userId: user.id, eventId } });
    return { saved: false };
  }
  const school = await resolveViewerSchool();
  return prisma.$transaction(async tx => {
    const event = await locked(tx, eventId);
    // Another school's event is "no longer available", like an unpublished one.
    if (!eventIsPublished(event) || event.club.schoolId !== school.id) throw new ActionError("This event is no longer available.");
    await tx.savedCampusEvent.upsert({
      where: { userId_eventId: { userId: user.id, eventId } },
      create: { userId: user.id, eventId }, update: {},
    });
    return { saved: true };
  });
}
export async function listClubCampusEvents(clubId: string) {
  z.string().uuid().parse(clubId);
  const { user } = await requireClubPermission(clubId, ["meetings.manage"]);
  return prisma.$transaction(async tx => {
    await authorizeClubTransaction(tx, clubId, user.id, ["meetings.manage"], { readOnly: true });
    return (await tx.meeting.findMany({
      where: { clubId, publication: { isNot: null } },
      select: eventSelect,
      orderBy: { date: "desc" },
    })
  ).map(managed);
  });
}
async function saveCampusEventCommand(input: unknown) {
  const d = eventEditorSchema.parse(input),
    { user } = await requireClubPermission(d.clubId, ["meetings.manage"]);
  const result = await prisma.$transaction(async (tx) => {
    await authorizeClubTransaction(tx, d.clubId, user.id, ["meetings.manage"]);
    let id = d.id;
    const content = {
      title: d.title,
      description: d.description,
      date: d.date,
      endDate: d.endDate,
      allDay: d.allDay,
      // The zone the times were typed in; an older client that sends none leaves the stored zone as it is.
      ...(d.timezone ? { timezone: d.timezone } : {}),
      location: d.location,
      audience: "RECRUITMENT",
      isPublic: true,
    };
    if (id) {
      const e = await locked(tx, id, d.clubId, d.revision);
      if (["CANCELLED", "ARCHIVED"].includes(e.publication!.status))
        throw new ActionError(
          "Create a new event instead of editing a cancelled or archived event.",
        );
      if (d.capacity !== null && d.capacity < rsvpHeadcount(e))
        throw new ActionError("Capacity cannot be lower than existing RSVPs, imported ones included.");
      await tx.meeting.update({
        where: { id },
        data: { ...content, revision: { increment: 1 } },
      });
      await tx.meetingCheckInToken.deleteMany({ where: { meetingId: id } });
    } else {
      const e = await tx.meeting.create({
        data: { clubId: d.clubId, ...content },
        select: { id: true },
      });
      id = e.id;
    }
    const fields = {
      category: d.category,
      contact: d.contact,
      rsvpEnabled: d.rsvpEnabled,
      rsvpRequired: d.rsvpRequired,
      capacity: d.capacity,
      rsvpDeadline: d.rsvpDeadline,
      template: d.template,
      status: "DRAFT",
      approvedRevision: null,
      publishedAt: null,
      ...(d.useTemplate ? { flyerId: null } : {}),
    };
    await tx.eventPublication.upsert({
      where: { eventId: id },
      create: { eventId: id, ...fields },
      update: fields,
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "event.draft.save",
        targetId: id,
        clubId: d.clubId,
      },
    });
    return managed(
      (await tx.meeting.findUnique({ where: { id }, select: eventSelect }))!,
    );
  });
  refresh(d.clubId);
  await import("@/utils/event-flyer-cleanup").then(m => m.cleanupEventFlyers()).catch(() => {});
  return result;
}
async function commandCampusEventCommand(input: unknown) {
  const d = eventCommandSchema.parse(input),
    { user } = await requireClubPermission(d.clubId, ["meetings.manage"]);
  const result = await prisma.$transaction(async (tx) => {
    await authorizeClubTransaction(tx, d.clubId, user.id, ["meetings.manage"]);
    const e = await locked(tx, d.eventId, d.clubId, d.revision),
      p = e.publication!;
    if (d.command === "SUBMIT") {
      if (!["DRAFT", "REJECTED"].includes(p.status))
        throw new ActionError("Only draft or rejected events can be submitted.");
      if (e.date <= new Date())
        throw new ActionError("Choose a future event start before submitting.");
      // The template is a complete flyer without an upload. Structured fields are canonical.
      if (!e.description?.trim() || !e.endDate)
        throw new ActionError("Complete the event details before submitting.");
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: "event.submitted",
          targetId: e.id,
          clubId: e.clubId,
          details: { revision: e.revision },
        },
      });
    } else if (["CANCELLED", "ARCHIVED"].includes(p.status))
      throw new ActionError("This event is already closed.");
    const status =
      d.command === "SUBMIT"
        ? "PENDING"
        : d.command === "WITHDRAW"
          ? "DRAFT"
          : d.command === "CANCEL"
            ? "CANCELLED"
            : "ARCHIVED";
    await tx.eventPublication.update({
      where: { eventId: e.id },
      data: {
        status,
        approvedRevision: null,
        publishedAt: null,
        ...(d.command === "SUBMIT"
          ? {
              submittedAt: new Date(),
              submittedBy: user.id,
              reviewedAt: null,
              reviewedBy: null,
              rejectionReason: null,
            }
          : {}),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: `event.${status.toLowerCase()}`,
        targetId: e.id,
        clubId: e.clubId,
        details: { revision: e.revision },
      },
    });
    return managed(
      (await tx.meeting.findUnique({
        where: { id: e.id },
        select: eventSelect,
      }))!,
    );
  });
  refresh(d.clubId);
  return result;
}
export async function listEventApprovals(status = "PENDING") {
  const actor = await requirePlatformAdmin();
  z.enum(["PENDING", "PUBLISHED", "REJECTED"]).parse(status);
  const [rows, pendingCount] = await Promise.all([
    prisma.meeting.findMany({
      where: { publication: { is: { status } } },
      select: eventSelect,
      orderBy: { publication: { submittedAt: "asc" } },
      take: 100,
    }),
    prisma.eventPublication.count({ where: { status: "PENDING" } }),
  ]);
  await prisma.auditLog.create({
    data: {
      actorId: actor.id,
      action: "event.approvals.read",
      targetId: status,
    },
  });
  return { events: rows.map(managed), pendingCount };
}
async function reviewCampusEventCommand(input: unknown) {
  const d = eventReviewSchema.parse(input),
    actor = await requirePlatformAdmin({ fresh: true });
  let reviewedClubId = "";
  const result = await prisma.$transaction(async (tx) => {
    const e = await locked(tx, d.eventId, undefined, d.revision),
      p = e.publication!;
    reviewedClubId = e.clubId;
    if (p.status !== "PENDING")
      throw new ActionError("This submission is no longer pending.");
    const membership = await tx.clubMember.findUnique({
      where: { userId_clubId: { userId: actor.id, clubId: e.clubId } },
    });
    // Only a successful independent review clears prior authorship. Submission or
    // rejection must not erase edits still awaiting approval (including legacy edits).
    // Read the durable audit baseline: draft edits clear Publication.reviewedAt.
    const baseline = await tx.auditLog.findFirst({
      where: { targetId: e.id, action: "event.published" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    // Support impersonation preserves the real actor in the same AuditLog.
    const authored = await tx.auditLog.findFirst({
      where: {
        targetId: e.id,
        actorId: actor.id,
        // Include timestamp ties conservatively rather than lose an author's edit.
        ...(baseline ? { createdAt: { gte: baseline.createdAt } } : {}),
        action: {
          in: [
            "event.draft.save",
            "event.flyer.upload",
            "event.submitted",
            "meeting.save",
            "platform.meeting.change",
          ],
        },
      },
      select: { id: true },
    });
    if (
      p.submittedBy === actor.id ||
      hasPermission(membership, "meetings.manage") ||
      authored
    )
      throw new ActionError(
        "You cannot approve or reject your own club's event. Another administrator must review it.",
      );
    if (d.approved && e.date <= new Date())
      throw new ActionError(
        "The event has already started. Return it for updated dates.",
      );
    await tx.eventPublication.update({
      where: { eventId: e.id },
      data: {
        status: d.approved ? "PUBLISHED" : "REJECTED",
        reviewedAt: new Date(),
        reviewedBy: actor.id,
        rejectionReason: d.approved ? null : d.reason,
        approvedRevision: d.approved ? e.revision : null,
        publishedAt: d.approved ? new Date() : null,
      },
    });
    for (const action of d.approved
      ? ["event.approved", "event.published"]
      : ["event.rejected"])
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action,
          targetId: e.id,
          clubId: e.clubId,
          reason: d.reason || "Approved for public Corkboard",
          details: { revision: e.revision, submittedBy: p.submittedBy },
        },
      });
    return { success: true };
  });
  refresh(reviewedClubId);
  return result;
}
export async function getCampusEventRsvp(eventId: string) {
  z.string().uuid().parse(eventId);
  const { user } = await requireAuth();
  const r = await prisma.eventRsvp.findUnique({
    where: { eventId_userId: { eventId, userId: user.id } },
    select: { eventId: true },
  });
  return { going: !!r };
}
export async function setCampusEventRsvp(input: unknown): Promise<RsvpResult> {
  const d = z
      .object({ eventId: z.string().uuid(), going: z.boolean() })
      .strict()
      .parse(input),
    { user } = await requireAuth();
  // Alumni accounts are read-only (lib/graduation.ts): no RSVP or cancellation, public events included.
  const refusal = await alumniRefusal(prisma, user.id, "rsvp");
  if (refusal) return { ok: false, error: refusal };
  // Every RSVP for one event waits on its row lock (capacity is exact). A short
  // lock timeout turns a pile-up into a prompt "try again" instead of a 5 s hang.
  // RSVP is for the viewer's own school's events; cancelling an existing RSVP stays possible.
  const school = d.going ? await resolveViewerSchool() : null;
  let result: { going: boolean; count: number };
  try { result = await clubWriteTransaction(async (tx) => {
    const scope = await tx.meeting.findUnique({ where: { id: d.eventId }, select: { clubId: true } });
    if (!scope) throw new EventUnavailable();
    await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${scope.clubId} FOR SHARE`;
    const e = await locked(tx, d.eventId);
    if (school && e.club.schoolId !== school.id) throw new EventUnavailable();
    const existing = await tx.eventRsvp.findUnique({
        where: { eventId_userId: { eventId: d.eventId, userId: user.id } },
      });
    // A leader imported this person's RSVP from another list: their own RSVP takes its place, seat kept.
    const imported = d.going && !existing ? await tx.importedEventRsvp.findUnique({ where: { eventId_userId: { eventId: d.eventId, userId: user.id } }, select: { userId: true } }) : null;
    if (!d.going) {
      await tx.eventRsvp.deleteMany({
        where: { eventId: d.eventId, userId: user.id },
      });
    } else if (!existing) {
      const p = e.publication!,
        now = new Date();
      if (
        !eventIsPublished(e) ||
        !p.rsvpEnabled ||
        e.date <= now ||
        (p.rsvpDeadline && p.rsvpDeadline <= now)
      )
        throw new RsvpRefused("RSVP is closed or this event is no longer published.");
      if (!imported && p.capacity !== null && rsvpHeadcount(e) >= p.capacity)
        throw new RsvpRefused("This event is full.");
      if (imported) await tx.importedEventRsvp.delete({ where: { eventId_userId: { eventId: d.eventId, userId: user.id } } });
      await tx.eventRsvp.create({
        data: { eventId: d.eventId, userId: user.id },
      });
    } else if (!eventIsPublished(e))
      throw new RsvpRefused(
        "This event is no longer published. You can still cancel your RSVP.",
      );
    const count = await tx.eventRsvp.count({ where: { eventId: d.eventId } }) + await tx.importedEventRsvp.count({ where: { eventId: d.eventId } });
    if (!!existing !== d.going)
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: d.going ? "event.rsvp.create" : "event.rsvp.cancel",
          targetId: e.id,
          clubId: e.clubId,
        },
      });
    return { going: d.going, count };
  }); } catch (error) {
    if (error instanceof RsvpRefused) return { ok: false, error: error.message };
    if (error instanceof EventUnavailable) return { ok: false, error: "This event is no longer available." };
    if (isWriteContention(error)) return { ok: false, error: "Many people are responding right now. Please try again." };
    throw error;
  }
  refresh();
  return { ok: true, ...result };
}
/** RSVP intent only; check-in attendance is a separate canonical record. */
export async function getCampusEventRsvpDashboard(clubId: string, eventId: string) {
  z.string().uuid().parse(clubId); z.string().uuid().parse(eventId);
  const { user } = await requireClubPermission(clubId, ["meetings.attendance"]);
  return prisma.$transaction(async tx => {
    const member = await authorizeClubTransaction(tx, clubId, user.id, ["meetings.attendance"], { readOnly: true });
    const event = await tx.meeting.findFirst({ where: { id: eventId, clubId, publication: { isNot: null } }, select: { id: true, publication: { select: { capacity: true } } } });
    if (!event?.publication) throw new ActionError("Event unavailable.");
  const person = {
    email: true,
    studentProfile: { select: { firstName: true, lastName: true } },
    applications: {
      where: {
        clubId,
        status: { not: "DRAFTING" as const },
        round: { anonymousReview: true },
      },
      select: { id: true },
      take: 1,
    },
  };
  const [rows, imported] = await Promise.all([
    tx.eventRsvp.findMany({ where: { eventId }, select: { createdAt: true, user: { select: person } }, orderBy: { createdAt: "asc" } }),
    // Imported RSVPs (actions/rsvp-sheet.ts) are listed too, marked imported. The key names the row for
    // removal without sending an account ID to the browser.
    tx.importedEventRsvp.findMany({ where: { eventId }, select: { importedAt: true, userId: true, user: { select: person } }, orderBy: { importedAt: "asc" } }),
  ]);
  const shown = (u: { email: string; studentProfile: { firstName: string; lastName: string } | null; applications: { id: string }[] }) => ({
    name: u.applications.length
      ? "Anonymous applicant"
      : u.studentProfile
        ? `${u.studentProfile.firstName} ${u.studentProfile.lastName}`
        : u.email,
    email: u.applications.length ? null : u.email,
  });
  const attendees = [
    ...rows.map((r) => ({ createdAt: r.createdAt.toISOString(), ...shown(r.user), imported: false as const, importKey: null })),
    ...imported.map((r) => ({ createdAt: r.importedAt.toISOString(), ...shown(r.user), imported: true as const, importKey: importedRsvpKey(eventId, r.userId) })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // Whoever may upload a list may take an imported RSVP off it (actions/rsvp-sheet.ts removeImportedRsvp).
  const canRemoveImported = RSVP_SHEET_IMPORT_PERMISSIONS.every(permission => hasPermission(member, permission));

    return { eventId, capacity: event.publication.capacity, count: attendees.length, imported: imported.length, canRemoveImported, attendees };
  }, { isolationLevel: "RepeatableRead" });
}
export async function getCampusEventAttendees(clubId: string, eventId: string) {
  return (await getCampusEventRsvpDashboard(clubId, eventId)).attendees;
}
/** Keep cancellation available after withdrawal without exposing the new unapproved content. */
export async function getMyCampusEventRsvps() {
  const { user } = await requireAuth();
  const rows = await prisma.eventRsvp.findMany({
    where: { userId: user.id },
    select: {
      eventId: true,
      event: {
        select: {
          club: { select: { suspendedAt: true } },
          title: true,
          date: true,
          endDate: true,
          isPublic: true,
          audience: true,
          revision: true,
          publication: { select: { status: true, approvedRevision: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return rows.map((r) => ({
    eventId: r.eventId,
    title: eventIsPublished(r.event) ? r.event.title : "Event unavailable",
    available: eventIsPublished(r.event),
  }));
}

/** Elevated administrative visibility; public projections still require publication. */
export async function listAdminCampusEvents(input: unknown) {
  const actor = await requirePlatformAdmin();
  const f = z.object({ query: z.string().trim().max(200).default(""), status: z.enum(["", "DRAFT", "PENDING", "PUBLISHED", "REJECTED", "CANCELLED", "ARCHIVED"]).default("") }).strict().parse(input);
  const events = await prisma.meeting.findMany({ where: { publication: { is: f.status ? { status: f.status } : {} }, ...(f.query ? { OR: [{ title: { contains: f.query, mode: "insensitive" } }, { club: { name: { contains: f.query, mode: "insensitive" } } }] } : {}) }, select: eventSelect, orderBy: [{ date: "desc" }, { id: "asc" }], take: 100 });
  await prisma.auditLog.create({ data: { actorId: actor.id, action: "platform.corkboard.read", targetId: "events", details: { result: "success", status: f.status } } });
  return events.map(managed);
}

export async function saveCampusEvent(...args: Parameters<typeof saveCampusEventCommand>) {
  return actionResult(() => saveCampusEventCommand(...args), "saveCampusEvent")
}

export async function commandCampusEvent(...args: Parameters<typeof commandCampusEventCommand>) {
  return actionResult(() => commandCampusEventCommand(...args), "commandCampusEvent")
}

export async function reviewCampusEvent(...args: Parameters<typeof reviewCampusEventCommand>) {
  return adminActionResult(() => reviewCampusEventCommand(...args), "reviewCampusEvent")
}

export async function setSavedCampusEvent(...args: Parameters<typeof setSavedCampusEventCommand>) {
  return actionResult(() => setSavedCampusEventCommand(...args), "setSavedCampusEvent")
}
