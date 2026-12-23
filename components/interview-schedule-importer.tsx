"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import {
  approveInterviewSchedule as approveAction, discardInterviewSchedule as discardAction, getPendingInterviewSchedule as pendingAction,
  previewInterviewSchedule as previewAction, saveInterviewSchedule as saveAction,
} from "@/actions/interview-schedule"
import { SCHEDULE_SHEET_MAX_BYTES, parseScheduleSheet, scheduleSaveCopy, scheduleSheetPreviewList, scheduleStatusLabels, type SchedulePreviewRow } from "@/lib/interview-schedule-sheet"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { formatDateTime } from "@/lib/time-format"
import { INTERVIEWER_ACCESS_PATH, scheduleApprovedMessage } from "@/lib/interview-panel-approval"
import { useTimeZone } from "@/contexts/time-zone"
import { ActionWorkflow } from "@/components/product/action-workflow"
import { Button } from "@/components/ui/button"
import { useConfirm } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"

const previewInterviewSchedule = unwrapped(previewAction), saveInterviewSchedule = unwrapped(saveAction)
const getPendingInterviewSchedule = unwrapped(pendingAction), approveInterviewSchedule = unwrapped(approveAction), discardInterviewSchedule = unwrapped(discardAction)
type Preview = Awaited<ReturnType<typeof previewInterviewSchedule>>
type Pending = NonNullable<Awaited<ReturnType<typeof getPendingInterviewSchedule>>>
type Approved = Awaited<ReturnType<typeof approveInterviewSchedule>>
const PAGE = 50
const writes = (summary: Preview["summary"]) => summary.ready + summary.moves
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

function ScheduleTable({ caption, rows }: { caption: string; rows: readonly SchedulePreviewRow[] }) {
  return <table className={onboardingTable.table}>
    <caption className="sr-only">{caption}</caption>
    <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Interview", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
    <tbody className={onboardingTable.body}>{rows.map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
      <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
      <td data-label="Applicant" className={`${onboardingTable.cell} sm:min-w-36`}>{row.applicant}</td>
      <td data-label="Interview" className={onboardingTable.cell}>{row.when || "—"}
        {row.plan && <span className="block text-xs text-muted-foreground">{row.room}{row.interviewers.length ? ` · ${row.interviewers.join(", ")}` : ""}</span>}</td>
      <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{scheduleStatusLabels[row.status]}</span>
        {row.message && row.status !== "SKIPPED" && <span className="block text-xs text-muted-foreground">{row.message}</span>}
        {row.warnings.map(w => <span key={w} className="block text-xs text-muted-foreground">{w}</span>)}</td>
    </tr>)}</tbody>
  </table>
}

/** Rows that need attention, then the rows to book or move; unchanged rows and rows without a time
 * are closed groups under the list. Each group keeps sheet order. */
export function SchedulePreviewList({ rows: all, page, onPage }: { rows: readonly SchedulePreviewRow[]; page: number; onPage: (page: number) => void }) {
  const { rows, unchanged, skipped } = scheduleSheetPreviewList(all)
  const pages = Math.ceil(rows.length / PAGE), shown = Math.min(page, Math.max(pages - 1, 0))
  const folded = [{ key: "unchanged", label: `${unchanged.length} unchanged`, rows: unchanged }, { key: "skipped", label: `${skipped.length} with no time given`, rows: skipped }].filter(group => group.rows.length)
  return <>
    <div className="min-w-0 overflow-hidden rounded-xl border">
      {rows.length > 0 && <ScheduleTable caption="Interview schedule: rows that need attention first, then interviews to book or move" rows={rows.slice(shown * PAGE, (shown + 1) * PAGE)} />}
      {folded.map((group, i) => <details key={group.key} data-folded-rows={group.key} className={rows.length || i ? "border-t" : undefined}>
        <summary className="cursor-pointer p-3 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">{group.label}</summary>
        <div className="border-t"><ScheduleTable caption={`Interview schedule: ${group.label}`} rows={group.rows} /></div>
      </details>)}
    </div>
    {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={shown === 0} onClick={() => onPage(shown - 1)}>Previous</Button><span className="text-sm">Page {shown + 1} of {pages}</span><Button variant="outline" disabled={shown + 1 >= pages} onClick={() => onPage(shown + 1)}>Next</Button></div>}
  </>
}

