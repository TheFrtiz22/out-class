import { createClient, type User } from "@supabase/supabase-js";
import { z } from "zod";
import { ActionError } from "@/lib/action-result";
import { RATE_LIMITS, RATE_LIMIT_MESSAGE, nodeIsIp, rateLimitKey, rateLimiter } from "@/lib/rate-limit";
import { isPlatformAdmin, runTwoStep, twoStepInput } from "@/lib/two-step-core";
import { turnstileMessage } from "@/lib/turnstile";
import { userMfaEnabled, verifiedFactorCount } from "@/lib/user-mfa";
import { AUTH_UNAVAILABLE, getSessionState } from "@/utils/auth";
import { mobileRequest } from "@/utils/mobile-request";

/**
 * Two-step sign-in for the native app: the website's rules (lib/two-step-core.ts), run with the app's
 * own bearer session instead of the website's cookie session. Nothing here decides who may do what:
 * the shared code re-authenticates before a factor is added, caps code attempts per account before the
 * provider sees a code, keeps platform administrators' factors, and writes the audit rows and emails.
 */
export type MobileTwoStepStatus = { available: boolean; pending: boolean; enabled: boolean; required: boolean; passwordAccount: boolean };
/** The session the provider issued when a code was verified: the app adopts it in place of its own. */
export type MobileTwoStepSession = { accessToken: string; refreshToken: string; expiresAt: number | null };
export type MobileTwoStepResult = { message?: string; setup?: { factorId: string; qr: string; secret: string; uri: string }; session?: MobileTwoStepSession };

const STORAGE_KEY = "outclass-mobile-two-step";

/** Reads `exp` from a token getSessionState has already verified. */
function tokenExpiry(token: string): number | null {
  try {
    const part = token.split(".")[1];
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof claims?.exp === "number" ? claims.exp : null;
  } catch { return null; }
}

/**
 * A provider client that acts as the app's session, for this one request: an in-memory store holds the
 * already-verified bearer token, so the MFA calls send it exactly as the app's own client would. No
 * refresh token ever reaches the server (none is stored, and refreshing is off); a code that the
 * provider accepts writes its new session into the same store, which is how the caller reads it back.
 */
export function bearerSessionClient(token: string, user: User, env: Record<string, string | undefined> = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL, key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  const expiresAt = tokenExpiry(token);
  // No `expires_at`: supabase-js treats a session within 90 s of expiry as expired and would try to
  // refresh it (there is no refresh token here, so that would sign the person out mid-step). The token
  // was verified remotely for this request, and the provider still refuses one that has really expired.
  const store = new Map<string, string>([[STORAGE_KEY, JSON.stringify({
    access_token: token, refresh_token: "", token_type: "bearer", expires_at: null,
    expires_in: expiresAt ? Math.max(0, expiresAt - Math.round(Date.now() / 1000)) : 0, user,
  })]]);
  const client = createClient(url, key, {
    auth: {
      storageKey: STORAGE_KEY, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
      storage: { getItem: name => store.get(name) ?? null, setItem: (name, value) => { store.set(name, value); }, removeItem: name => { store.delete(name); } },
    },
  });
  /** The session the provider issued after a verified code, when it differs from the one sent. */
  const issued = (): MobileTwoStepSession | null => {
    try {
      const saved = JSON.parse(store.get(STORAGE_KEY) ?? "null") as { access_token?: unknown; refresh_token?: unknown; expires_at?: unknown } | null;
      if (!saved || typeof saved.access_token !== "string" || saved.access_token === token) return null;
      if (typeof saved.refresh_token !== "string" || !saved.refresh_token) return null;
      return { accessToken: saved.access_token, refreshToken: saved.refresh_token, expiresAt: typeof saved.expires_at === "number" ? saved.expires_at : null };
    } catch { return null; }
  };
  return { client, issued };
}

async function currentState() {
  const state = await getSessionState();
  const user = state.identity.data.user ?? (state.secondFactorPending ? state.pendingUser : undefined);
  const token = mobileRequest()?.token;
  if (!user || !token) throw new ActionError("Sign in to continue.", "SIGN_IN_AGAIN");
  return { state, user, token };
}

const passwordAccountOf = (user: User) => {
  const providers = user.app_metadata?.providers;
  return Array.isArray(providers) ? providers.includes("email") : user.app_metadata?.provider === "email";
};

/** What the app shows: the same facts as the website's Settings page and its challenge redirect. */
export async function mobileTwoStepStatus(): Promise<MobileTwoStepStatus> {
  const { state, user } = await currentState();
  return {
    available: userMfaEnabled(),
    pending: state.secondFactorPending,
    // Factors come from the verified Auth user (utils/auth.ts), never from the app.
    enabled: verifiedFactorCount(user) > 0,
    required: isPlatformAdmin(user.id),
    passwordAccount: passwordAccountOf(user),
  };
}

/** A refusal from the shared rules, as the app's error codes. None of them is a 401, so the app never
 * refreshes and silently re-sends a code (the shared limit counts every attempt). */
function refusalCode(status: number, message: string): string {
  if (status === 429) return "RATE_LIMITED";
  if (status === 503) return AUTH_UNAVAILABLE;
  if (status === 409) return "CONFLICT";
  if (status === 404) return "NOT_FOUND";
  if (status === 401) return "SIGN_IN_AGAIN";
  if (status === 403 && message === turnstileMessage("rejected")) return "CAPTCHA_REQUIRED";
  if (status === 400 && /^Set-up expired/.test(message)) return "SETUP_EXPIRED";
  if (status === 400) return "CODE_REJECTED";
  return "TWO_STEP_REFUSED";
}

export async function mobileTwoStep(input: z.infer<typeof twoStepInput>, request: Request): Promise<MobileTwoStepResult> {
  if (!userMfaEnabled()) throw new ActionError("Not found.", "NOT_FOUND");
  // The website's per-address limit (app/api/auth/two-step), before anything else.
  if (!rateLimiter.check(RATE_LIMITS.twoStep, rateLimitKey({ forwardedFor: request.headers.get("x-forwarded-for"), isIp: nodeIsIp })).ok)
    throw new ActionError(RATE_LIMIT_MESSAGE, "RATE_LIMITED");
  const { state, user, token } = await currentState();
  const session = bearerSessionClient(token, user);
  if (!session) throw new ActionError("Two-step sign-in is temporarily unavailable.", AUTH_UNAVAILABLE);
  const done = await runTwoStep(input, state, session.client);
  const error = typeof done.body.error === "string" ? done.body.error : null;
  if (done.status !== 200 || error) {
    const message = error ?? "Two-step sign-in is temporarily unavailable.";
    throw new ActionError(message, refusalCode(done.status, message));
  }
  const issued = session.issued();
  if (input.action === "enroll") {
    const { factorId, qr, secret, uri } = done.body as { factorId?: unknown; qr?: unknown; secret?: unknown; uri?: unknown };
    if (typeof factorId !== "string" || typeof qr !== "string" || typeof secret !== "string" || typeof uri !== "string")
      throw new ActionError("Two-step sign-in is temporarily unavailable.", AUTH_UNAVAILABLE);
    return { setup: { factorId, qr, secret, uri } };
  }
  const message = input.action === "confirm" ? "Two-step sign-in is on." : input.action === "disable" ? "Two-step sign-in is off." : undefined;
  return { ...(message ? { message } : {}), ...(issued ? { session: issued } : {}) };
}
