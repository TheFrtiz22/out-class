export const ADMIN_ELEVATION_COOKIE = "outclass-admin-elevation";
export const ADMIN_CHALLENGE_COOKIE = "outclass-admin-challenge";
// Fresh verification gates sensitive actions, not the lifetime of Admin access.
export const ADMIN_ACTION_VERIFICATION_WINDOW = 5 * 60 * 1000;
export const ADMIN_CHALLENGE_LIFETIME = 5 * 60 * 1000;
// Admin access also ends this long after the password and MFA step, even while the sign-in lasts.
// Rows created before expiresAt was set (NULL) are held to the same limit from createdAt, here and in
// utils/club-write-transaction.ts, so no stored elevation outlives it.
export const ADMIN_ELEVATION_LIFETIME = 12 * 60 * 60 * 1000;
/** The same limit as a PostgreSQL interval literal, for the in-transaction check. */
export const ADMIN_ELEVATION_LIFETIME_INTERVAL = `${ADMIN_ELEVATION_LIFETIME / 1000} seconds`;
export function adminElevationEndsAt(row: { createdAt: Date; expiresAt: Date | null }) {
  return row.expiresAt ?? new Date(row.createdAt.getTime() + ADMIN_ELEVATION_LIFETIME);
}
export const adminCookieOptions = { path: "/", httpOnly: true, sameSite: "strict" as const, secure: process.env.NODE_ENV === "production" };
export function validAdminElevation(row: {
  actorId: string; authSessionId: string; revokedAt: Date | null; createdAt: Date; expiresAt: Date | null;
  passwordVerifiedAt: Date; mfaVerifiedAt: Date;
} | null, actorId: string, authSessionId: string, now = new Date()) {
  return !!row && row.actorId === actorId && row.authSessionId === authSessionId && !row.revokedAt
    && adminElevationEndsAt(row) > now && row.passwordVerifiedAt <= row.mfaVerifiedAt && row.mfaVerifiedAt <= now;
}

export function freshAdminVerification(row: { passwordVerifiedAt: Date; mfaVerifiedAt: Date }, now = new Date()) {
  const cutoff = now.getTime() - ADMIN_ACTION_VERIFICATION_WINDOW;
  return row.passwordVerifiedAt.getTime() >= cutoff && row.passwordVerifiedAt <= row.mfaVerifiedAt
    && row.mfaVerifiedAt <= now;
}
