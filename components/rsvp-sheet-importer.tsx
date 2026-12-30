"use client"
import { useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewRsvpSheet as previewAction, confirmRsvpSheet as confirmAction } from "@/actions/rsvp-sheet"
import { RSVP_SHEET_MAX_BYTES, parseRsvpSheet, rsvpStatusLabels } from "@/lib/rsvp-sheet"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

const previewRsvpSheet = unwrapped(previewAction), confirmRsvpSheet = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewRsvpSheet>>
const PAGE = 50
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const checkNamesNotice = (numbers: number[]) => `Check ${numbers.length === 1 ? "row" : "rows"} ${numbers.slice(0, 10).join(", ")}${numbers.length > 10 ? ` and ${numbers.length - 10} more` : ""} before you add them. The name doesn’t match the account, so the ID may be mistyped. If it’s a nickname, go ahead.`

/** Upload → check → add, in one place (owner decision: approving is part of the upload, not a later step).
 * Only adds imported RSVPs. They count in the club's list, headcount and capacity, not in students'
 * calendars or RSVP emails. Nothing here is ever unsaved (the list stays on the leader's computer). */
export function RsvpSheetImporter({ clubId, eventId, onAdded }: { clubId: string; eventId: string; onAdded?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [added, setAdded] = useState<number | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false), upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setAdded(null); setPage(0)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > RSVP_SHEET_MAX_BYTES) throw new UserFacingError("The list must be 512 KB or smaller.")
      const csv = await file.text()
      try { parseRsvpSheet(csv) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewRsvpSheet({ clubId, eventId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the list. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || added !== null) return
    working.current = true; setBusy(true); setError("")
    try {
      setAdded((await confirmRsvpSheet({ clubId, eventId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey })).added)
      onAdded?.()
    } catch (e) {
      const message = userMessage(e, "Couldn't add the RSVPs. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file)
      setError(message)
    } finally { working.current = false; setBusy(false) }
  }

  const rows = preview?.rows ?? [], pages = Math.ceil(rows.length / PAGE)
  return <section className="space-y-4" aria-label="Upload RSVP list" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {added === null && <>
      <p className="text-sm text-muted-foreground">Download the RSVPs from your form or sign-up page as a CSV with a Computing ID or Email column. Names are optional: they aren’t used to match, but they help catch a mistyped ID. Imported RSVPs count toward this event’s headcount and capacity. They don’t go on students’ calendars or into RSVP emails.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the RSVP list (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Adding RSVPs…" : "Checking the list…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && added === null && <>
      <p role="status" className="text-sm">{preview.summary.ready} to add · {preview.summary.already} already RSVP’d{preview.summary.full ? ` · ${preview.summary.full} over capacity` : ""} · {preview.summary.problems} need attention</p>
      <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">RSVP list preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "On the list", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="On the list" className={onboardingTable.cell}>{row.written}{row.typedId && <span className="block break-all text-xs text-muted-foreground">{row.typedId}</span>}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{rsvpStatusLabels[row.status]}</span>
            {row.message && <span className={`block text-xs ${row.checkName ? "text-destructive" : "text-muted-foreground"}`}>{row.message}</span>}</td>
        </tr>)}</tbody>
      </table></div>
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      {preview.summary.checkNames > 0 && <p role="status" className="text-sm text-destructive">{checkNamesNotice(rows.filter(row => row.checkName).map(row => row.rowNumber))}</p>}
      <Button disabled={busy || !preview.summary.ready} onClick={() => void confirm()}>Approve and add {plural(preview.summary.ready, "RSVP")}</Button>
    </>}
    {added !== null && <div role="status" className="space-y-1 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{plural(added, "RSVP")} added</p>
      <p className="text-sm text-muted-foreground">They’re on this event’s RSVP list, marked Imported, and count toward its capacity.</p>
    </div>}
  </section>
}
