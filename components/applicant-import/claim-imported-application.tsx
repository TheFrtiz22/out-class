"use client"
import { useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { startImportedApplication as startAction, type getImportedApplication } from "@/actions/applicant-import"
import { formatDate } from "@/lib/time-format"
import { useTimeZone } from "@/contexts/time-zone"
import { PageHeader } from "@/components/ui/page-header"
import { Button } from "@/components/ui/button"

const startImported = unwrapped(startAction)
type Claim = Extract<Awaited<ReturnType<typeof getImportedApplication>>, { ok: true }>["data"]

/**
 * The student's view of an application a club imported. "Review and submit" opens the answers in the
 * club's normal application form as a draft; nothing reaches the club until they submit it there.
 */
export function ClaimImportedApplication({ application }: { application: Claim }) {
  const router = useRouter(), timeZone = useTimeZone()
  const [busy, setBusy] = useState(false), [error, setError] = useState("")
  const working = useRef(false)
  async function start() {
    if (working.current) return
    working.current = true; setBusy(true); setError("")
    try { router.push((await startImported(application.id)).href) }
    catch (e) { setError(userMessage(e, "Couldn't open your application. Try again.")); working.current = false; setBusy(false) }
  }
  const done = application.status !== "PENDING"
  return <div className="mx-auto max-w-[var(--oc-reading-width)] space-y-6" aria-busy={busy}>
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">Your application</p>
      <PageHeader title={application.club.name} focusable />
      <p className="text-sm text-muted-foreground">{application.submittedAt ? `You applied on ${formatDate(application.submittedAt, timeZone)} using another form.` : "You applied using another form."} The club has moved it onto OutClass.</p>
    </div>
    {done ? <div role="status" className="space-y-3 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{application.status === "CLAIMED" ? "You’ve already submitted this application." : "You already have an application to this club on OutClass, so that one is used."}</p>
      <Button variant="outline" onClick={() => void start()} disabled={busy}>Open my application</Button>
    </div> : <>
      <p className="text-sm">Check your answers below. Choose <strong>Review and submit</strong> to open them in the club’s application form, where you can change anything and submit. The club receives your application once you submit it.</p>
      <Button onClick={() => void start()} disabled={busy}>{busy ? "Opening…" : "Review and submit"}</Button>
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!done && <section className="space-y-4" aria-labelledby="claim-answers">
      <h2 id="claim-answers" className="oc-section-heading">Your answers</h2>
      <dl className="space-y-4 text-sm">
        {application.answers.map((a, i) => <div key={i} className="border-t pt-3"><dt className="font-medium whitespace-pre-wrap">{a.prompt}</dt><dd className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.response}</dd></div>)}
      </dl>
      {application.reenter.length > 0 && <div className="space-y-3 rounded-xl border p-4 text-sm"><p className="font-medium">Re-enter these in the form</p>
        <p className="text-muted-foreground">The club’s form has changed since you applied, so these answers don’t fit it as written. Your original answers are below to copy from.</p>
        <dl className="space-y-3">{application.reenter.map((a, i) => <div key={i}><dt className="font-medium whitespace-pre-wrap">{a.prompt}</dt><dd className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.response}</dd></div>)}</dl></div>}
      {application.toAnswer.length > 0 && <div className="rounded-xl border p-4 text-sm"><p className="font-medium">You’ll answer these in the form</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">{application.toAnswer.map(p => <li key={p}>{p}</li>)}</ul></div>}
      {application.alsoOnForm.length > 0 && <div className="space-y-3 text-sm"><p className="font-medium">Also on your other form</p>
        <p className="text-muted-foreground">These answers didn’t fit the club’s current form (an uploaded file or a choice that changed). Copy anything you still need.</p>
        <dl className="space-y-3">{application.alsoOnForm.map((a, i) => <div key={i}><dt className="font-medium whitespace-pre-wrap">{a.label}</dt><dd className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.response}</dd></div>)}</dl></div>}
    </section>}
  </div>
}
