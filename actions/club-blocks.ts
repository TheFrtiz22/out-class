"use server";
import { z } from "zod";
import { prisma } from "@/utils/prisma";
import { requireAuth } from "@/utils/auth";
import { resolveAccountSchool } from "@/utils/school-scope";
import { hasWorkspace } from "@/lib/permissions";

const blockInput = z.object({ clubId: z.string().uuid(), blocked: z.boolean() }).strict();
export type BlockedClub = { clubId: string; name: string; color: string | null; logoUrl: string | null };
export type ClubBlockResult = { ok: true; blocked: boolean } | { ok: false; error: string };
const UNAVAILABLE = "This club is no longer available.";

/** The signed-in person's own blocked clubs, by name. Nothing tells a club that it is blocked. */
export async function getBlockedClubs(): Promise<BlockedClub[]> {
  const { user } = await requireAuth();
  const rows = await prisma.clubBlock.findMany({
    where: { userId: user.id },
    select: { clubId: true, club: { select: { name: true, color: true, logoUrl: true } } },
    orderBy: { club: { name: "asc" } },
  });
  return rows.map(({ clubId, club }) => ({ clubId, ...club }));
}

/**
 * Block or unblock a club (App Store guideline 1.2). A blocked club leaves this person's Explore, search,
 * saved clubs and event board (utils/school-scope.ts viewerBlockedClubIds), its future announcements arrive
 * already archived (utils/announcement-publication.ts), and the ones already in their inbox are archived, which also
 * stops any email or push still waiting. Applications, interviews, decisions and membership are untouched.
 * Idempotent. Refusals are returned, not thrown, because production redacts thrown action messages.
 */
// Alumni may still block: like reporting, it stays available to every signed-in account (lib/graduation.ts).
export async function setClubBlock(input: unknown): Promise<ClubBlockResult> {
  const { user, impersonation } = await requireAuth();
  if (impersonation) return { ok: false, error: "Clubs can’t be blocked during a support session." };
  const parsed = blockInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: UNAVAILABLE };
  const { clubId, blocked } = parsed.data;
  if (!blocked) {
    await prisma.clubBlock.deleteMany({ where: { userId: user.id, clubId } });
    return { ok: true, blocked: false };
  }
  // Another school's club answers like one that does not exist.
  const school = await resolveAccountSchool(user.id);
  const club = await prisma.club.findFirst({ where: { id: clubId, schoolId: school.id }, select: { id: true } });
  if (!club) return { ok: false, error: UNAVAILABLE };
  const member = await prisma.clubMember.findUnique({
    where: { userId_clubId: { userId: user.id, clubId } },
    select: { status: true, alumniSince: true, isOwner: true, permissions: true, interviewOffices: true },
  });
  if (member && hasWorkspace(member)) return { ok: false, error: "You help run this club, so you can’t block it." };
  await prisma.$transaction([
    // Waits for an announcement being published now (it holds the club's row first), so its inbox row is archived too.
    prisma.$queryRaw`SELECT id FROM "Club" WHERE id=${clubId} FOR SHARE`,
    prisma.clubBlock.createMany({ data: [{ userId: user.id, clubId }], skipDuplicates: true }),
    prisma.userNotification.updateMany({
      where: { userId: user.id, clubId, announcementId: { not: null }, archivedAt: null },
      data: { archivedAt: new Date() },
    }),
  ]);
  return { ok: true, blocked: true };
}
