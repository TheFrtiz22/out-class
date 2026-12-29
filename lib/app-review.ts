/**
 * The App Store / Google Play reviewer's account. Both stores need a working sign-in, and every other
 * account must be on a school's email domain.
 *
 * One fixed address on OutClass's own domain, never a pattern or a configurable value, so a wrong setting
 * can only turn it off. It counts only while the server sets OUTCLASS_APP_REVIEW=true, and utils/auth.ts
 * accepts it only on the native app's requests: the website refuses it. Sign-up, email codes and password
 * recovery stay school-only. The same address is in prisma/setup_auth_trigger.sql.
 */
export const APP_REVIEW_EMAIL = "appreview@out-class.net";

export function isAppReviewAccount(email: string, environment: Record<string, string | undefined> = process.env): boolean {
  return environment.OUTCLASS_APP_REVIEW?.trim().toLowerCase() === "true" && email.trim().toLowerCase() === APP_REVIEW_EMAIL;
}
