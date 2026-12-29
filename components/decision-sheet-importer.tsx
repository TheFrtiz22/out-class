"use client"
import { useRef, useState } from "react"
import Link from "next/link"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewDecisionSheet as previewAction, confirmDecisionSheet as confirmAction } from "@/actions/decision-sheet"
import { DECISION_SHEET_MAX_BYTES, decisionSheetOutcomeWords, decisionSheetPreviewList, parseDecisionSheet, type DecisionSheetPreviewRow, type DecisionSheetRowStatus } from "@/lib/decision-sheet"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

const previewDecisionSheet = unwrapped(previewAction), confirmDecisionSheet = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewDecisionSheet>>
type Result = Awaited<ReturnType<typeof confirmDecisionSheet>>
const statusLabels: Record<DecisionSheetRowStatus, string> = {
  READY: "Ready", SKIPPED: "Left blank", INVALID: "Needs a fix", NOT_FOUND: "Not found", DUPLICATE: "Listed twice",
  CHANGED: "Changed", FINAL: "Already decided", NOT_ALLOWED: "Not allowed",
}
const PAGE = 50

/** Rows that need a fix, then the ready rows; rows left blank are one line under the list. */
export function DecisionSheetPreviewList({ rows: all, page, onPage }: { rows: readonly DecisionSheetPreviewRow[]; page: number; onPage: (page: number) => void }) {
  const { rows, blank } = decisionSheetPreviewList(all)
  const pages = Math.ceil(rows.length / PAGE)
  return <>
    <div className="min-w-0 overflow-hidden rounded-xl border">
      {rows.length > 0 && <table className={onboardingTable.table}>
        <caption className="sr-only">Decision sheet preview: rows that need a fix first, then rows ready to stage</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Decision", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="Applicant" className={`${onboardingTable.cell} sm:min-w-36`}>{row.applicant}</td>
          <td data-label="Decision" className={onboardingTable.cell}>{row.decision || "—"}{row.note && <span className="block text-xs text-muted-foreground">Note: {row.note}</span>}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{statusLabels[row.status]}</span>
            {row.message && <span className="block text-xs text-muted-foreground">{row.message}</span>}
            {row.warnings.map(w => <span key={w} className="block text-xs text-muted-foreground">{w}</span>)}</td>
        </tr>)}</tbody>
      </table>}
      {blank > 0 && <p data-blank-rows className={`p-3 text-sm text-muted-foreground${rows.length ? " border-t" : ""}`}>{blank} left blank</p>}
    </div>
    {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => onPage(page - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => onPage(page + 1)}>Next</Button></div>}
  </>
}

/** Upload → preview → stage. Staging changes nothing applicants see; the leader sends from Decide.
 * Nothing here is ever unsaved: the sheet stays on the leader's computer and staging is saved when it
 * succeeds, so closing never asks to confirm. Closing is held only while a check or staging is running. */
export function DecisionSheetImporter({ clubId, decideHref, decideLabel = "Go to Decide", onImported }: { clubId: string; decideHref: string; decideLabel?: string; onImported?: () => Promise<void> | void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false)
  const upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setResult(null); setPage(0)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > DECISION_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const csv = await file.text()
      // Immediate feedback on the columns; the server reads the file again on its own.
      try { parseDecisionSheet(csv) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewDecisionSheet({ clubId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || result) return
    working.current = true; setBusy(true); setError("")
    try {
      setResult(await confirmDecisionSheet({ clubId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey }))
      try { await onImported?.() } catch { /* the staged list refreshes on its next read */ }
    } catch (e) {
      const message = userMessage(e, "Couldn't stage the decisions. Try again.")
      // A changed applicant invalidates the preview: show the current one, keeping the reason.
      working.current = false
      if (upload.current) await load(upload.current.file)
      setError(message)
    }
    finally { working.current = false; setBusy(false) }
  }

  return <section className="space-y-4" aria-label="Upload decision sheet" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {!result && <>
      <p className="text-sm text-muted-foreground">Fill in the Outcome column of the downloaded sheet ({decisionSheetOutcomeWords}) and upload it here. You’ll see every row before anything is staged.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the filled-in sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Staging decisions…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && !result && <>
      <p role="status" className="text-sm">{preview.summary.ready} ready to stage · {preview.summary.skipped} left blank · {preview.summary.problems} need attention{preview.summary.notes ? ` · ${preview.summary.notes} with a note` : ""}</p>
      {preview.alreadyImportedAt && <p className="text-sm text-muted-foreground">This file was already uploaded on {new Date(preview.alreadyImportedAt).toLocaleString()}. Uploading it again stages the same decisions again.</p>}
      <DecisionSheetPreviewList rows={preview.rows} page={page} onPage={setPage} />
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy || !preview.summary.ready} onClick={() => void confirm()}>Stage {preview.summary.ready} decision{preview.summary.ready === 1 ? "" : "s"}</Button>
        {preview.summary.problems > 0 && <span className="text-sm text-muted-foreground">Rows that need attention are left out. Fix them and upload again any time.</span>}
      </div>
    </>}
    {result && <div role="status" className="space-y-3 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{result.staged} decision{result.staged === 1 ? "" : "s"} staged{result.notes ? ` · ${result.notes} note${result.notes === 1 ? "" : "s"} saved` : ""}</p>
      <p className="text-sm text-muted-foreground">Nothing has been sent. Review them in Decide, then send.</p>
      <Button asChild><Link href={decideHref}>{decideLabel}</Link></Button>
    </div>}
  </section>
}
