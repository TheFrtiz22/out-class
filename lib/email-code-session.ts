import { confirmedEmailSession } from "@/lib/auth-email";
import { EMAIL_CODE_BUSY, EMAIL_CODE_FACTOR_BLOCKED, EMAIL_CODE_LIMITED, EMAIL_CODE_REJECTED, passwordAlreadySecured, passwordRecorded, recordEmailCodeAttempt, recordEmailCodeSuccess, secureVerifiedAccount } from "@/lib/email-confirmation";
import { MAILBOX_PROOF_KEY, emailCodeProof, hasMailboxProof } from "@/lib/mailbox-proof";
import { forwardedAuthClient, serviceAuthClient } from "@/utils/admin-elevation";
import { prisma } from "@/utils/prisma";

/** How long a sign-in waits for its best-effort mailbox record. */
const PROOF_WRITE_MS = 4_000;

export type EmailCodeSession =
  | { ok: true; session: { access_token: string; refresh_token: string }; passwordUpdated: boolean; passwordSaved: boolean }
  | { ok: false; status: number; error: string };

/**
 * Verifies an email code and returns the confirmed session, for the web route (which attaches it to
 * the browser's cookies) and the native app (which stores it on the device). Until an account's
 * password has been recorded as set by a verified session, a verified code keeps only the password
 * sent with it and signs out every other session, and is recorded as proof that the owner reads mail at
 * the address (lib/mailbox-proof.ts), which club invitations and imported applications need. The caller
 * has already applied its burst limit.
 */
export async function verifyEmailCode(input: { email: string; code: string; password?: string; clientIp?: string }): Promise<EmailCodeSession> {
  const { email, code, password, clientIp } = input;
  const admin = serviceAuthClient();
  if (!admin) {
    console.error("Email code verification needs the Supabase secret key");
    return { ok: false, status: 503, error: "Email sign-in is temporarily unavailable. Please try again later." };
  }
  if (!(await recordEmailCodeAttempt(prisma, email, clientIp)))
    return { ok: false, status: 429, error: EMAIL_CODE_LIMITED };
  const client = forwardedAuthClient(clientIp);
  const verified = await client.auth.verifyOtp({ email, token: code, type: "email" });
  if (verified.error?.status === 429) {
    // Auth refused the call before looking at the code: nothing was guessed and the code is unused.
    console.warn("Email code verification refused by the Auth rate limit");
    await recordEmailCodeSuccess(prisma, email, clientIp).catch(() => undefined);
    return { ok: false, status: 429, error: EMAIL_CODE_BUSY };
  }
  if (verified.error) return { ok: false, status: 400, error: EMAIL_CODE_REJECTED };
  await recordEmailCodeSuccess(prisma, email, clientIp).catch(() => undefined);
  const user = verified.data.user;
  if (!verified.data.session || !user || !confirmedEmailSession({ session: verified.data.session, user }, email)) {
    await client.auth.signOut({ scope: "local" }).catch(() => undefined);
    return { ok: false, status: 400, error: "Unable to confirm your email. Please verify again." };
  }
  const proof = emailCodeProof(user), record = proof ? { [MAILBOX_PROOF_KEY]: proof } : {};
  let passwordUpdated = false, passwordSaved = false;
  let session: { access_token: string; refresh_token: string } = verified.data.session;
  if (!passwordAlreadySecured(user)) {
    passwordUpdated = true;
    const result = await secureVerifiedAccount(client, admin, user, password, record);
    passwordSaved = result.passwordSaved;
    if (result.factorBlocked) {
      await client.auth.signOut({ scope: "local" }).catch(() => undefined);
      return { ok: false, status: 409, error: EMAIL_CODE_FACTOR_BLOCKED };
    }
    if (!result.secured || !result.recorded) {
      console.error(result.secured ? "Email code verified; password state not recorded" : "Email code verified; password or session update incomplete");
      await client.auth.signOut({ scope: "local" }).catch(() => undefined);
      return { ok: false, status: 503, error: "Email confirmed, but sign-in could not be completed. Request a new code and try again." };
    }
    session = result.session!;
  } else if (proof && passwordRecorded(user) && !hasMailboxProof(user)) {
    // Accounts that signed up before the proof was kept. An account whose password was never set by a
    // verified session gets its proof from a password reset, which also ends its other sessions.
    // The sign-in stands without the record, and never waits long for it; the next code tries again.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ error: unknown }>(resolve => { timer = setTimeout(() => resolve({ error: { code: "timeout" } }), PROOF_WRITE_MS); });
    const saved = await Promise.race([admin.auth.admin.updateUserById(user.id, { app_metadata: record }).catch((error: unknown) => ({ error })), late]).finally(() => clearTimeout(timer));
    const cause = saved.error as { status?: unknown; code?: unknown } | null;
    if (cause) console.warn(`Email code verified; mailbox proof not recorded (${cause.status ?? cause.code ?? "network"})`);
  }
  return { ok: true, session: { access_token: session.access_token, refresh_token: session.refresh_token }, passwordUpdated, passwordSaved };
}
