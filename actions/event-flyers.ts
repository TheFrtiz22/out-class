"use server";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireClubPermission } from "@/utils/auth";
import { prisma } from "@/utils/prisma";
import { privateFlyerStorage } from "@/utils/event-flyer-storage";
import { validateProfileFile } from "@/lib/student-profile";
import { auditSupportAction } from "@/utils/support-audit";
import { revalidatePath } from "next/cache";
import { revalidatePublicClub } from "@/lib/public-club-cache";
import { UPLOAD_QUOTA_MESSAGES, UPLOAD_QUOTAS, uploadQuotaError, uploadWindowStart } from "@/lib/upload-quotas";
import { ActionError, actionResult } from "@/lib/action-result";
import { REQUEST_UPLOAD_MAX_BYTES, REQUEST_UPLOAD_MAX_LABEL } from "@/lib/upload-limits"
async function uploadEventFlyerCommand(input: FormData) {
  if (
    [...input.keys()].some(
      (k) => !["eventId", "clubId", "revision", "file"].includes(k),
    ) ||
    ["eventId", "clubId", "revision", "file"].some(
      (k) => input.getAll(k).length !== 1,
    )
  )
    throw new ActionError("Provide one event, revision, club and file.");
  const eventId = z.string().uuid().parse(input.get("eventId")),
    clubId = z.string().uuid().parse(input.get("clubId")),
    revision = z.coerce.number().int().min(0).parse(input.get("revision"));
  const { user } = await requireClubPermission(clubId, ["meetings.manage"]);
  const file = input.get("file");
  if (!file || typeof file === "string" || !file.size || file.size > REQUEST_UPLOAD_MAX_BYTES)
    throw new ActionError(`Choose a JPEG, PNG or WebP up to ${REQUEST_UPLOAD_MAX_LABEL}.`);
  const bytes = new Uint8Array(await file.arrayBuffer()),
    mime = validateProfileFile(bytes, file.type, "flyer");
  const ext =
    mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "webp";
  const path = `${clubId}/${eventId}/${randomUUID()}.${ext}`;
  // Lock before issuing Storage capabilities; edits/submissions cannot race the attachment.
  let uploadedStorage: Awaited<ReturnType<typeof privateFlyerStorage>> | null =
    null;
  let result: { revision: number };
  try {
    result = await prisma.$transaction(
      async (tx) => {
        await authorizeClubTransaction(tx, clubId, user.id, ["meetings.manage"]);
        await tx.$queryRaw`SELECT id FROM "Event" WHERE id=${eventId} FOR UPDATE`;
        const e = await tx.meeting.findFirst({
          where: { id: eventId, clubId },
          include: { publication: true },
        });
        if (
          !e?.publication ||
          e.revision !== revision ||
          ["CANCELLED", "ARCHIVED"].includes(e.publication.status)
        )
          throw new ActionError(
            "Event changed or is unavailable. Reload before uploading.",
          );
        const since = uploadWindowStart();
        const userRecent = await tx.auditLog.count({ where: { actorId: user.id, action: "event.flyer.upload", createdAt: { gte: since } } });
        const clubRecent = await tx.auditLog.count({ where: { clubId, action: "event.flyer.upload", createdAt: { gte: since } } });
        const stored = await tx.eventFlyer.aggregate({ where: { event: { clubId } }, _sum: { size: true } });
        const quota = uploadQuotaError(
          { userRecent, clubRecent, clubBytes: stored._sum.size ?? 0, incomingBytes: bytes.length },
          UPLOAD_QUOTAS.flyer,
          UPLOAD_QUOTA_MESSAGES.flyerStorage,
        );
        if (quota) throw new ActionError(quota);
        const storage = await privateFlyerStorage();
        await auditSupportAction(
          "platform.impersonation.event-flyer-upload",
          eventId,
        );
        const { error } = await storage.upload(path, bytes, {
          contentType: mime,
          upsert: false,
          cacheControl: "0",
        });
        if (error)
          throw new ActionError(
            "Could not upload flyer. Your saved event has not changed.",
          );
        uploadedStorage = storage;
        await tx.eventFlyer.create({
          data: {
            id: randomUUID(),
            eventId,
            path,
            mime,
            size: bytes.length,
            createdBy: user.id,
          },
        });
        const flyer = await tx.eventFlyer.findUniqueOrThrow({
          where: { path },
          select: { id: true },
        });
        await tx.meeting.update({
          where: { id: eventId },
          data: { revision: { increment: 1 } },
        });
        await tx.eventPublication.update({
          where: { eventId },
          data: {
            flyerId: flyer.id,
            status: "DRAFT",
            approvedRevision: null,
            publishedAt: null,
          },
        });
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: "event.flyer.upload",
            targetId: eventId,
            clubId,
            details: { mime, size: bytes.length },
          },
        });
        return { revision: revision + 1 };
      },
      { timeout: 20000 },
    );
  } catch (error) {
    // A failed transaction cannot leave a referenced flyer. Remove its new private object.
    if (uploadedStorage) {
      try {
        const removed = await (uploadedStorage as Awaited<ReturnType<typeof privateFlyerStorage>>).remove([path]);
        if (removed.error) throw removed.error;
      } catch {
        // A raw statement passes the ORM's support audit by. The cleanup record must still be written
        // (fail open), but a failed audit, an expired support session included, is logged.
        await auditSupportAction("platform.impersonation.event-flyer-cleanup", eventId).catch(() => {
          console.error("event-flyers: support audit before the cleanup record failed");
        });
        await prisma.$executeRaw`INSERT INTO "EventFlyerDeletion"(path) VALUES(${path}) ON CONFLICT DO NOTHING`;
      }
    }
    throw error;
  }
  await import("@/utils/event-flyer-cleanup").then(m => m.cleanupEventFlyers()).catch(() => {});
  revalidatePath("/corkboard");
  revalidatePath("/", "layout");
  revalidatePublicClub(clubId, { directory: true });
  return result;
}

// Returned through actionResult so the reason (file type, size, upload limit) reaches the person:
// production replaces a thrown message with a generic one.
export async function uploadEventFlyer(input: FormData) {
  return actionResult(() => uploadEventFlyerCommand(input), "uploadEventFlyer")
}
