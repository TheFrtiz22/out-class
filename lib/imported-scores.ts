import type { AppTransactionClient } from "@/utils/prisma"
import type { ImportedRoundScore } from "@/lib/interview-review-summary"

/**
 * Imported reviewer scores and interview results (actions/score-import.ts) for the places that average a
 * round's scores. Every caller passes these to submittedScoreSummary as its third argument, under the same
 * visibility check it already applies to other reviewers' scores, so an imported score is seen exactly
 * where a member's submitted score would be, and nowhere else. Scoped to the club and its rounds.
 * `reviewerMemberId` lets the average leave out an imported score once that member reviews in OutClass; it
 * stays on the server.
 */
export type ImportedScoreRow = ImportedRoundScore & { applicationId: string; roundId: string }

export async function importedScoresByPair(tx: AppTransactionClient, clubId: string, applicationIds: readonly string[], roundIds: readonly string[]): Promise<Map<string, ImportedScoreRow[]>> {
  const byPair = new Map<string, ImportedScoreRow[]>()
  if (!applicationIds.length || !roundIds.length) return byPair
  const rows = await tx.importedScore.findMany({
    where: { clubId, applicationId: { in: [...new Set(applicationIds)] }, roundId: { in: [...new Set(roundIds)] }, application: { clubId }, round: { clubId } },
    select: { id: true, applicationId: true, roundId: true, score: true, reviewerMemberId: true },
    orderBy: [{ importedAt: "asc" }, { id: "asc" }],
  })
  for (const r of rows) {
    const key = importedPairKey(r.applicationId, r.roundId)
    byPair.set(key, [...(byPair.get(key) ?? []), r])
  }
  return byPair
}
export const importedPairKey = (applicationId: string, roundId: string) => `${applicationId}:${roundId}`
