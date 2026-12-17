import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * When Supabase Auth refuses a new password after an emailed single-use link was verified, the
 * provider session from that link is kept for a short while, sealed in an HttpOnly cookie, so the
 * same browser can try another password without a new email. The cookie is bound to the link it
 * came from and is cleared once a password is set.
 */
export type PasswordRetryKind = "reset" | "claim";
/** `exp` is set once, when the first refusal seals the session; later refusals keep it, so the window never slides. */
export type RetainedSession = { userId: string; access_token: string; refresh_token: string; exp?: number };

// Named constants so the cookie policy's source scan (tests/public-seo-legal.test.cjs) finds them.
export const RESET_RETRY_COOKIE = "oc-reset-retry";
export const CLAIM_RETRY_COOKIE = "oc-claim-retry";
export const PASSWORD_RETRY_SECONDS = 15 * 60;
export const PASSWORD_RETRY_PATH = "/api/auth";
// Browsers drop cookies over about 4 KB without telling anyone; a longer seal falls back to a new link.
const MAX_SEALED_LENGTH = 3800;

function key(kind: PasswordRetryKind) {
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return null;
  return createHash("sha256").update(`outclass-password-retry-v1\0${kind}\0${secret}`).digest();
}
const linkFingerprint = (kind: PasswordRetryKind, tokenHash: string) =>
  createHash("sha256").update(`${kind}\0${tokenHash}`).digest("base64url");

/** Whether a refused password can keep its link: sealing needs the server secret. */
export const passwordRetryAvailable = (kind: PasswordRetryKind) => key(kind) !== null;

/** The sealed cookie value, or null when no server secret is configured or the seal would be too long. */
export function sealPasswordRetry(kind: PasswordRetryKind, tokenHash: string, session: RetainedSession, now = Date.now()) {
  const k = key(kind);
  if (!k) return null;
  const exp = session.exp ?? now + PASSWORD_RETRY_SECONDS * 1000;
  if (exp <= now) return null;
  const payload = JSON.stringify({ v: 1, link: linkFingerprint(kind, tokenHash), userId: session.userId, access_token: session.access_token, refresh_token: session.refresh_token, exp });
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", k, nonce);
  const sealed = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const value = Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url");
  return value.length > MAX_SEALED_LENGTH ? null : value;
}

/** The kept session for this exact link, or null when the cookie is absent, altered, expired or from another link. */
export function openPasswordRetry(kind: PasswordRetryKind, tokenHash: string, value: string | undefined, now = Date.now()): RetainedSession | null {
  const k = key(kind);
  if (!k || !value || value.length > 8192) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", k, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
    if (data?.v !== 1 || data.link !== linkFingerprint(kind, tokenHash) || typeof data.exp !== "number" || data.exp <= now) return null;
    if (typeof data.userId !== "string" || typeof data.access_token !== "string" || typeof data.refresh_token !== "string") return null;
    return { userId: data.userId, access_token: data.access_token, refresh_token: data.refresh_token, exp: data.exp };
  } catch {
    return null;
  }
}

/** Cookie lifetime in seconds for a kept session that ends at `exp`. */
export const passwordRetryMaxAge = (exp: number | undefined, now = Date.now()) =>
  exp ? Math.max(0, Math.ceil((exp - now) / 1000)) : PASSWORD_RETRY_SECONDS;

export function passwordRetryCookieOptions(maxAge = PASSWORD_RETRY_SECONDS) {
  return { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict" as const, path: PASSWORD_RETRY_PATH, maxAge };
}
