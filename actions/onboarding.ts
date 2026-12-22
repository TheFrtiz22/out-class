"use server"

import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as"
import { cookies, headers } from "next/headers"
import { createClient } from "@/utils/supabase/server"
import { registrationSchema } from "@/lib/onboarding-schemas"
import { authEmailError } from "@/lib/auth-email"
import { providerPasswordIssue } from "@/lib/provider-password-error"
import { authTurnstile, captchaFailed, turnstileMessage } from "@/lib/turnstile"
import { checkClickwrap } from "@/lib/legal-versions"
import { RATE_LIMITS, RATE_LIMIT_MESSAGE, clientIp, nodeIsIp } from "@/lib/rate-limit"
import { forwardedAuthClient } from "@/utils/admin-elevation"
import { limitAction } from "@/lib/rate-limit-action"

/**
 * Normal signup always requires Supabase email confirmation, in every environment.
 * While Terms acceptance is required, no account is created unless the clickwrap box was ticked
 * for the current versions; the acceptance row is written once the code is verified and the
 * account holder has a session (actions/terms.ts, source SIGNUP).
 */
export async function registerStudent(input: unknown, turnstileToken?: unknown, terms?: unknown) {
  const cookieStore = await cookies()
  if (cookieStore.has(PLATFORM_VIEW_COOKIE)) return { error: "Exit impersonation before registering an account." }
  const parsed = registrationSchema.safeParse(input)
  if (!parsed.success) return { error: parsed.error.issues[0].message }
  const { email, password, firstName, lastName } = parsed.data
  if (!(await limitAction(RATE_LIMITS.signup)).ok) return { error: RATE_LIMIT_MESSAGE }
  const clickwrap = checkClickwrap(terms)
  if (!clickwrap.ok) return { error: clickwrap.error }
  // Auth's per-address sign-up allowance should count the student, not this server. The student's
  // address reaches Auth only on a secret-key call that forwards it; Supabase does not check a
  // captcha token on that call, so OutClass verifies the bot check itself first.
  let address: string | undefined
  try { address = clientIp((await headers()).get("x-forwarded-for"), nodeIsIp) ?? undefined } catch { address = undefined }
  const forwarded = Boolean(address && process.env.SUPABASE_SECRET_KEY?.startsWith("sb_secret_"))
  // Bot check before any provider call: siteverify here, or (once Supabase enforces it) a presence check.
  const check = await authTurnstile(turnstileToken, { action: "signup", remoteIp: address, ...(forwarded ? { verifier: "outclass" as const } : {}) })
  if (!check.ok) return { error: turnstileMessage(check.reason) }
  const supabase = forwarded ? forwardedAuthClient(address) : await createClient(cookieStore)
  try {
    // Fail closed before creating a user if this project's confirmation policy is unsafe.
    const response = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/settings`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY! },
      cache: "no-store", signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return { error: "Unable to check email verification settings. Please try again." }
    const settings = await response.json()
    if (settings.mailer_autoconfirm !== false || settings.external?.email !== true) {
      return { error: "Account registration is temporarily unavailable. Contact OutClass support." }
    }
    // The token is forwarded only when Supabase Bot and Abuse Protection is its verifier (never on the forwarded call).
    const { data, error } = await supabase.auth.signUp({
      email, password, options: { data: { first_name: firstName, last_name: lastName }, ...check.captcha },
    })
    // Never retain an unexpected auto-authenticated signup, including malformed
    // responses that also claim an existing account.
    if (data.session) {
      await supabase.auth.signOut()
      return { error: "Account registration is temporarily unavailable. Contact OutClass support." }
    }
    if (captchaFailed(error)) return { error: turnstileMessage("rejected") }
    // A revoked or mismatched secret key would otherwise only show students a generic error.
    if (forwarded && (error?.status === 401 || error?.status === 403)) console.warn("Sign-up Auth call refused the server key", { status: error.status, code: error.code })
    if (error) {
      // Provider versions/settings can use either this documented error or an
      // obfuscated user. Neither is an account-existence signal for the caller.
      if (error.code === "user_already_exists" && (error.status === 400 || error.status === 422)) return { authenticated: false }
      // Auth checks the password before it looks up the address, so naming its rule reveals nothing
      // about whether an account exists.
      return { error: providerPasswordIssue(error) ?? authEmailError(error, "send") }
    }
    if (data.user?.identities?.length === 0) return { authenticated: false }
    if (data.user?.email_confirmed_at) {
      await supabase.auth.signOut()
      return { error: "Account registration is temporarily unavailable. Contact OutClass support." }
    }
    if (!data.user) return { error: "Unable to create your account. Please try again." }
    return { authenticated: false }
  } catch {
    return { error: "Unable to reach the account service. Please try again." }
  }
}
