import type { QueryClient } from "@tanstack/react-query";
import { ApiError, api } from "~/lib/api";
import { supabase } from "~/lib/supabase";

/**
 * Two-step sign-in in the app (server: lib/mobile-api/two-step.ts, the website's own rules).
 * The code is checked on the server, which caps attempts per account before the provider sees it.
 * When a code is accepted the provider issues this phone a new, verified session: the app adopts it
 * in place of the one it signed in with, so every later request carries the second step.
 */
export type TwoStepStatus = { available: boolean; pending: boolean; enabled: boolean; required: boolean; passwordAccount: boolean };
export type TwoStepSetup = { factorId: string; qr: string; secret: string; uri: string };
type IssuedSession = { accessToken: string; refreshToken: string; expiresAt: number | null };
type TwoStepAnswer = { message?: string; setup?: TwoStepSetup; session?: IssuedSession };
export type TwoStepAction =
  | { action: "enroll"; password?: string; turnstileToken?: string }
  | { action: "confirm"; factorId: string; code: string }
  | { action: "challenge"; code: string }
  | { action: "disable"; code: string };

export const TWO_STEP_STATUS = "auth.twoStep.status";
export const CODE_LENGTH = 6;
/** The website's wording (components/settings/two-step-settings.tsx). */
export const RECOVERY_NOTE = "OutClass can’t show backup codes. Keep your authenticator app backed up; if you lose your phone, contact OutClass support from your university email to restore access.";

/** Digits only, at most six: what an authenticator app shows, with any spaces or dashes pasted along dropped. */
export const cleanCode = (value: string) => value.replace(/\D/g, "").slice(0, CODE_LENGTH);

/** The server refused a request because this session has not passed its code yet. */
export const isTwoStepRequired = (error: unknown) => error instanceof ApiError && error.code === "TWO_STEP_REQUIRED";

/** The provider's QR image is an SVG data URI; the markup itself, for SvgXml, or null if it isn't one. */
export function qrMarkup(qr: string): string | null {
  const match = /^data:image\/svg\+xml(?:;[^,]*)?,([\s\S]+)$/.exec(qr);
  if (!match) return null;
  let markup = match[1];
  if (!/^\s*</.test(markup)) { try { markup = decodeURIComponent(markup); } catch { return null; } }
  return /^\s*<svg[\s>]/i.test(markup) ? markup : null;
}

/** An otpauth:// link for the authenticator app on this phone, or null if the server's link isn't one. */
export function authenticatorLink(uri: string): string | null {
  return /^otpauth:\/\/totp\/[^\s]+\?[^\s]*secret=[A-Z2-7]+/i.test(uri) ? uri : null;
}

/**
 * Takes the session the provider issued for this account after a verified code. Only a session for
 * the account already signed in on this phone is taken; anything else signs this phone out.
 */
async function adopt(issued: IssuedSession | undefined) {
  if (!issued) return;
  const before = (await supabase.auth.getSession()).data.session?.user.id ?? null;
  const { data, error } = await supabase.auth.setSession({ access_token: issued.accessToken, refresh_token: issued.refreshToken });
  if (error || !data.session || !before || data.session.user.id !== before) {
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    throw new ApiError(401, "SIGN_IN_AGAIN", "Sign in again to continue.");
  }
}

/** One two-step request; a verified code's new session is in place before this resolves. */
export async function twoStep(input: TwoStepAction): Promise<TwoStepAnswer> {
  const answer = await api.post<TwoStepAnswer>("auth.twoStep", input);
  await adopt(answer?.session);
  return answer ?? {};
}

/** After the second step changes, every answer cached under the old session is read again. */
export async function refreshAfterTwoStep(client: QueryClient) {
  await client.invalidateQueries();
}
