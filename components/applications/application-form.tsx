"use client"
import { userMessage } from "@/lib/user-message"
import { useAutosave } from "@/hooks/use-autosave"
import { AutosaveStatus } from "@/components/ui/autosave-status"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { applicationAnswersKey, isAlreadySubmittedRefusal, isFormChangedRefusal, normalizeApplicationAttachments } from "@/lib/student-applications"
import { BUSY_RETRY_POLICY, busyRetryClass, isBusyRetryAborted, retryWhileBusy } from "@/lib/busy-retry"
import { autosaveSealed, createDraftStore, validDraftOwner } from "@/lib/autosave-store"
import { compareToken, receiptMatches } from "@/lib/application-receipt"
import { QuestionField } from "@/components/applications/question-field"
import { deadlinePassed, serverClock } from "@/lib/server-clock"
import { useServerAnchoredNow } from "@/hooks/use-server-now"
import { meetsTestRequirement, testRequirementLabels } from "@/lib/test-scores"
import { validPhone } from "@/lib/phone"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { Check } from "@/components/icons"
import {
  getApplicationReceipt,
  saveApplicationDraft,
  submitApplication,
  type getStudentApplications,
} from "@/lib/workspace-api"
import { uploadProfileFile } from "@/lib/workspace-api"
import { answerErrors, wordCount, characterCount, shortAnswerLimit, applicationResponseProgress, visibleQuestionIds } from "@/lib/student-applications"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { REQUEST_UPLOAD_MAX_BYTES, REQUEST_UPLOAD_MAX_LABEL } from "@/lib/upload-limits"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog"

function storedForm(questions: Parameters<typeof normalizeApplicationAttachments>[0], answers: { questionId: string; response: string }[]) {
  try { return normalizeApplicationAttachments(questions, answers) } catch { return answers }
}

export type StudentApplication = Awaited<ReturnType<typeof getStudentApplications>>[number]

