import { applicationAnswersKey } from "@/lib/student-applications"

/**
 * What the server hands back for a stored application: which application, when the server answered,
 * and a digest of exactly the answers it stored. The form calls a save or a submit done only when
 * the digest equals the digest of the answers on its screen (components/applications/application-form.tsx).
 */
export type ApplicationReceipt = {
  submissionId: string
  /** The server's clock when it answered, as an ISO string. */
  serverTime: string
  /** `sha256:` and the hex SHA-256 of applicationAnswersKey(stored answers). */
  digest: string
  /** The form version (lib/application-form-version.ts) the stored answers were saved against, or
   * null for an application saved before form versions were recorded. */
  formVersion: string | null
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("")

/** The digest of a set of answers' key, in the `sha256:` form the save contract already accepts as
 * `expectedAnswers` (actions/applications.ts answersKeyMatches). Runs in the browser and on the server. */
export async function keyDigest(key: string) {
  return `sha256:${hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))}`
}
/** The `expectedAnswers` compare token for a key: its digest, which keeps a long draft's request small,
 * or the key itself where the browser offers no digest (an insecure context). */
export async function compareToken(key: string) {
  // Already a digest (taken from a receipt after a save the form could not confirm).
  if (key.startsWith("sha256:")) return key
  try { return await keyDigest(key) } catch { return key }
}
export const answersDigest = (answers: { questionId: string; response: string }[]) => keyDigest(applicationAnswersKey(answers))

export async function applicationReceipt(applicationId: string, stored: { questionId: string; response: string }[], formVersion: string | null = null, at = new Date()): Promise<ApplicationReceipt> {
  return { submissionId: applicationId, serverTime: at.toISOString(), digest: await answersDigest(stored), formVersion }
}

/** A receipt that proves `answers` (as the server stores them) are what was stored, for
 * `applicationId` when given. Where the browser offers no digest, nothing is confirmed. */
export async function receiptMatches(receipt: ApplicationReceipt | null | undefined, answers: { questionId: string; response: string }[], applicationId?: string) {
  if (!receipt || typeof receipt.digest !== "string") return false
  if (applicationId !== undefined && receipt.submissionId !== applicationId) return false
  try { return receipt.digest === await answersDigest(answers) } catch { return false }
}
