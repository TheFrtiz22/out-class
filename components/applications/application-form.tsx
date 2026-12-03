"use client"
import { userMessage } from "@/lib/user-message"
import { useAutosave } from "@/hooks/use-autosave"
import { AutosaveStatus } from "@/components/ui/autosave-status"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { applicationAnswersKey, isAlreadySubmittedRefusal, normalizeApplicationAttachments } from "@/lib/student-applications"
import { BUSY_RETRY_POLICY, isBusyRetryAborted, retryWhileBusy } from "@/lib/busy-retry"
import { autosaveSealed } from "@/lib/autosave-store"
import { QuestionField } from "@/components/applications/question-field"
import { applicationAvailability } from "@/lib/club-settings"
import { meetsTestRequirement, testRequirementLabels } from "@/lib/test-scores"
import { validPhone } from "@/lib/phone"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { Check } from "@/components/icons"
import {
  saveApplicationDraft,
  submitApplication,
  type getStudentApplications,
} from "@/lib/workspace-api"
import { uploadProfileFile } from "@/lib/workspace-api"
import { answerErrors, wordCount, characterCount, shortAnswerLimit, applicationResponseProgress, visibleQuestionIds } from "@/lib/student-applications"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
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
  const closed = !applicationAvailability(application.club)
  const questions = application.club.questions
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
  const answers = questions.map((question) => ({
    questionId: question.id,
    response: responses[question.id] || "",
  }))
  const autosave = useAutosave({
    identity: `${demo.isDemoEnabled ? "demo:" : ""}${user?.id}:application:${application.id}`, owner: demo.isDemoEnabled ? null : user?.id,
    value: responses, restore: setResponses,
    save: async snapshot => {
      const savedAnswers = questions.map(q => ({ questionId: q.id, response: snapshot[q.id] || "" }))
      // A busy server is retried quietly; the status keeps showing "Saving" meanwhile. After unmount
      // (the lifetime is aborted) the last flush gets one attempt; a failure keeps the local copy.
      const shared = explicit.current
      await retryWhileBusy(() => saveApplicationDraft({ clubId: application.clubId, answers: savedAnswers, expectedAnswers: expected.current }), {
        signal: lifetime.current?.signal, canSend: sendGuard(), deadline: shared?.deadline,
        onRetry: () => explicit.current?.onRetry(),
      })
      // The server stores links normalized (a trailing slash, an added https://), so compare against that form.
      expected.current = applicationAnswersKey(storedForm(questions, savedAnswers))
      onSaved(false, savedAnswers)
    },
  })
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
    const signal = lifetime.current?.signal
    let committedEarlier = false
    const onRetry = () => {
      setRetrying(true)
      if (!final) setMessage("Busy. Still saving…")
    }
    const deadline = Date.now() + BUSY_RETRY_POLICY.budgetMs
    explicit.current = { deadline, onRetry }
    try {
      await autosave.flush()
      // Busy (a surge) is retried with backoff for up to about 2.5 minutes. A submit retry refused
      // as "already submitted" means an earlier attempt committed: that is this submission's success.
      await retryWhileBusy(() => (final ? submitApplication : saveApplicationDraft)({
        clubId: application.clubId,
        answers,
        expectedAnswers: expected.current,
      }), {
        signal, onRetry, deadline, canSend: sendGuard(),
        recover: final ? error => isAlreadySubmittedRefusal(error) ? (committedEarlier = true, { value: undefined }) : null : undefined,
      })
      await autosave.reset()
      setConfirm(false)
      setMessage(final ? "Application submitted." : "Draft saved to your account.")
      onSaved(final, answers, committedEarlier ? { confirm: true } : undefined)
    } catch (cause) {
      if (isBusyRetryAborted(cause)) return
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
  async function upload(id: string, file?: File) {
    if (!file) return
    if (!["application/pdf", "application/octet-stream", ""].includes(file.type) || file.size > 10 * 1024 * 1024) {
      setErrors((current) => ({
        ...current,
        [id]: "Choose a PDF up to 10 MB, or add a document link.",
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
      <p role="status" aria-atomic="true" className={message ? "text-sm" : "sr-only"}>{message}</p>
      <form onSubmit={review} noValidate className="oc-writing-questions">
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
                    Or upload a PDF (up to 10 MB)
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
            <Button type="submit" disabled={busy || closed}>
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
