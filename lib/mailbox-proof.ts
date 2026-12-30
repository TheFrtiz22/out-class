/**
 * Server-written proof that an account's owner received mail at its address, kept in Supabase Auth
 * app_metadata, which only the service role can write (never user_metadata, which a browser can edit).
 * Read by utils/verified-email-policy.ts; written only right after Auth consumed an emailed token:
 * - "email_code_v1": a 6-digit email code, on an account whose password a verified session set
 *   (lib/email-code-session.ts)
 * - "password_recovery_v1": a password reset link (lib/password-reset-complete.ts)
 * It names the account, its address and its confirmation time, so it stops counting when any of them changes.
 */
export const MAILBOX_PROOF_KEY = "outclass_verified_email";
const METHODS = ["password_recovery_v1", "email_code_v1"];
/** A code's record is dated from Auth's clock when that is ahead of this server's, so allow for the difference. */
const CLOCK_SKEW_MS = 2 * 60_000;

type AuthIdentity = { id: string; email?: string | null; email_confirmed_at?: string | null; app_metadata?: Record<string, unknown> | null };

/**
 * The record for a code Auth just accepted, from the user Auth returned with it; null unless that user
 * has an address and a confirmation time. verifiedAt never precedes the confirmation, whose time comes
 * from Auth's clock.
 */
export function emailCodeProof(user: AuthIdentity, now = Date.now()) {
  const confirmed = Date.parse(user.email_confirmed_at || "");
  const email = user.email?.trim().toLowerCase();
  if (!email || !Number.isFinite(confirmed)) return null;
  return { method: "email_code_v1", userId: user.id, email, emailConfirmedAt: user.email_confirmed_at!, verifiedAt: new Date(Math.max(now, confirmed)).toISOString() };
}

/** Whether the account carries a proof for exactly this identity, address and confirmation. */
export function hasMailboxProof(auth: AuthIdentity, now = Date.now()) {
  const proof = auth.app_metadata?.[MAILBOX_PROOF_KEY];
  if (!proof || typeof proof !== "object") return false;
  const record = proof as Record<string, unknown>;
  const confirmed = Date.parse(auth.email_confirmed_at || "");
  if (!METHODS.includes(record.method as string) || !Number.isFinite(confirmed) || typeof record.verifiedAt !== "string" || typeof record.emailConfirmedAt !== "string") return false;
  // The recovery record copies the stored text. A code's record copies Auth's reply to the code, which may
  // write the same instant with other precision, so it is compared as an instant.
  const sameConfirmation = record.method === "email_code_v1" ? Date.parse(record.emailConfirmedAt) === confirmed : record.emailConfirmedAt === auth.email_confirmed_at;
  const verified = Date.parse(record.verifiedAt);
  return record.userId === auth.id && !!auth.email && record.email === auth.email.trim().toLowerCase() && sameConfirmation &&
    Number.isFinite(verified) && verified >= confirmed && verified <= now + (record.method === "email_code_v1" ? CLOCK_SKEW_MS : 0);
}
