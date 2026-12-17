import { sameOriginRequest } from "@/lib/request-origin";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { isUvaEmail } from "@/lib/auth";
import { newPasswordSchema, passwordIssue } from "@/lib/password-policy";
import { freshAuthClient } from "@/utils/admin-elevation";
import { createClient } from "@/utils/supabase/server";
import { prisma } from "@/utils/prisma";
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as";
import { studentInvitationFingerprint } from "@/lib/student-invitation";
import { createClient as providerClient } from "@supabase/supabase-js";
import { turnstileMessage, turnstileRemoteIp, verifyTurnstile } from "@/lib/turnstile";
import { checkClickwrap, TERMS_ACCEPTANCE_REQUIRED } from "@/lib/legal-versions";
import { recordTermsAcceptance } from "@/utils/terms-acceptance";
import { RATE_LIMITS, limitRequest } from "@/lib/rate-limit";
import { providerPasswordIssue } from "@/lib/provider-password-error";
import { PASSWORD_RETRY_COOKIE, openPasswordRetry, passwordRetryCookieOptions, passwordRetryMaxAge, sealPasswordRetry } from "@/lib/auth-password-retry";
const schema = z.object({ email: z.string().trim().toLowerCase().email().refine(isUvaEmail), tokenHash: z.string().regex(/^[a-f0-9]{56,64}$/), password: newPasswordSchema, acceptTerms: z.boolean().optional(), termsVersion: z.string().max(40).optional(), privacyVersion: z.string().max(40).optional() }).strict();
export async function POST(request: NextRequest) {
  if (!sameOriginRequest(request)) return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  const limited = limitRequest(request, RATE_LIMITS.studentClaim);
  if (limited) return limited;
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  // The bot check runs before any account lookup, so its answer never depends on the address.
  // verifyOtp/updateUser are not captcha-aware in Supabase Auth, so OutClass verifies here.
  const { turnstileToken, ...fields } = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {} as Record<string, unknown>;
  const check = await verifyTurnstile(turnstileToken, { action: "student-claim", remoteIp: turnstileRemoteIp(request.headers.get("x-forwarded-for")) });
  if (!check.ok) return NextResponse.json({ error: turnstileMessage(check.reason) }, { status: check.reason === "unavailable" ? 503 : 400, headers: { "Cache-Control": "no-store" } });
  const secure = request.nextUrl.protocol === "https:";
  // Set once a kept session was opened: any failure after that ends it, so a stale cookie never lingers.
  let endRetry = false;
  try {
    const jar = await cookies();
    if (jar.has(PLATFORM_VIEW_COOKIE)) throw Error("Return from impersonation before claiming an account.");
    const parsed = schema.safeParse(fields);
    if (!parsed.success) throw Error(passwordIssue(fields.password) ?? "Check your UVA email and open the invitation link again.");
    const d = parsed.data;
    // Claiming creates the user's sign-in: refuse it before consuming the one-use link unless the
    // clickwrap box was ticked for the current Terms and Privacy versions.
    const clickwrap = checkClickwrap(d);
    if (!clickwrap.ok) throw Error(clickwrap.error);
    const normal = await createClient(jar), current = await normal.auth.getUser();
    if (current.data.user && current.data.user.email?.toLowerCase() !== d.email) throw Error("Sign out of the other account before claiming this invitation.");
    const invalid = "Invitation expired, already claimed, or belongs to another address.";
    const account = await prisma.user.findFirst({ where: { email: { equals: d.email, mode: "insensitive" } } });
    if (!account || account.disabledAt) throw Error(invalid);
    // Reject a wrong address/token before consuming the provider's one-use link.
    // Audit rows are append-only and browser roles cannot write them. The digest
    // is not a provider token and never grants access without Auth verification.
    const binding = await prisma.auditLog.findFirst({ where: { targetId: account.id, action: "platform.student.invitation.binding", details: { path: ["fingerprint"], equals: studentInvitationFingerprint(d.tokenHash) } }, select: { id: true } });
    if (!binding) throw Error(invalid);
    const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret) throw Error("Account invitations are not configured.");
    const admin = providerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const client = freshAuthClient();
    // After Auth refused a password, this browser kept the invitation's session in a sealed cookie;
    // the one-use token itself is already spent and the account already shows as confirmed.
    const retained = openPasswordRetry("claim", d.tokenHash, jar.get(PASSWORD_RETRY_COOKIE.claim)?.value);
    let user: { id: string };
    if (retained) {
      endRetry = true;
      if (retained.userId !== account.id) throw Error(invalid);
      const claimed = await prisma.auditLog.findFirst({ where: { targetId: account.id, action: "student.invitation.claim" }, select: { id: true } });
      if (claimed) throw Error(invalid);
      const resumed = await client.auth.setSession({ access_token: retained.access_token, refresh_token: retained.refresh_token });
      if (resumed.error || !resumed.data.session || resumed.data.user?.id !== account.id || resumed.data.user.email?.toLowerCase() !== d.email) throw Error(invalid);
      user = { id: account.id };
    } else {
      const pending = await admin.auth.admin.getUserById(account.id);
      if (pending.error || pending.data.user?.id !== account.id || pending.data.user.email?.toLowerCase() !== d.email || !pending.data.user.invited_at || pending.data.user.email_confirmed_at) throw Error(invalid);
      const verified = await client.auth.verifyOtp({ token_hash: d.tokenHash, type: "invite" });
      if (verified.error || !verified.data.session || verified.data.user?.email?.toLowerCase() !== d.email) throw Error("Invitation expired, already claimed, or belongs to another address.");
      user = { id: verified.data.user.id };
    }
    if (user.id !== account.id) throw Error("Invitation identity unavailable.");
    const changed = await client.auth.updateUser({ password: d.password });
    if (changed.error) {
      // A password Auth refuses keeps the invitation usable in this browser for another try.
      const issue = providerPasswordIssue(changed.error);
      const kept = issue ? (await client.auth.getSession()).data.session : null;
      const sealed = kept ? sealPasswordRetry("claim", d.tokenHash, { userId: user.id, access_token: kept.access_token, refresh_token: kept.refresh_token, exp: retained?.exp }) : null;
      if (sealed) {
        jar.set(PASSWORD_RETRY_COOKIE.claim, sealed, passwordRetryCookieOptions(secure, passwordRetryMaxAge(retained?.exp)));
        return NextResponse.json({ error: issue }, { status: 400, headers: { "Cache-Control": "no-store" } });
      }
      await client.auth.signOut({ scope: "local" }).catch(() => undefined);
      throw Error(issue ? `${issue} Request a new invitation to try again.` : "Could not set your password. Request a new invitation.");
    }
    if (retained) { jar.set(PASSWORD_RETRY_COOKIE.claim, "", passwordRetryCookieOptions(secure, 0)); endRetry = false; }
    const session = (await client.auth.getSession()).data.session;
    if (!session) throw Error("Account claimed. Sign in with your new password.");
    await prisma.auditLog.create({ data: { actorId: user.id, action: "student.invitation.claim", targetId: user.id, details: { result: "success" } } });
    // The claim already succeeded: a failed acceptance write must not strand the account without a
    // session. The one-time screen asks again on the next signed-in page.
    if (TERMS_ACCEPTANCE_REQUIRED) await recordTermsAcceptance(prisma, user.id, "CLAIM").catch((error: unknown) => console.error("student-claim: terms acceptance not stored", error instanceof Error ? error.name : "unknown"));
    const attached = await normal.auth.setSession(session);
    if (attached.error) throw Error("Account claimed. Sign in with your new password.");
    return NextResponse.json({ success: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (endRetry) (await cookies()).set(PASSWORD_RETRY_COOKIE.claim, "", passwordRetryCookieOptions(secure, 0));
    return NextResponse.json({ error: e instanceof Error ? e.message : "Could not claim invitation." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
}
