"use client"
import { UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { TurnstileWidget } from "@/components/security/turnstile-widget"
import { turnstileRequired, TURNSTILE_PENDING } from "@/lib/turnstile"
import { TwoStepSettings } from "@/components/settings/two-step-settings"
import { useDemoMode } from "@/contexts/demo-mode"
import { TimeZoneSetting } from "@/components/settings/time-zone-setting"
import { AccountDeletion, type PendingAccountDeletion } from "@/components/settings/account-deletion"

export function AccountSettings({ email, passwordAccount, impersonating, twoStep = null, deletionRequest = null, deletionWarnings = [] }: { email: string; passwordAccount: boolean; impersonating: boolean; twoStep?: { enabled: boolean; required: boolean } | null; deletionRequest?: PendingAccountDeletion; deletionWarnings?: string[] }) {
  const demo = useDemoMode()
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [error, setError] = useState("")
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null), [turnstileReset, setTurnstileReset] = useState(0)
  async function requestPasswordReset() {
    setMessage(""); setError("")
    if (turnstileRequired && !turnstileToken) { setError(TURNSTILE_PENDING); return }
    setBusy(true)
    try {
      const response = await fetch("/api/auth/password-recovery", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "request", email, turnstileToken }) })
      const result = await response.json()
      if (!response.ok) throw new UserFacingError(result.error || "Could not request a password reset.")
      setMessage(result.message || "Check your university email for password reset instructions.")
    } catch (reason) { setError(userMessage(reason, "Could not request a password reset.")) }
    finally { setBusy(false); setTurnstileReset(value => value + 1) }
  }
  return <div className="max-w-[var(--oc-reading-width)] divide-y rounded-lg border oc-glass-surface px-5">
    <section className="py-5"><h2 className="oc-section-heading">Sign-in information</h2><dl className="mt-4 space-y-4 text-sm"><div><dt className="text-muted-foreground">University email</dt><dd className="mt-1 break-all font-medium">{email}</dd></div><div><dt className="text-muted-foreground">University</dt><dd className="mt-1">University of Virginia</dd></div><div><dt className="text-muted-foreground">Sign-in method</dt><dd className="mt-1">{passwordAccount ? "Email and password" : "University sign-in"}</dd></div></dl></section>
    <section className="space-y-3 py-5"><h2 className="oc-section-heading">Password & security</h2><p className="text-sm leading-6 text-muted-foreground">{passwordAccount ? "Request a secure reset link at your university email to change your password." : "Your sign-in provider manages your password. Use your university account’s security settings to update it."}</p>{passwordAccount && !impersonating && <TurnstileWidget action="password-recovery" onToken={setTurnstileToken} resetKey={turnstileReset} />}{passwordAccount && <Button variant="outline" disabled={busy || impersonating} onClick={() => void requestPasswordReset()}>{busy ? "Sending…" : "Send password reset email"}</Button>}{impersonating && <p className="text-sm text-muted-foreground">Exit the administrator support session before changing account security.</p>}{message && <p role="status" className="text-sm">{message}</p>}{error && <p role="alert" className="text-sm text-destructive">{error}</p>}</section>
    <TimeZoneSetting />
    {twoStep && <TwoStepSettings enabled={twoStep.enabled} required={twoStep.required} impersonating={impersonating} passwordAccount={passwordAccount} />}
    {/* Never offered in Demo Mode or an administrator support session. */}
    {!demo.isDemoEnabled && !impersonating && <AccountDeletion email={email} passwordAccount={passwordAccount} pending={deletionRequest} warnings={deletionWarnings} />}
  </div>
}
