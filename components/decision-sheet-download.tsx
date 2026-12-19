"use client"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { RoundSelect, type RoundOption } from "@/components/ui/round-select"
import { Download } from "@/components/icons"
import { clubExportHref } from "@/lib/club-exports-access"

/** The round a decision sheet download starts on: the Applicants round filter when it names one of
 * these rounds, otherwise the first round. "" only when the club has no rounds. */
export function decisionSheetRound(rounds: readonly RoundOption[], filterRoundId?: string | null) {
  return rounds.find(round => round.id === filterRoundId)?.id ?? rounds[0]?.id ?? ""
}

/** Asks which round's decision sheet to download, then downloads it (lib/decision-sheet.ts).
 * The caller offers this only with export access and the csvExport switch; the server checks both again. */
export function DecisionSheetDownload({ clubId, rounds, filterRoundId, onDone }: { clubId: string; rounds: RoundOption[]; filterRoundId?: string | null; onDone: () => void }) {
  const [roundId, setRoundId] = useState(() => decisionSheetRound(rounds, filterRoundId))
  return <>
    {rounds.length ? <RoundSelect rounds={rounds} value={roundId} onChange={setRoundId} includeAll={false} />
      : <p className="text-sm text-muted-foreground">This club has no rounds yet.</p>}
    <div className="oc-form-actions">
      <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
      <Button asChild={!!roundId} disabled={!roundId}>
        {roundId ? <a href={clubExportHref(clubId, "decision-sheet", roundId)} download onClick={onDone}><Download aria-hidden="true" />Download</a> : <span><Download aria-hidden="true" />Download</span>}
      </Button>
    </div>
  </>
}
