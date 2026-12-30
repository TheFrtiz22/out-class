"use client"
import { useEffect, useRef, useState } from "react"
import { getImportedScores } from "@/lib/workspace-api"
import { removeImportedScore as removeAction } from "@/actions/score-import"
import { unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { formatScore } from "@/lib/interview-review-summary"
import type { InterviewScope } from "@/lib/interview-access"
import type { ImportedScoreEntry } from "@/utils/imported-score-entries"
import { Button } from "@/components/ui/button"
import { LoadingState } from "@/components/ui/loading-state"

const removeImportedScore = unwrapped(removeAction)

/** Imported scores (actions/score-import.ts), each labelled with where it came from; notes only when sent. */
export function ImportedScoreList({ entries, canRemove, removing, onRemove, showRound = false }: { entries: readonly ImportedScoreEntry[]; canRemove: boolean; removing: string | null; onRemove: (id: string) => void; showRound?: boolean }) {
  return <ul className="divide-y" aria-label="Imported scores">{entries.map(r => <li key={r.id} className="flex min-w-0 items-start justify-between gap-3 py-2">
    <div className="min-w-0 break-words text-sm">
      <p><span className="font-medium">{formatScore(r.score)} / 10</span> · {r.reviewer}{!r.matched && <span className="text-xs text-muted-foreground"> (as written)</span>}</p>
      <p className="text-xs text-muted-foreground">{showRound ? `${r.roundName} · ` : ""}Imported{r.scale !== 10 ? ` · ${formatScore(r.originalScore)} of ${r.scale} on the sheet` : ""}</p>
      {r.superseded && <p className="text-xs text-muted-foreground">Not counted: this member reviewed them in OutClass.{r.byName && canRemove && " They joined after this import and were matched by name. If someone else gave this score, remove it and import it with their name written differently."}</p>}
      {r.mayBe && <p className="text-xs text-warning">{r.mayBe} joined after this import and also reviewed them.{canRemove && " If this is their score, remove it so they count once."}</p>}
      {[["Final thoughts", r.finalThoughts], ["Applicant’s questions", r.applicantQuestions], ["Notes", r.notes]].filter(([, text]) => text).map(([label, text]) => <p key={label} className="mt-1 whitespace-pre-wrap text-xs"><span className="font-medium">{label}:</span> {text}</p>)}
    </div>
    {canRemove && <Button type="button" variant="ghost" size="sm" disabled={!!removing} onClick={() => onRemove(r.id)}>{removing === r.id ? "Removing…" : "Remove"}<span className="sr-only"> imported score from {r.reviewer}</span></Button>}
  </li>)}</ul>
}

/** The review screen's section: every imported score on this applicant, whether or not a member also reviewed them. */
export function ImportedScores({ scope, onRemoved }: { scope: InterviewScope; onRemoved: () => void }) {
  const { clubId, applicationId, roundId } = scope
  const [value, setValue] = useState<Awaited<ReturnType<typeof getImportedScores>> | null>(null), [failed, setFailed] = useState(false), [retry, setRetry] = useState(0)
  const [removing, setRemoving] = useState<string | null>(null), [error, setError] = useState("")
  const working = useRef(false)
  useEffect(() => {
    let current = true
    setFailed(false)
    void getImportedScores({ clubId, applicationId, roundId }).then(v => { if (current) setValue(v) }).catch(() => { if (current) { setValue(null); setFailed(true) } })
    return () => { current = false }
  }, [clubId, applicationId, roundId, retry])
  async function remove(id: string) {
    if (working.current) return
    working.current = true; setRemoving(id); setError("")
    try { await removeImportedScore({ clubId, importedScoreId: id }); setRetry(v => v + 1); onRemoved() }
    catch (e) { setError(userMessage(e, "Couldn't remove that score. Try again.")) }
    finally { working.current = false; setRemoving(null) }
  }
  if (failed) return <p role="alert" className="text-sm">Imported scores unavailable under current access. <Button type="button" variant="ghost" size="sm" onClick={() => setRetry(v => v + 1)}>Retry</Button></p>
  if (!value) return <LoadingState label="Loading imported scores…" layout="inline" />
  if (!value.entries.length) return <p className="text-sm text-muted-foreground">No imported scores.</p>
  return <>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <ImportedScoreList entries={value.entries} canRemove={value.canRemove} removing={removing} onRemove={id => void remove(id)} showRound /></>
}