/** The rows of a schedule check, as the uploader and the approver both see them. */
function ScheduleRows({ preview }: { preview: Preview }) {
  const [page, setPage] = useState(0)
  return <>
    <p role="status" className="text-sm">{preview.summary.ready} to book · {plural(preview.summary.moves, "new time")} · {preview.summary.unchanged} unchanged · {preview.summary.problems} need attention</p>
    <p className="text-xs text-muted-foreground">Times are shown in {preview.timezone.replace(/_/g, " ")}. Rows that need attention are left out.</p>
    <SchedulePreviewList rows={preview.rows} page={page} onPage={setPage} />
  </>
}

/** Save on the upload check. Rows that need attention never block it: the button says how many are left out. */
export function ScheduleSaveBar({ summary, busy, onSave }: { summary: Preview["summary"]; busy: boolean; onSave: () => void }) {
  const copy = scheduleSaveCopy(summary)
  return <div className="space-y-2">
    {copy.leftOut && <p className="text-sm">{copy.leftOut}</p>}
    <div className="flex flex-wrap items-center gap-3">
      <Button disabled={busy || !copy.saves} onClick={onSave}>{copy.label}</Button>
      <span className="text-sm text-muted-foreground">Replaces any schedule already waiting; whoever uploaded it is told. Applicants aren’t told yet.</span>
    </div>
  </div>
}

/** Upload → check → Save for approval. Saving books nothing and tells no one. Nothing here is ever
 * unsaved (the sheet stays on the leader's computer), so closing never asks. */
