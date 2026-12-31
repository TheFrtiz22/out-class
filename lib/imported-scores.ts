import type { AppTransactionClient } from "@/utils/prisma"
import type { ImportedRoundScore } from "@/lib/interview-review-summary"
import { reviewerNameKey } from "@/lib/score-sheet"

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

const LINK_AUDIT = "recruitment.scores.import-link"
/**
 * A member submits their own review of an applicant whose sheet was imported before that member joined the club. The
 * score was then kept under a written name, and nobody could be asked whether it was this person's. With the member's
 * exact full name on it, it is tied to them here, so their own review replaces it like any member's; the review screen
 * says so, and the leader can take it off and import it under another name if it was somebody else's. A name that only
 * resembles theirs, or that two members share, is left counted and pointed out there instead
 * (utils/imported-score-entries.ts). Scores imported after they joined were the leader's to answer, and stay as answered.
 *
 * Call inside the transaction that submits the review, with the application row locked: an upload holds the same row.
 * The app may add and remove these rows but not change them, so the row is put back under its own ID. It keeps its
 * written key, which marks it as tied this way.
 */
export async function linkImportedScore(tx: AppTransactionClient, scope: { clubId: string; applicationId: string; roundId: string }, member: { id: string; userId: string; joinedAt: Date }): Promise<void> {
  const { clubId, applicationId, roundId } = scope
  const before = await tx.importedScore.findMany({ where: { clubId, applicationId, roundId, reviewerMemberId: null, importedAt: { lt: member.joinedAt } } })
  if (!before.length) return
  const members = await tx.clubMember.findMany({ where: { clubId }, select: { id: true, user: { select: { studentProfile: { select: { firstName: true, lastName: true } } } } } })
  const names = new Map(members.map(m => [m.id, reviewerNameKey(`${m.user.studentProfile?.firstName ?? ""} ${m.user.studentProfile?.lastName ?? ""}`)]))
  const name = names.get(member.id)
  if (!name || [...names.values()].filter(n => n === name).length > 1) return
  for (const row of before.filter(r => reviewerNameKey(r.reviewerName) === name)) {
    // Taken off meanwhile: leave it off.
    if (!(await tx.importedScore.deleteMany({ where: { id: row.id, clubId } })).count) continue
    await tx.importedScore.create({ data: { ...row, reviewerMemberId: member.id } })
    await tx.auditLog.create({ data: { actorId: member.userId, clubId, targetId: applicationId, action: LINK_AUDIT, details: { importedScoreId: row.id, roundId, memberId: member.id } } })
  }
}
/** Tied to its member by linkImportedScore, not by the sheet or the leader's answer. */
export const linkedByName = (r: { reviewerMemberId: string | null; reviewerKey: string }) => !!r.reviewerMemberId && r.reviewerKey.startsWith("name:")
