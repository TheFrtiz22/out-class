"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import {
  listImportedApplications as listAction, scoreImportedApplication as scoreAction,
  sendClaimEmails as sendAction, withdrawImportedApplication as withdrawAction,
} from "@/actions/applicant-import"
import { IMPORT_NOTE_CHARS, IMPORT_NOTE_WORDS, closedApplicationsWarning } from "@/lib/applicant-import-sheet"
import { wordCount } from "@/lib/student-applications"
import { formatDateTime, formatShortDate } from "@/lib/time-format"
import { useTimeZone } from "@/contexts/time-zone"
import { useConfirm } from "@/components/ui/confirm-dialog"
import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Checkbox } from "@/components/ui/checkbox"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { Send } from "@/components/icons"

const listImported = unwrapped(listAction), scoreImported = unwrapped(scoreAction), sendClaims = unwrapped(sendAction), withdrawImported = unwrapped(withdrawAction)
type List = Awaited<ReturnType<typeof listImported>>
type Row = List["rows"][number]
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

function emailState(row: Row, timeZone: string) {
  if (row.emailStatus === null) return null
  if (row.emailStatus === "QUEUED") return "Sending…"
  if (row.emailStatus === "FAILED") return "Email not delivered"
  if (row.lastEmailSentAt) return `Emailed ${formatShortDate(row.lastEmailSentAt, timeZone)}${(row.emailSendCount ?? 0) > 1 ? ` (${row.emailSendCount} times)` : ""}`
  return "Not emailed yet"
}

/**
 * Applicants imported from another form, waiting for the student to claim them. Reviewers read the
 * answers and leave one score and note (carried into the pipeline when the student claims). People with
 * the import permission send claim emails and withdraw imports. Nothing here makes a decision.
 */
