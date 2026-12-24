import { applicationStatusLabel } from "@/lib/application-status"

type PreviewChange = { applicationId: string; label: string; fromStatus: string; toStatus: string; fromRoundId: string | null; toRoundId: string | null }

/**
 * The finalize preview in plain words: each applicant whose status or round changes, with the status labels the
 * Applicants screen uses ("Interview → Accepted"), and the unchanged ones counted apart so they can stay collapsed.
 * Presentation only; what finalizing does still comes from the server's plan.
 */
export function finalizationPreview(changes: PreviewChange[], rounds: { roundName: string; targetRoundName?: string | null }) {
  const line = (c: PreviewChange) => {
    const status = c.fromStatus === c.toStatus ? applicationStatusLabel(c.fromStatus) : `${applicationStatusLabel(c.fromStatus)} → ${applicationStatusLabel(c.toStatus)}`
    const round = c.fromRoundId !== c.toRoundId ? ` · ${rounds.roundName} → ${rounds.targetRoundName || "next round"}` : ""
    return `${c.label}: ${status}${round}`
  }
  const isChange = (c: PreviewChange) => c.fromStatus !== c.toStatus || c.fromRoundId !== c.toRoundId
  return {
    changed: changes.filter(isChange).map(c => ({ applicationId: c.applicationId, line: line(c) })),
    unchanged: changes.filter(c => !isChange(c)).map(c => ({ applicationId: c.applicationId, line: `${c.label}: ${applicationStatusLabel(c.fromStatus)}` })),
  }
}
export function unchangedSummary(count: number) {
  return `${count} unchanged`
}