export function InterviewScheduleImporter({ clubId, onSaved }: { clubId: string; onSaved?: () => Promise<void> | void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState("")
  const working = useRef(false)
  const upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setSaved(false)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > SCHEDULE_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const csv = await file.text()
      try { parseScheduleSheet(csv) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewInterviewSchedule({ clubId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function save() {
    if (working.current || !preview || !upload.current || saved) return
    working.current = true; setBusy(true); setError("")
    try {
      await saveInterviewSchedule({ clubId, filename: upload.current.file.name, csv: upload.current.csv })
      setSaved(true)
      try { await onSaved?.() } catch { /* the pending schedule shows on the next read */ }
    } catch (e) { setError(userMessage(e, "Couldn't save the schedule. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }

  return <section className="space-y-4" aria-label="Upload interview schedule" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {!saved && <>
      <p className="text-sm text-muted-foreground">Fill in each applicant’s date, start, end, room and interviewers’ emails on the downloaded sheet, then upload it. Nothing is booked until someone presses Approve new times.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the filled-in sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Saving…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && !saved && <>
      <ScheduleRows preview={preview} />
      <ScheduleSaveBar summary={preview.summary} busy={busy} onSave={() => void save()} />
    </>}
    {saved && <div role="status" className="space-y-2 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">Saved for approval</p>
      <p className="text-sm text-muted-foreground">It’s waiting on the Interview schedule page. Nothing is booked and no one is told until someone presses Approve new times.</p>
    </div>}
  </section>
}

/** The club's pending schedule: a notice on the Interview schedule page, and the review with Approve new times and Discard.
 * Approving refreshes the leader's access, and the page hides its content while it checks that again (`visible` false).
 * The pending schedule goes with it and is read again afterward; the result of an approval stays until the leader closes it. */
export function PendingInterviewSchedule({ clubId, refresh, visible = true, onChanged }: { clubId: string; refresh?: number; visible?: boolean; onChanged?: () => void }) {
  const zone = useTimeZone()
  const [pending, setPending] = useState<Pending | null>(null)
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(""), [done, setDone] = useState<Approved | null>(null)
  const working = useRef(false), shown = useRef(visible)
  shown.current = visible
  const confirm = useConfirm()
  const read = useCallback(async () => {
    try { const next = await getPendingInterviewSchedule(clubId); setPending(shown.current ? next : null) } catch (e) { setError(userMessage(e, "Couldn't load the pending schedule.")) }
  }, [clubId])
  useEffect(() => { if (visible) void read() }, [read, refresh, visible])
  useEffect(() => { if (!visible && !busy) { setPending(null); if (!done && !error) setOpen(false) } }, [visible, busy, done, error])

  async function decide(kind: "approve" | "discard") {
    if (working.current || !pending) return
    working.current = true
    try {
      // Discarding can't be undone (the stored file is cleared), so it asks first; Cancel changes nothing.
      if (kind === "discard" && !(await confirm({ title: "Discard this schedule?", description: "Nothing in it will be booked.", confirmLabel: "Discard schedule", tone: "danger" }))) return
      setBusy(true); setError("")
      if (kind === "approve") setDone(await approveInterviewSchedule({ clubId, importId: pending.id, planKey: pending.planKey }))
      else { await discardInterviewSchedule({ clubId, importId: pending.id }); setOpen(false) }
      onChanged?.()
      await read()
    } catch (e) {
      // A change since this review: show the current state of the same file, keeping the reason.
      const message = userMessage(e, kind === "approve" ? "Couldn't book the interviews. Try again." : "Couldn't discard the schedule. Try again.")
      await read(); setError(message)
    } finally { working.current = false; setBusy(false) }
  }

  if (!visible && !done && !busy && !(open && error)) return null
  if (!pending && !done && !open) return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null
  const count = pending ? writes(pending.summary) : 0
  return <>
    {visible && pending && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/30 p-4">
      <div className="min-w-0"><p className="font-medium">Interview schedule waiting for approval</p>
        <p className="text-sm text-muted-foreground">{plural(count, "interview")} from {pending.filename} · uploaded by {pending.uploadedBy}, {formatDateTime(pending.uploadedAt, zone)}</p></div>
      <Button onClick={() => { setDone(null); setError(""); setOpen(true) }}>Review</Button>
    </div>}
    <ActionWorkflow title="Approve new times" description="Check the interviews from the uploaded sheet before booking them." open={open} onOpenChange={setOpen} presentation="sheet">
      <section className="space-y-4" aria-busy={busy} data-saving={busy} data-unsaved="false">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {done ? <div role="status" className="space-y-2 rounded-xl border bg-muted/30 p-4">
          <p className="font-medium">{done.booked} booked{done.moved ? ` · ${done.moved} moved` : ""}{done.rooms ? ` · ${plural(done.rooms, "new room")}` : ""}</p>
          <p className={done.panelsApproved ? "text-sm text-muted-foreground" : "text-sm"}>{scheduleApprovedMessage(done)}</p>
        </div> : visible && pending && <>
          <ScheduleRows preview={pending} />
          <p className="text-sm text-muted-foreground">Approving books {plural(count, "interview")} and sends applicants the usual interview confirmation.{pending.approvesPanels ? " It also approves these panels." : ` New rooms’ panels then need an owner’s approval under ${INTERVIEWER_ACCESS_PATH}; owners are notified.`}</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={busy || !count} onClick={() => void decide("approve")}>{busy ? "Working…" : `Approve ${plural(count, "new time")}`}</Button>
            <Button variant="outline" disabled={busy} onClick={() => void decide("discard")}>Discard</Button>
          </div>
        </>}
        {busy && !visible && !done && <p role="status" className="text-sm">Working…</p>}
      </section>
    </ActionWorkflow>
  </>
}