export function ImportedApplicants({ clubId }: { clubId: string }) {
  const timeZone = useTimeZone(), confirm = useConfirm()
  const [list, setList] = useState<List | null>(null)
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<"waiting" | "claimed">("waiting")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState<string | null>(null)
  const working = useRef(false)

  /** Refreshes the list; returns a load error rather than clearing an action's message. */
  const reload = useCallback(async () => {
    try { setList(await listImported({ clubId })); return "" }
    catch (e) { return userMessage(e, "Couldn't load imported applicants. Try again.") }
  }, [clubId])
  useEffect(() => { void reload().then(message => { if (message) setError(message) }) }, [reload])

  async function run(work: () => Promise<string>) {
    if (working.current) return
    working.current = true; setBusy(true); setError(""); setNotice("")
    let notice = "", failure = ""
    try { notice = await work() } catch (e) { failure = userMessage(e, "That didn't work. Try again.") }
    // Reload first, then show the outcome, so a refreshed list never hides why an action failed.
    const loadError = await reload()
    setNotice(notice); setError(failure || loadError)
    working.current = false; setBusy(false)
  }
  /** Emails can't be taken back, so Send always says who gets one first. Students can't submit while applications
   * are closed, so then it says that too. */
  async function send(ids: string[]) {
    const closed = list && closedApplicationsWarning(list.applications, timeZone), chosen = (list?.rows ?? []).filter(r => ids.includes(r.id))
    const only = chosen.length === 1 ? chosen[0] : null, before = chosen.filter(r => r.lastEmailSentAt).length
    const who = `${only ? `${only.name ? `${only.name} (${only.email})` : only.email} gets an email` : `The ${ids.length} people you selected each get an email`} right away, asking them to check their answers and submit their application. You can’t take it back.`
    const again = !before ? "" : only ? " They were already emailed before." : ` ${before === ids.length ? "All" : before} of them ${before === 1 ? "was" : "were"} already emailed before.`
    if (!(await confirm({ title: `Send ${plural(ids.length, "claim email")}${closed ? " while applications are closed" : ""}?`, description: `${closed ? `${closed} The email says so too. ` : ""}${who}${again}`, confirmLabel: closed ? "Send anyway" : `Send ${plural(ids.length, "email")}` }))) return
    await deliver(ids, !!closed)
  }
  const deliver = (ids: string[], sendWhileClosed: boolean) => run(async () => {
    const r = await sendClaims({ clubId, importIds: ids, ...(sendWhileClosed ? { sendWhileClosed } : {}) })
    setSelected(new Set())
    return [r.queued ? `${plural(r.queued, "claim email")} on the way.` : "No emails were sent.",
      r.skipped ? `${r.skipped} skipped (already sent in the last 15 minutes, sending, no longer waiting, or can’t apply again yet).` : "",
      r.limited ? `${r.limited} held back by the hourly limit; send them later.` : ""].filter(Boolean).join(" ")
  })
  async function withdraw(row: Row) {
    if (!(await confirm({ title: `Withdraw ${row.name || row.email}?`, description: "They won't be able to claim this application. Their answers stay in the club's records.", confirmLabel: "Withdraw application", tone: "danger" }))) return
    await run(async () => { await withdrawImported({ clubId, importId: row.id, revision: row.revision }); setOpen(null); return "Application withdrawn." })
  }

  if (!list) return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : <p role="status" className="text-sm text-muted-foreground">Loading imported applicants…</p>
  const waiting = list.rows.filter(r => r.status === "PENDING"), claimed = list.rows.filter(r => r.status !== "PENDING")
  const rows = tab === "waiting" ? waiting : claimed
  const sendable = waiting.filter(r => r.emailStatus !== null && r.emailStatus !== "QUEUED" && !r.rejected)
  const closed = list.canImport ? closedApplicationsWarning(list.applications, timeZone) : null
  const unsent = sendable.filter(r => !r.lastEmailSentAt).map(r => r.id)

  return <section className="space-y-4" aria-label="Imported applicants" aria-busy={busy} data-saving={busy} data-unsaved="false">
    <SegmentedControl label="Show imported applicants" size="compact" value={tab} onChange={t => { setTab(t); setOpen(null) }}
      options={[{ value: "waiting", label: "Waiting to be claimed", count: waiting.length }, { value: "claimed", label: "Claimed", count: claimed.length }]} />
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {tab === "waiting" && closed && waiting.length > 0 && <p role="note" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm">{closed}</p>}
    {tab === "waiting" && list.canImport && waiting.length > 0 && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy || !selected.size} onClick={() => void send([...selected])}><Send aria-hidden="true" className="size-4" />Send claim emails{selected.size ? ` (${selected.size})` : ""}</Button>
      {unsent.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => setSelected(new Set(unsent))}>Select everyone not emailed ({unsent.length})</Button>}
    </div>}
    {!rows.length && <p className="text-sm text-muted-foreground">{tab === "waiting" ? "No one is waiting. Import applicants from the ⋯ menu." : "No one has claimed an imported application yet."}</p>}
    <ul className="divide-y rounded-xl border">
      {rows.map(row => <li key={row.id} className="p-3">
        <div className="flex flex-wrap items-start gap-3">
          {tab === "waiting" && list.canImport && <Checkbox aria-label={`Select ${row.name || row.email}`} className="mt-1" disabled={busy || !sendable.includes(row)}
            checked={selected.has(row.id)} onCheckedChange={v => setSelected(s => { const n = new Set(s); if (v === true) n.add(row.id); else n.delete(row.id); return n })} />}
          <div className="min-w-0 flex-1">
            <p className="font-medium">{row.name || row.email}</p>
            <p className="text-xs text-muted-foreground">{row.email} · {row.round}{row.submittedAt ? ` · applied ${formatShortDate(row.submittedAt, timeZone)}` : ""}</p>
            <p className="text-xs text-muted-foreground">
              {row.status === "CLAIMED" ? "Claimed: in the pipeline" : row.status === "ALREADY_APPLIED" ? "Already applied in OutClass: that application is in the pipeline" : row.rejected ? "Already rejected by your club: can’t apply again until its next recruitment cycle, so they aren’t emailed" : emailState(row, timeZone)}
              {row.appliedSince && " · Applied in OutClass since"}
              {row.score !== null && ` · Score ${row.score}/10`}</p>
          </div>
          <Button size="sm" variant="ghost" aria-expanded={open === row.id} onClick={() => setOpen(o => o === row.id ? null : row.id)}>{open === row.id ? "Hide" : "Open"}<span className="sr-only"> {row.name || row.email}</span></Button>
        </div>
        {/* Keyed by revision: after someone else's change the form shows their saved score and note. */}
        {open === row.id && <ImportedDetail key={`${row.id}-${row.revision}`} row={row} canScore={list.canReview && tab === "waiting" && !row.own} canWithdraw={list.canImport && tab === "waiting"} busy={busy} timeZone={timeZone}
          onScore={(score, note) => run(async () => { await scoreImported({ clubId, importId: row.id, revision: row.revision, score, note }); return score === null && !note ? "Score cleared." : "Score saved." })}
          onWithdraw={() => void withdraw(row)} onSend={list.canImport && sendable.includes(row) ? () => void send([row.id]) : undefined} />}
      </li>)}
    </ul>
  </section>
}

