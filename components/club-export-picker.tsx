"use client"
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Download, Table2 } from "@/components/icons"
import { clubExportFilter, clubExportHref, clubExportLabels, clubWorkbookHref, type ClubExportKind } from "@/lib/club-exports-access"

/** Pick several exports at once: one Excel workbook (one tab each, counts as one export) or one CSV per pick.
 * Only kinds the leader may export are passed in; the server checks every one again. */
export function ClubExportPicker({ clubId, kinds, roundId }: { clubId: string; kinds: readonly ClubExportKind[]; roundId?: string | null }) {
  const [chosen, setChosen] = useState<ClubExportKind[]>(() => [...kinds])
  const [status, setStatus] = useState("")
  const starting = useRef(false)
  const picked = kinds.filter(kind => chosen.includes(kind))
  const toggle = (kind: ClubExportKind, on: boolean) => setChosen(list => on ? [...new Set([...list, kind])] : list.filter(k => k !== kind))

  function start(href: string) {
    const link = document.createElement("a")
    link.href = href; link.download = ""; link.rel = "noopener"
    document.body.append(link); link.click(); link.remove()
  }
  async function separate() {
    if (starting.current || !picked.length) return
    starting.current = true
    try {
      // Spaced out so the browser keeps every download; it may ask once to allow several files.
      for (const [index, kind] of picked.entries()) {
        setStatus(`Starting ${index + 1} of ${picked.length}…`)
        start(clubExportHref(clubId, kind, clubExportFilter[kind] === "roundId" ? roundId : null))
        await new Promise(resolve => setTimeout(resolve, 600))
      }
      setStatus(`Started ${picked.length} download${picked.length === 1 ? "" : "s"}.`)
    } finally { starting.current = false }
  }

  return <div className="oc-workspace-stack">
    <fieldset className="grid gap-2">
      <legend className="sr-only">Exports to include</legend>
      {kinds.map(kind => <label key={kind} className="flex items-center gap-2 text-sm">
        <Checkbox checked={chosen.includes(kind)} onCheckedChange={value => toggle(kind, value === true)} />
        <span>{clubExportLabels[kind]}{roundId && clubExportFilter[kind] === "roundId" ? <span className="text-muted-foreground"> · this round</span> : null}</span>
      </label>)}
    </fieldset>
    <div className="oc-form-actions">
      <Button asChild={picked.length > 0} disabled={!picked.length}>
        {picked.length ? <a href={clubWorkbookHref(clubId, picked, roundId)} download onClick={() => setStatus("Started the workbook download.")}><Table2 aria-hidden="true" />Download one Excel workbook</a> : <span><Table2 aria-hidden="true" />Download one Excel workbook</span>}
      </Button>
      <Button type="button" variant="outline" disabled={!picked.length} onClick={() => void separate()}><Download aria-hidden="true" />Download separate CSVs</Button>
    </div>
    <p className="text-xs text-muted-foreground">The workbook counts as one export; separate CSVs count one each (10 every 10 minutes).</p>
    <p role="status" aria-live="polite" className="sr-only">{status}</p>
  </div>
}
