import { randomUUID } from "node:crypto";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { twoStepInput, type TwoStepInput } from "@/lib/two-step-input";
import { providerAuthFailure } from "@/lib/admin-failure";
import { captchaFailed, turnstileMessage, withCaptcha } from "@/lib/turnstile";
import { recentlyAuthenticated, TWO_STEP_ATTEMPT_LIMIT, TWO_STEP_ATTEMPT_WINDOW } from "@/lib/user-mfa";
import { freshAuthClient } from "@/utils/admin-elevation";
import { sendTwoStepNoticeEmail } from "@/utils/email";
import { prisma } from "@/utils/prisma";

export { twoStepInput, type TwoStepInput };
export type TwoStepResult = { status: number; body: Record<string, unknown> };
/** The verified session state from utils/auth.ts getSessionState. */
export type TwoStepSession = { identity: { data: { user: User | null } }; secondFactorPending: boolean; pendingUser?: User };

const answer = (body: Record<string, unknown>, status = 200): TwoStepResult => ({ status, body });
const tooMany = () => answer({ error: "Too many attempts. Try again in 15 minutes." }, 429);
export const isPlatformAdmin = (id: string) => (process.env.OUTCLASS_PLATFORM_ADMIN_IDS || "").split(",").map(v => v.trim()).includes(id);

/**
 * Optional two-step sign-in: turning it on, confirming the first code, the code at sign-in and turning
 * it off. Shared by the website (app/api/auth/two-step) and the native app (lib/mobile-api/two-step.ts),
 * so both apply the same rules: re-authentication before a factor is added, a durable per-account cap on
 * code attempts before the provider sees a code, a fresh code to finish signing in or to turn it off,
 * platform administrators keeping theirs, and the audit rows and notice emails.
 *
 * `client` acts as the account's own session (the website's cookie session, or the app's bearer
 * session); the provider stores factors and enforces assurance levels. Callers apply their own
 * origin, rate-limit, flag and browser-session gates first.
 */
export async function runTwoStep(input: TwoStepInput, state: TwoStepSession, client: SupabaseClient): Promise<TwoStepResult> {
  try {
    const signedIn = state.identity.data.user;
    if (input.action === "challenge" ? !state.secondFactorPending && !signedIn : !signedIn || state.secondFactorPending)
      return answer({ error: "Sign in to continue." }, 401);
    const userId = (signedIn ?? state.pendingUser)!.id;
    if (input.action === "challenge" && !state.secondFactorPending) return answer({ success: true });
    const factors = await client.auth.mfa.listFactors();
    if (factors.error) throw factors.error;
    const verified = factors.data.totp.filter(factor => factor.status === "verified");

    if (input.action === "enroll") {
      if (verified.length) return answer({ error: "Two-step sign-in is already on." }, 409);
      // A signed-in session alone cannot add a factor: the account re-authenticates first.
      const denied = await reauthenticate(signedIn!, input.password, input.turnstileToken, client);
      if (denied) return denied;
      // Abandoned set-ups leave unverified factors behind; clear them before starting again.
      for (const stale of factors.data.all.filter(factor => factor.factor_type === "totp" && factor.status !== "verified")) {
        const removed = await client.auth.mfa.unenroll({ factorId: stale.id });
        if (removed.error) throw removed.error;
      }
      const enrolled = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: `OutClass ${Date.now()}` });
      if (enrolled.error) throw enrolled.error;
      return answer({ factorId: enrolled.data.id, qr: enrolled.data.totp.qr_code, secret: enrolled.data.totp.secret, uri: enrolled.data.totp.uri });
    }

    if (input.action === "confirm") {
      if (verified.length) return answer({ error: "Two-step sign-in is already on." }, 409);
      const pending = factors.data.all.find(factor => factor.id === input.factorId && factor.factor_type === "totp" && factor.status !== "verified");
      if (!pending) return answer({ error: "Set-up expired. Start again." }, 400);
      const attempt = await recordAttempt(userId, CODE_ATTEMPT);
      if (!attempt) return tooMany();
      const result = await client.auth.mfa.challengeAndVerify({ factorId: pending.id, code: input.code });
      if (result.error) { if (providerAuthFailure(result.error)) return answer({ error: "That code didn't work. Try the current one." }, 400); throw result.error; }
      await attemptSucceeded(userId, attempt);
      await audit(userId, "account.two-step.enable", pending.id);
      await notice(userId, signedIn!.email, true);
      return answer({ success: true });
    }

    const factor = verified[0];
    if (!factor) return input.action === "challenge" ? answer({ error: "Sign in to continue." }, 401) : answer({ error: "Two-step sign-in is already off." }, 409);
    if (input.action === "disable" && isPlatformAdmin(userId))
      return answer({ error: "Platform administrators must keep an authenticator." }, 403);
    // A fresh code is required both to finish signing in and to turn two-step sign-in off.
    // Each attempt is recorded before the provider sees the code, so guessing is capped per account.
    const attempt = await recordAttempt(userId, CODE_ATTEMPT);
    if (!attempt) return tooMany();
    const result = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: input.code });
    if (result.error) { if (providerAuthFailure(result.error)) return answer({ error: "That code didn't work. Try the current one." }, 400); throw result.error; }
    await attemptSucceeded(userId, attempt);
    if (input.action === "challenge") return answer({ success: true });

    const assurance = await client.auth.mfa.getAuthenticatorAssuranceLevel();
    if (assurance.error || assurance.data?.currentLevel !== "aal2") return answer({ error: "Verify your code again to turn off two-step sign-in." }, 403);
    for (const each of verified) {
      const removed = await client.auth.mfa.unenroll({ factorId: each.id });
      if (removed.error) { if (providerAuthFailure(removed.error)) return answer({ error: "Verify your code again to turn off two-step sign-in." }, 403); throw removed.error; }
    }
    await audit(userId, "account.two-step.disable", factor.id);
    await notice(userId, signedIn!.email, false);
    return answer({ success: true });
  } catch (error) {
    if (providerAuthFailure(error)) return answer({ error: "Sign in again to continue." }, 401);
    console.error(JSON.stringify({ event: "two-step.failure", action: input.action, name: error instanceof Error ? error.name : "unknown" }));
    return answer({ error: "Two-step sign-in is temporarily unavailable." }, 503);
  }
}