function ImportedDetail({ row, canScore, canWithdraw, busy, timeZone, onScore, onWithdraw, onSend }: {
  row: Row; canScore: boolean; canWithdraw: boolean; busy: boolean; timeZone: string
  onScore: (score: number | null, note: string) => Promise<void>; onWithdraw: () => void; onSend?: () => void
}) {
  const [score, setScore] = useState(row.score === null ? "" : String(row.score)), [note, setNote] = useState(row.note ?? "")
  const words = wordCount(note), tooLong = words > IMPORT_NOTE_WORDS
  const changed = score !== (row.score === null ? "" : String(row.score)) || note !== (row.note ?? "")
  return <div className="mt-3 space-y-4 border-t pt-3" data-unsaved={changed ? "true" : "false"}>
    <dl className="space-y-3 text-sm">
      {row.answers.map((a, i) => <div key={i}><dt className="font-medium whitespace-pre-wrap">{a.prompt}</dt><dd className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.response}</dd></div>)}
      {row.extraAnswers.map((a, i) => <div key={`x${i}`}><dt className="font-medium whitespace-pre-wrap">{a.label} <span className="font-normal text-muted-foreground">(from their form)</span></dt><dd className="mt-1 whitespace-pre-wrap text-muted-foreground">{a.response}</dd></div>)}
      {!row.answers.length && !row.extraAnswers.length && <p className="text-muted-foreground">No answers on the sheet.</p>}
    </dl>
    {row.scoredBy && <p className="text-xs text-muted-foreground">Scored by {row.scoredBy}{row.scoredAt ? ` · ${formatDateTime(row.scoredAt, timeZone)}` : ""}</p>}
    {row.own && <p className="text-xs text-muted-foreground">This is your own application, so you can’t score it.</p>}
    {canScore && <form className="space-y-2" onSubmit={e => { e.preventDefault(); if (!tooLong) void onScore(score ? Number(score) : null, note.trim()) }}>
      <label className="block space-y-1 text-sm"><span>Score</span>
        <NativeSelect value={score} disabled={busy} onChange={e => setScore(e.target.value)} className="w-32">
          <option value="">No score</option>{Array.from({ length: 10 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} / 10</option>)}
        </NativeSelect></label>
      <label className="block space-y-1 text-sm"><span>Note (carried into the pipeline when they claim)</span>
        <Textarea value={note} maxLength={IMPORT_NOTE_CHARS} disabled={busy} aria-invalid={tooLong} aria-describedby={`note-count-${row.id}`} onChange={e => setNote(e.target.value)} rows={3} /></label>
      <p id={`note-count-${row.id}`} className={tooLong ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{words} / {IMPORT_NOTE_WORDS} words</p>
      <Button size="sm" type="submit" disabled={busy || !changed || tooLong}>Save score</Button>
    </form>}
    {(onSend || canWithdraw) && <div className="flex flex-wrap gap-2">
      {onSend && <Button size="sm" variant="outline" disabled={busy} onClick={onSend}><Send aria-hidden="true" className="size-4" />{row.lastEmailSentAt ? "Send claim email again" : "Send claim email"}</Button>}
      {canWithdraw && <Button size="sm" variant="ghost" disabled={busy} onClick={onWithdraw}>Withdraw</Button>}
    </div>}
  </div>
}
