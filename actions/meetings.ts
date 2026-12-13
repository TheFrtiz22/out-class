"use server";
import { ActionError, actionResult } from "@/lib/action-result";
import { assertClubOperational, lockOperationalClub } from "@/lib/club-suspension";
import { schoolPublicMeetingVisibility } from "@/lib/campus-events";
import { resolveAccountSchool, resolveViewerSchool } from "@/utils/school-scope";
import { createHash, randomBytes } from "node:crypto";
import {
  closeMeetingCheckInShortLinks,
  createMeetingCheckInShortLink,
  deleteStaleMeetingCheckInShortLinks,
} from "@/lib/short-link-store";
import { z } from "zod";
import { prisma } from "@/utils/prisma";
import { requireAuth, requireClubPermission } from "@/utils/auth";
import { assertNotAlumni } from "@/utils/graduation";
import { hasPermission, activeMemberWhere, isActiveMembership } from "@/lib/permissions";
import {
  meetingInputSchema,
  meetingFields,
  canReadMeeting,
  TOKEN_LIFETIME_MS,
  type CheckInResult,
} from "@/lib/meetings";
import { revalidatePath } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { boundedParse } from "@/lib/bounded-input";
import { reopenPublishedEventOnVisibleChange, studentVisibleMeetingFields } from "@/lib/meeting-publication";
export async function listMeetings(clubId?: string) {
  const { user } = await requireAuth();
  if (clubId) z.string().uuid().parse(clubId);
  // Public meetings are listed from the viewer's school only; member meetings follow membership.
  const school = await resolveViewerSchool();
  return prisma.meeting.findMany({
    where: {
      ...(clubId ? { clubId } : {}),
      OR: [
        schoolPublicMeetingVisibility(school.id),
        { club: { members: { some: { userId: user.id, ...activeMemberWhere } } } },
      ],
    },
    select: meetingFields,
    orderBy: [{ date: "desc" }, { id: "asc" }],
  });
}
async function getMeetingCommand(meetingId: string) {
  z.string().uuid().parse(meetingId);
  const { user } = await requireAuth();
  // Another school's public meeting is unavailable by id too; member meetings follow membership.
  const school = await resolveViewerSchool();
  const meeting = await prisma.meeting.findFirst({
    where: {
      id: meetingId,
      OR: [
        schoolPublicMeetingVisibility(school.id),
        { club: { members: { some: { userId: user.id, ...activeMemberWhere } } } },
      ],
    },
    select: meetingFields,
  });
  if (!meeting) throw new ActionError("Meeting unavailable or access denied. Check the link or ask the club for a new one.", "NOT_FOUND");
  return meeting;
}
async function saveMeetingCommand(input: unknown) {
  const data = boundedParse(meetingInputSchema, input);
  const { user } = await requireClubPermission(data.clubId, [
    "meetings.manage",
  ]);
  const saved = await prisma.$transaction(async (tx) => {
    await lockOperationalClub(tx, data.clubId);
    const { id, revision, ...fields } = data;
    const values = { ...fields, isPublic: data.audience === "RECRUITMENT" };
    let meeting;
    let returnedForApproval = false;
    if (id) {
      const before = await tx.meeting.findFirst({ where: { id, clubId: data.clubId }, select: studentVisibleMeetingFields });
      const result = await tx.meeting.updateMany({
        where: { id, clubId: data.clubId, revision },
        data: { ...values, revision: { increment: 1 } },
      });
      if (result.count !== 1)
        throw new ActionError(
          "Meeting changed or is unavailable. Reload before editing.",
          "STALE",
        );
      // A change students see sends an approved event back for approval; agenda, recap and resources do not.
      returnedForApproval = await reopenPublishedEventOnVisibleChange(tx, id, before, values);
      await tx.meetingCheckInToken.deleteMany({ where: { meetingId: id } });
      meeting = await tx.meeting.findUnique({
        where: { id },
        select: meetingFields,
      });
    } else
      meeting = await tx.meeting.create({
        data: values,
        select: meetingFields,
      });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "meeting.save",
        targetId: meeting!.id,
        clubId: data.clubId,
        ...(returnedForApproval ? { details: { publication: "returned to draft for approval" } } : {}),
      },
    });
    return { ...meeting!, returnedForApproval };
  });
  // After commit, so a concurrent reader cannot refill the club's page cache with the pre-save meeting
  // (a members-only switch would otherwise stay public for up to 30 s).
  revalidatePath("/", "layout");
  revalidatePath("/meetings");
  revalidatePath("/corkboard");
  revalidatePublicClub(data.clubId, { directory: true });
  return saved;
}
async function issueMeetingCheckInCommand(clubId: string, meetingId: string) {
  const { user } = await requireClubPermission(clubId, ["meetings.attendance"]);
  return prisma.$transaction(async (tx) => {
    await lockOperationalClub(tx, clubId);
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${meetingId} FOR UPDATE`;
    const meeting = await tx.meeting.findFirst({
      where: { id: meetingId, clubId },
    });
    if (!meeting) throw new ActionError("Meeting unavailable. Reload the meetings list.", "NOT_FOUND");
    await assertClubOperational(tx, meeting.clubId);
    const now = new Date();
    if (
      now.getTime() < meeting.date.getTime() - 3600000 ||
      now.getTime() > (meeting.endDate || meeting.date).getTime() + 6 * 3600000
    )
      throw new ActionError(
        "Attendance opens one hour before the meeting and closes six hours after its end (or start if no end is set).",
      );
    const token = randomBytes(32).toString("hex"),
      expiresAt = new Date(now.getTime() + TOKEN_LIFETIME_MS);
    await tx.meetingCheckInToken.deleteMany({
      where: { meetingId, expiresAt: { lte: now } },
    });
    await tx.meetingCheckInToken.create({
      data: {
        meetingId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiresAt,
        issuedBy: user.id,
      },
    });
    // The compact /q link is part of the same transaction as its token. Links
    // whose tokens can no longer be valid are removed so raw tokens do not
    // accumulate in PlatformContent.
    await deleteStaleMeetingCheckInShortLinks(
      tx,
      meetingId,
      new Date(now.getTime() - TOKEN_LIFETIME_MS),
    );
    const { code: shortCode, shortUrl } = await createMeetingCheckInShortLink(tx, {
      clubId,
      meetingId,
      token,
      createdAt: now,
      expiresAt,
    });
    return { token, expiresAt: expiresAt.toISOString(), shortCode, shortUrl };
  });
}
async function closeMeetingCheckInCommand(clubId: string, meetingId: string) {
  await requireClubPermission(clubId, ["meetings.attendance"]);
  return prisma.$transaction(async (tx) => {
    await lockOperationalClub(tx, clubId);
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${meetingId} FOR UPDATE`;
    if (!(await tx.meeting.findFirst({ where: { id: meetingId, clubId } })))
      throw new ActionError("Meeting unavailable. Reload the meetings list.", "NOT_FOUND");
    await tx.meetingCheckInToken.deleteMany({ where: { meetingId } });
    await closeMeetingCheckInShortLinks(tx, meetingId);
    return { success: true };
  });
}
async function checkInMeetingCommand(
  meetingId: string,
  token: string,
): Promise<CheckInResult> {
  z.string().uuid().parse(meetingId);
  if (!/^[a-f0-9]{64}$/.test(token))
    throw new ActionError(
      "Invalid check-in code. Scan the current QR code at the meeting.",
    );
  const { user } = await requireAuth();
  // Alumni cannot check in (lib/graduation.ts); their past attendance stays in their history.
  await assertNotAlumni(prisma, user.id, "checkIn");
  // Callers who may not check in to this meeting get the same result as for a
  // meeting that does not exist; club state is reported only to eligible callers.
  const unavailable = () =>
    new ActionError("Meeting unavailable. Scan the current QR code at the meeting.", "NOT_FOUND");
  return prisma.$transaction(async (tx) => {
    const scope = await tx.meeting.findUnique({ where: { id: meetingId }, select: { clubId: true } });
    if (!scope) throw unavailable();
    // Lock order: club share lock, then the meeting row, then the member's own row.
    // The meeting is shared so a room of members checks in side by side; issuing or
    // closing the code takes it exclusively and still waits for check-ins in progress.
    // The member's own row orders their concurrent tabs (unique (eventId, studentId)).
    // The suspension state is read after eligibility is known.
    await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${scope.clubId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${meetingId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
    const meeting = await tx.meeting.findUnique({ where: { id: meetingId }, include: { publication: true } });
    if (!meeting) throw unavailable();
    const membership = await tx.clubMember.findUnique({
      where: { userId_clubId: { userId: user.id, clubId: meeting.clubId } },
    });
    if (!canReadMeeting(meeting, membership)) throw unavailable();
    if (!isActiveMembership(membership)) {
      // A public recruitment meeting admits non-members, but only students at the club's own school
      // (the same rule as applying, actions/applications.ts). Read inside this transaction so a room
      // of visitors checking in never waits on a second pool connection.
      const club = await tx.club.findUnique({ where: { id: meeting.clubId }, select: { schoolId: true } });
      const school = await resolveAccountSchool(user.id, tx);
      if (!club || club.schoolId !== school.id) throw unavailable();
    }
    await assertClubOperational(tx, meeting.clubId);
    const access = await tx.meetingCheckInToken.findFirst({
      where: {
        meetingId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        expiresAt: { gt: new Date() },
      },
    });
    if (!access)
      throw new ActionError(
        "This code has expired or was closed. Scan the current QR code at the meeting.",
        "CLOSED",
      );
    const issuer = await tx.clubMember.findUnique({
      where: {
        userId_clubId: { userId: access.issuedBy, clubId: meeting.clubId },
      },
    });
    const issuerUser = await tx.user.findUnique({
      where: { id: access.issuedBy },
      select: { disabledAt: true },
    });
    if (
      !issuerUser ||
      issuerUser.disabledAt ||
      !hasPermission(issuer, "meetings.attendance")
    )
      throw new ActionError(
        "This check-in session is no longer available. Ask a meeting manager to reopen it.",
        "CLOSED",
      );
    const where = {
      eventId_studentId: { eventId: meetingId, studentId: user.id },
    };
    const existing = await tx.eventAttendance.findUnique({ where });
    if (existing)
      return {
        status: "already-checked-in",
        checkedInAt: existing.checkedInAt.toISOString(),
      };
    const attendance = await tx.eventAttendance.create({
      data: { eventId: meetingId, studentId: user.id },
    });
    revalidatePath("/", "layout");
    return {
      status: "checked-in",
      checkedInAt: attendance.checkedInAt.toISOString(),
    };
  });
}
async function meetingAttendanceCommand(clubId: string, meetingId: string) {
  await requireClubPermission(clubId, ["meetings.attendance"]);
  if (!(await prisma.meeting.findFirst({ where: { id: meetingId, clubId } })))
    throw new ActionError("Meeting unavailable. Reload the meetings list.", "NOT_FOUND");
  // Do not disclose names for applicants currently in anonymous review.
  const rows = await prisma.eventAttendance.findMany({
    where: { eventId: meetingId, event: { clubId } },
    select: {
      id: true,
      checkedInAt: true,
      student: {
        select: {
          id: true,
          email: true,
          studentProfile: { select: { firstName: true, lastName: true } },
          applications: {
            where: {
              clubId,
              status: { not: "DRAFTING" },
              round: { anonymousReview: true },
            },
            select: { id: true },
          },
        },
      },
    },
    orderBy: { checkedInAt: "asc" },
  });
  return rows.map((r) => ({
    id: r.id,
    checkedInAt: r.checkedInAt.toISOString(),
    name: r.student.applications.length
      ? "Anonymous applicant"
      : r.student.studentProfile
        ? `${r.student.studentProfile.firstName} ${r.student.studentProfile.lastName}`
        : r.student.email,
    email: r.student.applications.length ? null : r.student.email,
  }));
}
export async function recruitmentAttendanceSummary(
  clubId: string,
  applicationId: string,
) {
  // Read only through /api/workspace, which answers every failure generically.
  const { membership } = await requireClubPermission(clubId, []);
  if (
    !hasPermission(membership, "applications.review") &&
    !hasPermission(membership, "applicants.identify")
  )
    throw new Error("Applicant review access required.");
  const application = await prisma.application.findFirst({
    where: { id: applicationId, clubId, status: { not: "DRAFTING" } },
    select: { studentId: true, round: { select: { anonymousReview: true } } },
  });
  if (
    !application ||
    (!application.round.anonymousReview &&
      !hasPermission(membership, "applicants.identify"))
  )
    throw new Error("Applicant unavailable.");
  const where = {
    clubId,
    audience: "RECRUITMENT",
    isPublic: true,
    date: { lte: new Date() },
  };
  const [held, attended] = await Promise.all([
    prisma.meeting.count({ where }),
    prisma.eventAttendance.count({
      where: { studentId: application.studentId, event: where },
    }),
  ]);
  return { held, attended };
}

export async function getMeeting(...args: Parameters<typeof getMeetingCommand>) {
  return actionResult(() => getMeetingCommand(...args), "getMeeting")
}

export async function saveMeeting(...args: Parameters<typeof saveMeetingCommand>) {
  return actionResult(() => saveMeetingCommand(...args), "saveMeeting")
}

export async function issueMeetingCheckIn(...args: Parameters<typeof issueMeetingCheckInCommand>) {
  return actionResult(() => issueMeetingCheckInCommand(...args), "issueMeetingCheckIn")
}

export async function closeMeetingCheckIn(...args: Parameters<typeof closeMeetingCheckInCommand>) {
  return actionResult(() => closeMeetingCheckInCommand(...args), "closeMeetingCheckIn")
}

export async function checkInMeeting(...args: Parameters<typeof checkInMeetingCommand>) {
  return actionResult(() => checkInMeetingCommand(...args), "checkInMeeting")
}

export async function meetingAttendance(...args: Parameters<typeof meetingAttendanceCommand>) {
  return actionResult(() => meetingAttendanceCommand(...args), "meetingAttendance")
}