async function audit(actorId: string, action: string, factorId: string | null, extra: Record<string, string | boolean> = {}) {
  try { await prisma.auditLog.create({ data: { actorId, action, targetId: actorId, details: factorId ? { factorId, ...extra } : extra } }); }
  catch { console.error(JSON.stringify({ event: "two-step.audit-failure", action })); }
}

const CODE_ATTEMPT = "user.two_step.attempt", PASSWORD_ATTEMPT = "user.two_step.password-attempt";
const CODE_SUCCESS = "user.two_step.success";

/**
 * Durable per-account attempt record, written before any provider call (the Admin elevation pattern,
 * on AuditLog rows). A transaction-scoped advisory lock serializes concurrent attempts for one account.
 * AuditLog is append-only, so a verified code is recorded as a separate success row that names its
 * attempt; only attempts in the window without a matching success count toward the limit.
 * Returns the attempt row id, or null when the account is over the limit.
 */
async function recordAttempt(userId: string, action: string): Promise<string | null> {
  const since = new Date(Date.now() - TWO_STEP_ATTEMPT_WINDOW).toISOString();
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${"outclass-two-step:" + userId}))`;
    // AuditLog."createdAt" is a UTC timestamp without time zone.
    const [{ failed }] = await tx.$queryRaw<{ failed: number }[]>`
      SELECT count(*)::int AS failed FROM "AuditLog" a
      WHERE a."actorId" = ${userId} AND a.action = ${action}
        AND a."createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')
        AND a.details->>'result' = 'attempt'
        AND NOT EXISTS (
          SELECT 1 FROM "AuditLog" s
          WHERE s."actorId" = ${userId} AND s.action = ${CODE_SUCCESS}
            AND s."createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')
            AND s.details->>'attempt' = a.id)`;
    if (failed >= TWO_STEP_ATTEMPT_LIMIT) return null;
    const row = await tx.auditLog.create({ data: { actorId: userId, action, targetId: userId, details: { result: "attempt" } } });
    return row.id;
  });
}
/** The provider has already accepted the code: a failed write is logged, never surfaced, and the
 * attempt then simply keeps counting toward the limit (fails closed). */
async function attemptSucceeded(userId: string, attemptId: string) {
  await audit(userId, CODE_SUCCESS, null, { result: "success", attempt: attemptId });
}

type VerifiedUser = { id: string; email?: string | null; app_metadata?: Record<string, unknown> };
/**
 * Re-authentication before enrolling, the same rule as the account-deletion request: accounts with a
 * password re-enter it, checked on a throwaway Auth client (as in the Admin password re-check) so the
 * browser session is untouched; university sign-in accounts have no password and must have signed in
 * within the last 10 minutes (the verified `amr` claim).
 */
async function reauthenticate(user: VerifiedUser, password: string | undefined, turnstileToken: string | undefined, client: SupabaseClient): Promise<TwoStepResult | null> {
  const providers = user.app_metadata?.providers;
  const passwordAccount = Array.isArray(providers) ? providers.includes("email") : user.app_metadata?.provider === "email";
  if (!passwordAccount) {
    const { data, error } = await client.auth.getClaims();
    if (error || !recentlyAuthenticated(data?.claims?.amr)) return answer({ error: "For your security, sign out and sign back in, then turn on two-step sign-in within 10 minutes." }, 403);
    return null;
  }
  if (!password || !user.email) return answer({ error: "Enter your current password." }, 403);
  if (!await recordAttempt(user.id, PASSWORD_ATTEMPT)) return tooMany();
  const fresh = freshAuthClient();
  const signed = await fresh.auth.signInWithPassword(withCaptcha({ email: user.email, password }, turnstileToken));
  if (captchaFailed(signed.error)) return answer({ error: turnstileMessage("rejected") }, 403);
  if (signed.error && !providerAuthFailure(signed.error)) throw signed.error;
  if (signed.error || !signed.data.session || signed.data.user?.id !== user.id) return answer({ error: "That password isn’t right." }, 403);
  // Close the verification session only; never sign the person out elsewhere.
  await fresh.auth.signOut({ scope: "local" }).catch(() => undefined);
  return null;
}

/** Best effort: the change already happened, so a mail outage is logged and audited, not surfaced. */
async function notice(userId: string, email: string | null | undefined, enabled: boolean) {
  const eventId = randomUUID();
  let result = "sent";
  try { if (!email) throw Error("No email"); await sendTwoStepNoticeEmail({ recipient: email, enabled, eventId }); }
  catch { result = "failed"; console.error(JSON.stringify({ event: "two-step.notice-failure", enabled })); }
  await audit(userId, "account.two-step.email", null, { eventId, enabled, result });
}
