"use server";

import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { lockOperationalClub } from "@/lib/club-suspension";
import { revalidatePath } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { clubProfileSchema, profileDraft } from "@/lib/club-marketing";
import { z } from "zod";
import { prisma } from "@/utils/prisma";
import { requireAuth, requireClubPermission } from "@/utils/auth";
import { boundedParse } from "@/lib/bounded-input";
import { ActionError, actionResult } from "@/lib/action-result";

type ClubSettingsInput = {
  clubId: string; name: string; tagline: string; description: string; expectedProfile?: string;
} & Partial<import("@/lib/club-marketing").ClubProfileDraft>;

/** Refusals a leader can act on (a profile changed in another tab, maintenance) are returned as
 * ActionError results so their message survives production builds. */
export async function updateClubSettings(input: ClubSettingsInput) {
  return actionResult(() => updateClubSettingsCommand(input), "updateClubSettings");
}

async function updateClubSettingsCommand(input: ClubSettingsInput) {
  const data = boundedParse(clubProfileSchema.partial().extend({
    expectedProfile: z.string().max(300000).optional(),
    clubId: z.string().uuid(), name: z.string().trim().min(1).max(150),
    tagline: z.string().max(300), description: z.string().max(10000),
  }), input);
  const { user } = await requireClubPermission(data.clubId, ["club.settings"]);
  const { clubId, expectedProfile, ...fields } = data;
  const { clubWriteTransaction } = await import("@/utils/club-write-transaction");
  const { assertClubImageAssignment, releaseReplacedClubImages } = await import("@/utils/club-asset-storage");
  // Set inside the transaction; the `as` keeps TypeScript from narrowing it to null.
  let images = null as { previous: Parameters<typeof releaseReplacedClubImages>[1]; next: Parameters<typeof releaseReplacedClubImages>[2] } | null;
  const result = await clubWriteTransaction(async (tx) => {
    await authorizeClubTransaction(tx, data.clubId, user.id, ["club.settings"]);
    const previous = await tx.club.findUniqueOrThrow({ where: { id: clubId } });
    if (expectedProfile !== undefined) {
      // An editor opened before shortName existed sends a snapshot without it and never writes it; compare
      // like for like. A request that does write shortName is always checked against it.
      const withShortName = fields.shortName !== undefined || snapshotHasShortName(expectedProfile);
      const snapshot = (club: typeof previous) => {
        const profile = clubProfileSchema.parse(profileDraft(club));
        if (!withShortName) delete profile.shortName;
        return JSON.stringify(profile);
      };
      const actual = snapshot(previous);
      const next = snapshot({ ...previous, ...fields });
      if (actual !== expectedProfile && actual !== next) throw new ActionError("This club profile changed while you were editing. Your private draft is retained. Reopen to compare before publishing.", "STALE");
    }
    await assertClubImageAssignment(tx, clubId, fields, previous);
    await tx.club.update({ where: { id: clubId }, data: fields });
    images = { previous, next: { ...previous, ...fields } };
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.settings.update",
        targetId: clubId,
        clubId,
      },
    });
    return { success: true };
  });
  // After commit, and before the best-effort image cleanup, so a cleanup failure cannot skip it.
  revalidatePublicClub(clubId, { directory: true });
  revalidatePath(`/club/${clubId}`);
  // Delete images this save replaced (best effort, logged on failure).
  if (images) await releaseReplacedClubImages(clubId, images.previous, images.next);
  return result;
}
function snapshotHasShortName(snapshot: string) {
  try { const parsed: unknown = JSON.parse(snapshot); return !!parsed && typeof parsed === "object" && "shortName" in parsed; } catch { return false; }
}
export async function getClubTasks(clubId: string) {
  await requireClubPermission(clubId, ["tasks.manage"]);
  return prisma.clubTask.findMany({
    where: { clubId },
    orderBy: { createdAt: "desc" },
  });
}
export async function saveClubTask(input: {
  clubId: string;
  id?: string;
  title: string;
  description?: string;
  status: string;
}) {
  // No current caller uses this pre-assignment API. Keep the endpoint fail-closed
  // for old clients instead of accepting revisionless writes or creating orphan tasks.
  const clubId = z.string().uuid().parse(input.clubId);
  await requireClubPermission(clubId, ["tasks.manage"]);
  throw new Error("Legacy task writes are disabled. Reload and use the current Tasks workspace.");
}

/** Returns refusals (an already managed club, an alumni account) as ActionError results. */
export async function requestClubClaim(clubId: string, explanation: string) {
  return actionResult(() => requestClubClaimCommand(clubId, explanation), "requestClubClaim");
}

async function requestClubClaimCommand(clubId: string, explanation: string) {
  const data = z
    .object({
      clubId: z.string().uuid(),
      explanation: z.string().trim().min(10).max(3000),
    })
    .parse({ clubId, explanation });
  const { user } = await requireAuth();
  if (!(await prisma.club.findUnique({ where: { id: clubId } })))
    throw new ActionError("This club is no longer listed. Refresh the directory and try again.", "NOT_FOUND");
  return prisma.$transaction(async (tx) => {
    await lockOperationalClub(tx, data.clubId);
    // Alumni cannot join clubs or take club roles, so they cannot claim one (lib/graduation.ts).
    const { alumniRefusal } = await import("@/utils/graduation");
    const alumni = await alumniRefusal(tx, user.id, "join");
    if (alumni) throw new ActionError(alumni, "ALUMNI");
    const club = await tx.club.findUnique({ where: { id: data.clubId } });
    if (
      !club ||
      club.claimedAt ||
      (await tx.clubMember.count({
        where: { clubId: data.clubId, isOwner: true },
      }))
    )
      throw new ActionError(
        "This club is already managed. Ask an existing manager for an invitation.",
        "ALREADY_MANAGED",
      );
    const existing = await tx.clubClaim.findFirst({
      where: { clubId: data.clubId, userId: user.id, status: "PENDING" },
    });
    if (existing) return existing;
    const claim = await tx.clubClaim.create({
      data: { ...data, userId: user.id },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "club.claim.request",
        targetId: claim.id,
        clubId: data.clubId,
      },
    });
    return claim;
  });
}
