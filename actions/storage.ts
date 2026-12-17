"use server";

import { randomUUID } from "node:crypto";
import { auditSupportAction } from "@/utils/support-audit";
import { requireAuth } from "@/utils/auth";
import { z } from "zod";
import { storagePathSchema, validateProfileFile } from "@/lib/student-profile";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { recentObjectCount, UPLOAD_QUOTAS, uploadQuotaError, uploadWindowStart } from "@/lib/upload-quotas";
import { ActionError, actionResult } from "@/lib/action-result";
import { REQUEST_UPLOAD_MAX_BYTES, REQUEST_UPLOAD_MAX_LABEL } from "@/lib/upload-limits"

/** The person sees a short message; operators need the step and Storage's own reason. No path, token or file content is logged. */
function storageFailure(step: "bucket" | "list" | "sign" | "upload", bucket: string, cause: unknown, message: string): ActionError {
  const reason = cause && typeof cause === "object" && "message" in cause ? String((cause as { message: unknown }).message) : cause ? String(cause) : "no data returned";
  console.error(JSON.stringify({ event: "profile.upload.storage_failed", step, bucket, reason: reason.slice(0, 200) }));
  return new ActionError(message);
}

const fileNameSchema = z.string().min(1).max(255).refine(
  name => !/[\\/\x00-\x1f\x7f%?#]/.test(name) && name !== "." && name !== "..",
  "Use a file name without path separators.",
);
const extensions: Record<string, string[]> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
};

/** The sole profile upload action: validate bytes before issuing any Storage capability.
 * Signing and uploading stay server-side; clients receive only the completed reference.
 */
async function uploadProfileFileCommand(input: FormData) {
  const { user, impersonation } = await requireAuth();
  // Ownership, bucket, and path are server-derived, never caller-selectable.
  if (Array.from(input.keys()).some(key => key !== "kind" && key !== "file") ||
      input.getAll("kind").length !== 1 || input.getAll("file").length !== 1) {
    throw new ActionError("Provide only a file and its category.");
  }
  const kind = z.enum(["resume", "headshot"]).parse(input.get("kind"));
  const file = input.get("file");
  if (!file || typeof file === "string" || !file.size) throw new ActionError("Choose a file");
  if (file.size > REQUEST_UPLOAD_MAX_BYTES) throw new ActionError(kind === "resume" ? `Choose a PDF up to ${REQUEST_UPLOAD_MAX_LABEL}` : `Choose an image up to ${REQUEST_UPLOAD_MAX_LABEL}`);
  fileNameSchema.parse(file.name);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = validateProfileFile(bytes, file.type, kind);
  const extension = kind === "resume" ? "pdf" : extensions[contentType][0];
  if (kind === "headshot" && !extensions[contentType].includes(file.name.split(".").pop()!.toLowerCase())) {
    throw new ActionError("Image extension must match its file type.");
  }
  const bucket = kind === "resume" ? "resumes" : "headshots";
  const path = storagePathSchema.parse(`${user.id}/${randomUUID()}.${extension}`);
  // Sign and upload with the server key only. Browser roles have no Storage write access to the
  // profile buckets, so the bytes stored are always the bytes validated above.
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new ActionError(impersonation ? "Support uploads are unavailable." : "Private document storage is unavailable.");
  const admin = createAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL || "", secret, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  {
    const { data: storedBucket, error } = await admin.storage.getBucket(bucket);
    if (error || !storedBucket) throw storageFailure("bucket", bucket, error, "Private document storage is unavailable.");
    if (storedBucket.public) throw storageFailure("bucket", bucket, "bucket is public", "Private document storage is unavailable.");
  }
  {
    // Replacement frequency: count this owner's objects created in the last hour (Storage metadata).
    const since = uploadWindowStart();
    const { data: recent, error } = await admin.storage.from(bucket).list(user.id, {
      limit: UPLOAD_QUOTAS.profile.perUserHour + 1,
      sortBy: { column: "created_at", order: "desc" },
    });
    if (error) throw storageFailure("list", bucket, error, "Private document storage is unavailable.");
    const quota = uploadQuotaError({ userRecent: recentObjectCount(recent, since) }, UPLOAD_QUOTAS.profile);
    if (quota) throw new ActionError(quota);
  }
  await auditSupportAction("platform.impersonation.storage-upload", user.id);
  const storage = admin.storage.from(bucket);
  const { data: signed, error: signingError } = await storage.createSignedUploadUrl(path, { upsert: false });
  if (signingError || !signed) throw storageFailure("sign", bucket, signingError, "Could not prepare upload. Your saved profile has not changed.");
  const { error } = await storage.uploadToSignedUrl(path, signed.token, bytes, { contentType });
  if (error) throw storageFailure("upload", bucket, error, "Upload failed. Your saved profile has not changed.");
  return { reference: path };
}

// Returned through actionResult so the reason (file type, size, upload limit) reaches the person:
// production replaces a thrown message with a generic one.
export async function uploadProfileFile(input: FormData) {
  return actionResult(() => uploadProfileFileCommand(input), "uploadProfileFile")
}