/** Shown when OutClass has not yet confirmed that the answers on screen are the ones it stored. */
export const CHECKING_SUBMISSION_MESSAGE = "Checking submission. OutClass hasn’t confirmed these answers yet, so they’re kept on this device. Check again in a moment, or reload to see what was stored."
/** A save whose receipt does not match the answers sent: nothing on screen is called saved. */
const SAVE_UNCONFIRMED_MESSAGE = "Checking save. OutClass hasn’t confirmed these answers yet, so they’re kept on this device."
/** An autosave whose receipt does not show the answers it sent; the form already shows "Checking save". */
class UnconfirmedSave extends Error {
  constructor() { super(SAVE_UNCONFIRMED_MESSAGE) }
}
/** "Check again" ran and still found no matching receipt. */
const STILL_CHECKING_MESSAGE = "Still checking. OutClass hasn’t confirmed these answers yet, so they’re still kept on this device. Check again in a moment, or reload to see what was stored."
export function ApplicationForm({
  application,
  onSaved,
  onDirty,
  onBusy,
  onProfile,
}: {
  application: StudentApplication
  /** `confirm`: the submit was found already committed (a retry was refused as already submitted), so
   * the stored answers and status should be re-read from the server. */
  onSaved: (submitted: boolean, answers: StudentApplication["answers"], options?: { confirm?: boolean }) => void
  onBusy: (busy: boolean) => void
  onDirty: (dirty: boolean) => void
  onProfile: () => void
}) {
  // Open or closed by the server's clock (lib/server-clock.ts), not this device's; re-checked every minute.
  // The server still decides on submit, after its locks, so a submit at the boundary gets its answer.
  const now = useServerAnchoredNow()
  const closed = application.club.applicationOpen === false || deadlinePassed(application.club.applicationDeadline, now)
  const questions = application.club.questions
  // The form version this screen shows; a save made against another one is refused (FORM_CHANGED).
  const formVersion = application.club.formVersion
  const [reviewed, setReviewed] = useState(false)
  // Set when the server refused a save because the form changed after this page loaded.
  const [formChanged, setFormChanged] = useState(false)
  const [responses, setResponses] = useState<Record<string, string>>(() =>
    Object.fromEntries(application.answers.map((answer) => [answer.questionId, answer.response])),
  )
  const { user, currentSessionUserId } = useAuth()
  /** A send is allowed only while the account that began the save is still the one signed in here:
   * the browser session still belongs to the same user (another tab did not sign out or sign in as
   * someone else) and sign-out has not sealed the page. A routine access-token refresh for the same
   * user changes nothing. An unknown session (before Auth's first notification, Demo Mode) is not a change. */
  const sendGuard = () => {
    const owner = user?.id
    return () => {
      if (autosaveSealed()) return false
      const current = currentSessionUserId?.()
      return current === undefined || (current !== null && current === owner)
    }
  }
  const demo = useDemoMode()
  const expected = useRef(applicationAnswersKey(application.answers))
  const [busy, setBusy] = useState(false)
  // Set while a save waits to retry because the server was busy (lib/busy-retry.ts).
  const [retrying, setRetrying] = useState(false)
  // Stops every pending busy retry when the form unmounts (navigation away, switching application).
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])
  // While Save draft or Submit runs, the autosave flush it starts shares its deadline and busy label,
  // so the two together stay within one ~150 s budget and the person sees one calm pending state.
  const explicit = useRef<{ deadline: number; onRetry: () => void } | null>(null)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [confirm, setConfirm] = useState(false)
  // Set while a save or submit is not yet confirmed by a matching receipt ("Checking submission").
  const [unconfirmed, setUnconfirmed] = useState<"submit" | "save" | null>(null)
  const answers = questions.map((question) => ({
    questionId: question.id,
    response: responses[question.id] || "",
  }))
  const draftIdentity = `${demo.isDemoEnabled ? "demo:" : ""}${user?.id}:application:${application.id}`
  const draftOwner = demo.isDemoEnabled ? null : user?.id
  /** Keeps the answers on screen in this device's draft store until a receipt confirms them. Its
   * baseline matches no server state, so reopening never applies it silently: the editor offers it
   * as a conflict unless the stored answers already equal it (lib/autosave-store.ts recoveryDecision). */
  const keptWriter = useRef<string | null>(null)
  const statusRef = useRef<HTMLParagraphElement>(null)
  function localCopyStore() {
    return validDraftOwner(draftOwner) ? createDraftStore({ owner: draftOwner, identity: draftIdentity, persistence: "device" }) : null
  }
  function keepLocalCopy(value: Record<string, string>) {
    try {
      const store = localCopyStore()
      if (!store) return
      keptWriter.current = keptWriter.current ?? crypto.randomUUID()
      store.write({ value, baseline: "", writer: keptWriter.current, at: Date.now() })
    } catch { /* Storage unavailable: the answers stay on screen. */ }
  }
  /** Once a receipt confirms the answers, the copy kept while unconfirmed is no longer needed. */
  function dropLocalCopy() {
    if (!keptWriter.current) return
    try { localCopyStore()?.clear(keptWriter.current) } catch { /* Ignore. */ }
    keptWriter.current = null
  }
  const autosave = useAutosave({
    identity: draftIdentity, owner: draftOwner,
    value: responses, restore: setResponses,
    save: async snapshot => {
      const savedAnswers = questions.map(q => ({ questionId: q.id, response: snapshot[q.id] || "" }))
      // A busy server is retried quietly; the status keeps showing "Saving" meanwhile. After unmount
      // (the lifetime is aborted) the last flush gets one attempt; a failure keeps the local copy.
      const shared = explicit.current
      const token = await compareToken(expected.current)
      const result = await retryWhileBusy(() => saveApplicationDraft({ clubId: application.clubId, answers: savedAnswers, expectedAnswers: token, formVersion }), {
        signal: lifetime.current?.signal, canSend: sendGuard(), deadline: shared?.deadline,
        onRetry: () => explicit.current?.onRetry(),
      }).catch(cause => {
        // The club changed the form after this page loaded: nothing was saved. Keep the answers on
        // this device and ask the student to reload and compare.
        if (isFormChangedRefusal(cause)) { keepLocalCopy(snapshot); setFormChanged(true); setError(userMessage(cause, "This application form changed. Reload to compare before saving.")) }
        throw cause
      })
      // The server stores links normalized (a trailing slash, an added https://), so compare against that form.
      const storedAnswers = storedForm(questions, savedAnswers)
      // Saved only when the receipt shows these answers were stored; a failure keeps the local copy.
      if (!await receiptMatches(result?.receipt, storedAnswers, application.id)) {
        // The server did write something: compare the next save against what it stored, so the
        // next edit is not refused as a change from another tab.
        if (typeof result?.receipt?.digest === "string") expected.current = result.receipt.digest
        // Show the same "Checking save" state and Check again as an explicit save, and keep the copy.
        keepLocalCopy(snapshot)
        setUnconfirmed("save")
        setMessage(SAVE_UNCONFIRMED_MESSAGE)
        throw new UnconfirmedSave()
      }
      expected.current = applicationAnswersKey(storedAnswers)
      onSaved(false, savedAnswers)
    },
  })
  // Questions this draft answered that were reworded since: the student compares before submitting.
  // Text kept on this device for a reworded question (a save refused with FORM_CHANGED, offered
  // again after the reload) is newer than the stored answer, so it is what the comparison shows.
  const deviceCopy = autosave.recovery && typeof autosave.recovery === "object" ? autosave.recovery as Record<string, string> : {}
  const changes = application.status === "DRAFTING" ? formChangesWithLocalText(application.formChanges ?? [], questions, { ...deviceCopy, ...responses }) : []
  const missingProfile = !user?.profile
  const missingScores = !meetsTestRequirement(application.club.testRequirement, user?.profile ?? null)
  const missingPhone = !!user?.profile && !validPhone(user.profile.phone)
  const dirty = autosave.dirty
  // Follow-up questions appear only after the answer they depend on.
  const visible = visibleQuestionIds(questions, answers)
  const shown = questions.filter((question) => visible.has(question.id))
  const required = shown.filter((question) => question.required)
  const progress = applicationResponseProgress(questions, answers)
  const completed = progress.completed
  useEffect(() => {
    onDirty(dirty)
    onBusy(busy)
  }, [dirty, busy, onDirty, onBusy])
  /** Copies an earlier answer into the question that replaced it. When that text is the copy kept on
   * this device (held while the form changed), the kept copy is settled first: while it is held,
   * autosave puts back the loaded answers and would undo the copy. */
  async function startFromEarlierAnswer(id: string, text: string) {
    if (autosave.recovery) await autosave.discardRecovery?.()
    change(id, text)
  }
  function change(id: string, value: string) {
    setResponses((current) => ({ ...current, [id]: value }))
    setMessage("")
    setError("")
    setErrors((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
  }
  async function persist(final: boolean) {
    if (busy) return
    const validation = answerErrors(questions, answers, final)
    setErrors(validation)
    if (Object.keys(validation).length) {
      setConfirm(false)
      setError("Check the highlighted responses before continuing.")
      document.getElementById(`answer-${Object.keys(validation)[0]}`)?.focus()
      return
    }
    setBusy(true)
    setError("")
    setMessage("")
    setUnconfirmed(null)
    const signal = lifetime.current?.signal
    let committedEarlier = false
    // Set once an attempt fails in a way that may have committed (no answer, or a server error), so
    // a later failure is checked against the stored receipt instead of being shown as "not saved".
    let uncertain = false
    const local = storedForm(questions, answers)
    const unconfirmedNow = () => {
      keepLocalCopy(responses)
      setUnconfirmed(final ? "submit" : "save")
      setConfirm(false)
      setMessage(final ? CHECKING_SUBMISSION_MESSAGE : SAVE_UNCONFIRMED_MESSAGE)
    }
    const onRetry = () => {
      setRetrying(true)
      if (!final) setMessage("Busy. Still saving…")
    }
    const deadline = Date.now() + BUSY_RETRY_POLICY.budgetMs
    explicit.current = { deadline, onRetry }
    // Set once these answers are confirmed and shown as saved, so a later throw cannot confirm them twice.
    let finished = false
    try {
      try {
        await autosave.flush()
      } catch (cause) {
        // The autosave stored something other than these answers: it already shows "Checking save"
        // with Check again. Nothing new is sent until a check confirms what is stored.
        if (cause instanceof UnconfirmedSave) { setConfirm(false); return }
        throw cause
      }
      // Busy (a surge) is retried with backoff for up to about 2.5 minutes. A submit retry refused
      // as "already submitted" means some submission committed, not necessarily these answers: it is
      // confirmed below by reading the stored application's receipt.
      const token = await compareToken(expected.current)
      const result = await retryWhileBusy(async () => {
        try {
          return await (final ? submitApplication : saveApplicationDraft)({ clubId: application.clubId, answers, expectedAnswers: token, formVersion })
        } catch (cause) {
          const kind = busyRetryClass(cause, typeof navigator === "undefined" ? undefined : navigator.onLine)
          if (kind === "network" || kind === "server") uncertain = true
          throw cause
        }
      }, {
        signal, onRetry, deadline, canSend: sendGuard(),
        recover: final ? error => isAlreadySubmittedRefusal(error) ? (committedEarlier = true, { value: undefined }) : null : undefined,
      })
      if (!await confirmed(final, committedEarlier ? null : result?.receipt, local)) return unconfirmedNow()
      finished = true
      dropLocalCopy()
      await autosave.reset().catch(() => undefined)
      setConfirm(false)
      setMessage(final ? "Application submitted." : "Draft saved to your account.")
      onSaved(final, answers, committedEarlier ? { confirm: true } : undefined)
    } catch (cause) {
      if (isBusyRetryAborted(cause)) return
      // Already confirmed and shown as saved: a later throw (from onSaved) must not confirm again.
      if (finished) return
      // A plain refusal, so nothing was written: keep the answers on this device for the reload.
      if (isFormChangedRefusal(cause)) {
        keepLocalCopy(responses)
        setFormChanged(true)
        setConfirm(false)
        setMessage("")
        setError(userMessage(cause, "This application form changed. Reload to compare before saving."))
        return
      }
      // An earlier attempt may have committed: only a matching stored receipt can say what happened.
      if (uncertain) {
        if (await confirmed(final, null, local)) {
          finished = true
          dropLocalCopy()
          await autosave.reset().catch(() => undefined)
          setConfirm(false)
          setMessage(final ? "Application submitted." : "Draft saved to your account.")
          onSaved(final, answers, { confirm: true })
          return
        }
        // Not confirmed: "Checking" and the local copy. When the last attempt was a plain refusal
        // (closed, another tab, a sign-in change), show that refusal too, so its reason is not hidden.
        unconfirmedNow()
        if (busyRetryClass(cause, typeof navigator === "undefined" ? undefined : navigator.onLine) === "final") {
          setError(userMessage(cause, "We couldn’t save your application. Your responses are still here. Please try again."))
        }
        return
      }
      setMessage("")
      setError(userMessage(cause, "We couldn’t save your application. Your responses are still here. Please try again."))
      setConfirm(false)
    } finally {
      explicit.current = null
      if (!signal?.aborted) {
        setBusy(false)
        setRetrying(false)
      }
    }
  }
  /** True when a receipt shows `local` is what is stored: the call's own receipt, or else (its answer
   * never arrived) the stored application's receipt, read now. A failed read is not a confirmation. */
  async function confirmed(final: boolean, receipt: Parameters<typeof receiptMatches>[0], local: { questionId: string; response: string }[]) {
    if (await receiptMatches(receipt, local, application.id)) return true
    try {
      const stored = await getApplicationReceipt({ clubId: application.clubId })
      // A submission may already have moved on (interviewing, a decision); a draft save must still be a draft.
      const statusFits = final ? !!stored.status && stored.status !== "DRAFTING" : stored.status === "DRAFTING"
      return statusFits && await receiptMatches(stored.receipt, local, application.id)
    } catch {
      return false
    }
  }
  /** "Check again" while unconfirmed: a matching stored receipt finishes the save or submission. */
  async function checkAgain() {
    if (busy || !unconfirmed) return
    const final = unconfirmed === "submit"
    setBusy(true)
    setError("")
    try {
      const local = storedForm(questions, answers)
      if (await confirmed(final, null, local)) {
        setUnconfirmed(null)
        dropLocalCopy()
        expected.current = applicationAnswersKey(local)
        await autosave.reset().catch(() => undefined)
        setMessage(final ? "Application submitted." : "Draft saved to your account.")
        onSaved(final, answers, { confirm: final })
        // The button goes away: keep focus on the result.
        statusRef.current?.focus()
      } else {
        setMessage(STILL_CHECKING_MESSAGE)
      }
    } finally {
      setBusy(false)
    }
  }
  async function upload(id: string, file?: File) {
    if (!file) return
    if (!["application/pdf", "application/octet-stream", ""].includes(file.type) || file.size > REQUEST_UPLOAD_MAX_BYTES) {
      setErrors((current) => ({
        ...current,
        [id]: `Choose a PDF up to ${REQUEST_UPLOAD_MAX_LABEL}, or add a document link.`,
      }))
      setError("The selected document could not be uploaded.")
      return
    }
    setBusy(true)
    setError("")
    try {
      const input = new FormData()
      input.set("kind", "resume")
      input.set("file", file)
      const upload = await uploadProfileFile(input)
      change(id, upload.reference)
      setMessage("Document uploaded. Your attachment will save automatically.")
    } catch {
      setError("The document upload failed. Your previous response has not changed.")
    } finally {
      setBusy(false)
    }
  }
  function review(event: FormEvent) {
    event.preventDefault()
    if (changes.length && !reviewed) {
      setError("Review the questions that changed before you submit.")
      document.getElementById("form-changes")?.focus()
      return
    }
    const validation = answerErrors(questions, answers, true)
    setErrors(validation)
    setError("")
    if (Object.keys(validation).length) {
      setError("A few responses need your attention. Your draft can still be saved.")
      document.getElementById(`answer-${Object.keys(validation)[0]}`)?.focus()
    } else setConfirm(true)
  }
  return (
    <div data-autosave-editor="true" data-application-form data-unsaved={dirty} data-saving={busy || autosave.saving} onBlur={autosave.onBlur} className="oc-writing-form">
      <div className="oc-writing-progress">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <p>{required.length ? `${completed} of ${required.length} required responses ready` : "No required questions"}</p>
          <AutosaveStatus save={autosave} />
        </div>
      </div>
      {(missingProfile || missingScores || missingPhone) && <div className="oc-writing-profile-warning" role="note" aria-label="Missing profile requirements">
        <p>{missingProfile ? "Complete your shared profile before submitting." : missingPhone ? "Add a phone number to your profile before submitting. Clubs call applicants they accept." : `${testRequirementLabels[(application.club.testRequirement || "OPTIONAL") as keyof typeof testRequirementLabels]}. Add the missing scores to your profile before submitting.`}</p>
        <Button type="button" variant="link" className="h-auto px-0 py-1" disabled={busy} onClick={onProfile}>Update profile</Button>
      </div>}
      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 p-4 text-sm text-destructive"
        >
          <p>{error}</p>
          {!!Object.keys(errors).length && <ul className="mt-2 list-disc pl-5">{questions.filter(question => errors[question.id]).map(question => <li key={question.id}><a className="underline" href={`#answer-${question.id}`} onClick={event => { event.preventDefault(); document.getElementById(`answer-${question.id}`)?.focus() }}>{question.prompt}: {errors[question.id]}</a></li>)}</ul>}
        </div>
      )}
      <p ref={statusRef} tabIndex={-1} role="status" aria-atomic="true" className={message ? "text-sm" : "sr-only"}>{message}</p>
      {formChanged && <Button type="button" variant="outline" disabled={busy} onClick={() => window.location.reload()}>Reload to compare</Button>}
      {!!changes.length && (
        <section id="form-changes" tabIndex={-1} aria-labelledby="form-changes-title" data-form-changes className="space-y-3 rounded-md border p-4 text-sm">
          <h2 id="form-changes-title" className="text-base font-medium">The club changed {changes.length === 1 ? "a question" : `${changes.length} questions`} since you last saved</h2>
          <p className="text-muted-foreground">Your earlier answer is shown with the question it answered. Check it against the new wording before you submit.</p>
          <ul className="space-y-3">
            {changes.map(item => (
              <li key={item.previous.questionId} data-form-change className="space-y-1">
                <p><span className="text-muted-foreground">Earlier question: </span>{item.previous.prompt}</p>
                <p className="whitespace-pre-wrap"><span className="text-muted-foreground">Your answer: </span>{item.previous.response || "(blank)"}</p>
                <p><span className="text-muted-foreground">New question: </span>{item.current.prompt}</p>
                {!responses[item.current.questionId] && !!item.previous.response && questions.some(q => q.id === item.current.questionId && (q.type === "ESSAY" || q.type === "SHORT_ANSWER")) && (
                  <Button type="button" variant="link" className="h-auto px-0 py-1" disabled={busy} onClick={() => void startFromEarlierAnswer(item.current.questionId, item.previous.response)}>Start from my earlier answer</Button>
                )}
              </li>
            ))}
          </ul>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={reviewed} disabled={busy} onChange={event => { setReviewed(event.target.checked); setError("") }} />
            I’ve reviewed the changed {changes.length === 1 ? "question" : "questions"}
          </label>
        </section>
      )}
      {unconfirmed && <Button type="button" variant="outline" disabled={busy} onClick={() => void checkAgain()}>Check again</Button>}
      {/* data-deadline-clock: which clock judged open or closed (tests read it; "device" means no server time was seen, so nothing closes). */}
      <form onSubmit={review} noValidate className="oc-writing-questions" data-deadline-clock={serverClock.known() ? "server" : "device"}>
        {closed && <p role="status" className="text-sm text-muted-foreground">Applications are closed. You can still save your draft.</p>}
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          {shown.map((question, index) => (
            <section key={question.id} className="oc-writing-question" aria-label={`Question ${index + 1}`}>
              <div className="text-xs font-medium text-muted-foreground">
                Question {index + 1}
                <span aria-hidden="true"> · </span>
                {question.required ? "Required" : "Optional"}
              </div>
              <Label
                id={`prompt-${question.id}`}
                htmlFor={`answer-${question.id}`}
                className="block whitespace-pre-wrap text-base font-medium leading-7"
              >
                {question.prompt}
              </Label>
              <QuestionField question={question} value={responses[question.id] || ""} onChange={value => change(question.id, value)} invalid={!!errors[question.id]} />
              {question.type === "FILE_UPLOAD" && (
                <div className="space-y-2">
                  <Label htmlFor={`upload-${question.id}`} className="text-control">
                    Or upload a PDF (up to {REQUEST_UPLOAD_MAX_LABEL})
                  </Label>
                  <Input
                    id={`upload-${question.id}`}
                    type="file"
                    aria-describedby={`help-${question.id}`}
                    aria-invalid={!!errors[question.id]}
                    accept="application/pdf"
                    onChange={(event) => {
                      void upload(question.id, event.target.files?.[0])
                      event.target.value = ""
                    }}
                  />
                </div>
              )}
              <div
                id={`help-${question.id}`}
                className="text-control leading-relaxed text-muted-foreground"
              >
                {question.type === "ESSAY"
                  ? <EssayWordCount words={wordCount(responses[question.id] || "")} limit={question.wordLimit} />
                  : question.type === "SHORT_ANSWER"
                    ? `${characterCount(responses[question.id] || "")} / ${shortAnswerLimit(question)} characters`
                  : question.type === "FILE_UPLOAD"
                    ? "Use a document link the club can access. Attachments save automatically; uploading never submits your application."
                    : question.type === "MULTIPLE_CHOICE" ? question.options?.length ? "Select one option." : "This question has no choices yet. Ask the club, then come back to answer it." : "Enter your response."}
                {errors[question.id] && (
                  <p className="mt-2 text-destructive">
                    {errors[question.id]}
                  </p>
                )}
              </div>
            </section>
          ))}
          {!questions.length && (
            <p className="py-5 text-sm text-muted-foreground">
              This club has not added application questions. Your submission will use your shared
              profile.
            </p>
          )}
        </fieldset>
        <div className="oc-writing-navigation">
          <nav aria-label="Application questions" className="flex flex-wrap items-center gap-2">
            <span className="mr-1 text-xs text-muted-foreground">Questions</span>
            {shown.map((question, index) => <Button key={question.id} type="button" size="icon" variant="outline" className="size-9" disabled={busy} aria-label={`Go to question ${index + 1}`} onClick={() => document.getElementById(`answer-${question.id}`)?.focus()}>{index + 1}</Button>)}
          </nav>
          {progress.nextQuestionId && <Button type="button" variant="link" className="px-0" disabled={busy} onClick={() => document.getElementById(`answer-${progress.nextQuestionId}`)?.focus()}>Continue to next response</Button>}
        </div>
        <div className="oc-application-actions oc-writing-actions">
          <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
            Your draft saves automatically. Nothing is submitted until you confirm.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void persist(false)}>Save draft</Button>
            <Button type="submit" disabled={busy || closed || formChanged}>
              Review & submit
            </Button>
          </div>
        </div>
      </form>
      <details className="oc-writing-profile">
        <summary>Shared profile & requirements</summary>
        <div className="space-y-2 pt-3 text-sm leading-relaxed text-muted-foreground">
          <p>Your shared profile gives the club your academic and experience details.</p>
          <p>{testRequirementLabels[(application.club.testRequirement || "OPTIONAL") as keyof typeof testRequirementLabels]}. Scores are taken from your profile; SAT and ACT are never converted.</p>
          <Button type="button" variant="link" className="h-auto px-0 py-1" disabled={busy} onClick={onProfile}>Review your profile</Button>
        </div>
      </details>
      <Dialog
        open={confirm}
        onOpenChange={(value) => {
          if (!busy) setConfirm(value)
        }}
      >
        <DialogContent
          showCloseButton={!busy}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Ready to send your application?</DialogTitle>
            <DialogDescription>
              You’re applying to {application.club.name}. Your answers cannot be edited after
              submission.
            </DialogDescription>
          </DialogHeader>
          <p className="flex items-center gap-2 text-sm">
            <Check className="size-4" />
            {completed} of {required.length} required responses added
          </p>
          {/* The dialog is modal, so the form's own status line is hidden from assistive technology here. */}
          <p role="status" aria-live="polite" aria-atomic="true" className={retrying ? "text-sm text-muted-foreground" : "sr-only"}>
            {retrying ? "OutClass is busy. Still submitting; keep this page open." : ""}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
              Keep editing
            </Button>
            <Button disabled={busy} onClick={() => void persist(true)}>
              {busy ? retrying ? "Busy. Still submitting…" : "Submitting…" : "Submit application"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The essay word count, which turns red and says how far over as soon as an answer passes the club's limit. */
function EssayWordCount({ words, limit }: { words: number; limit: number | null | undefined }) {
  if (limit == null) return <>{words} {words === 1 ? "word" : "words"} · No word limit specified</>
  const over = words - limit
  if (over > 0) return <span className="font-medium text-destructive" data-word-limit-over>{words} words · {over} over the {limit}-word limit. Shorten your answer to submit.</span>
  return <>{words} {words === 1 ? "word" : "words"} · {limit} maximum</>
}

type FormChangeItem = { kind: "replaced"; previous: { questionId: string; prompt: string; response: string }; current: { questionId: string; prompt: string } }
/** The server's comparison, with text kept on this device for a replaced question in place of the
 * stored answer, plus a comparison for such text when nothing was stored for that question yet. */
export function formChangesWithLocalText(
  stored: FormChangeItem[],
  questions: { id: string; prompt: string; replaces?: { id: string; prompt: string } | null }[],
  responses: Record<string, string>,
): FormChangeItem[] {
  const local = (id: string) => (Object.hasOwn(responses, id) ? responses[id] : undefined)
  const shown = stored.map(item => {
    const text = local(item.previous.questionId)
    return text === undefined ? item : { ...item, previous: { ...item.previous, response: text } }
  })
  for (const q of questions) {
    const text = q.replaces ? local(q.replaces.id) : undefined
    if (!q.replaces || !text || shown.some(item => item.previous.questionId === q.replaces!.id)) continue
    shown.push({ kind: "replaced", previous: { questionId: q.replaces.id, prompt: q.replaces.prompt, response: text }, current: { questionId: q.id, prompt: q.prompt } })
  }
  return shown
}
