import { isInterviewRecruitmentRound } from "@/lib/recruitment-lifecycle"
import { UserFacingError } from "@/lib/action-result"

/**
 * Staged decisions: Advance / Hold / Reject (and Waitlist / Accept / a specific round from the board) are
 * recorded during review and change nothing the applicant can see. Decide › Send applies them: the status,
 * round, offer, letter and notification change only then. Pure rules shared by the server, Demo and the UI.
 *
 * Mapping (statuses: SUBMITTED, IN_REVIEW, INTERVIEWING, WAITLISTED, ACCEPTED, REJECTED):
 *   Advance  → the next active round by order. Into an interview round the status becomes INTERVIEWING (the
 *              applicant is invited and can book once the schedule is published); otherwise IN_REVIEW.
 *              In the last round, or from the waitlist: ACCEPTED.
 *   Hold     → IN_REVIEW, same round (nothing is published).
 *   Reject   → REJECTED.   Waitlist → WAITLISTED.   Accept → ACCEPTED.
 * Final decisions (ACCEPTED, REJECTED) are never staged again: they are corrected through the applicant menu.
 */
export const stagedOutcomes = ["ADVANCE", "HOLD", "REJECT", "WAITLIST", "ACCEPT", "ROUND"] as const
export type StagedOutcome = typeof stagedOutcomes[number]
export type DecisionStatus = "SUBMITTED" | "IN_REVIEW" | "INTERVIEWING" | "WAITLISTED" | "ACCEPTED" | "REJECTED" | "DRAFTING"
export type StagedTarget = { targetStatus: "IN_REVIEW" | "INTERVIEWING" | "WAITLISTED" | "ACCEPTED" | "REJECTED"; targetRoundId: string | null }
export type StageRound = { id: string; name: string; order: number; type: string }

export type StagedDecisionView = {
  id: string; applicationId: string; outcome: StagedOutcome
  targetStatus: StagedTarget["targetStatus"]; targetRoundId: string | null
  expectedStatus: DecisionStatus; expectedRoundId: string
  /** The applicant's status or round changed after this was saved (`stagedIsStale` at read time): Send skips it. */
  stale: boolean
  stagedBy: string; stagedByMe: boolean; createdAt: string
  /** Display only: the applicant (anonymized in anonymous-review rounds) and round names at read time. */
  applicant: string; roundName: string; targetRoundName: string | null
  /** The applicant's phone (E.164), only on a decision that accepts an identified applicant: for the offer call. */
  phone?: string | null
}

export const pendingDecisionStatuses: readonly DecisionStatus[] = ["SUBMITTED", "IN_REVIEW", "INTERVIEWING"]
export const isPendingDecision = (status: string) => (pendingDecisionStatuses as readonly string[]).includes(status)

/** Statuses that may receive a staged decision at all. */
export function canStage(status: string) {
  return isPendingDecision(status) || status === "WAITLISTED"
}

/**
 * What a reviewer can still do about a decision that has been sent, naming only actions that exist:
 * a rejection can be reconsidered, and a pending membership offer can be rescinded (both in the review's ⋯ menu).
 * `where` is the surface asking: the review dialog has the menu; the board sends people to the applicant.
 */
export function sentDecisionHint(status: string, where: "review" | "board", offerPending = false) {
  const sent = "The decision has been sent."
  if (status === "REJECTED") return where === "review" ? `${sent} To revisit it, choose Reconsider application in ⋯.` : `${sent} Open the applicant to reconsider it.`
  if (status === "ACCEPTED" && offerPending && where === "review") return `${sent} The pending offer can be rescinded from ⋯.`
  return sent
}

/** Resolve an outcome into the status and round it will apply on send. Throws a reader-facing reason. */
export function resolveStagedTarget(app: { status: string; roundId: string }, roundsInput: readonly StageRound[], outcome: StagedOutcome, roundId?: string | null): StagedTarget {
  if (!canStage(app.status)) throw new UserFacingError("Final decisions can't be staged. Use the applicant menu to correct them.")
  const rounds = [...roundsInput].sort((a, b) => a.order - b.order)
  const current = rounds.find(round => round.id === app.roundId)
  const moveTo = (target: StageRound): StagedTarget => {
    if (app.status === "WAITLISTED") throw new UserFacingError("Waitlisted applicants can be accepted or rejected, not moved between rounds.")
    // Entering an interview round is the interview invitation: booking requires INTERVIEWING.
    return { targetStatus: isInterviewRecruitmentRound(target.type) ? "INTERVIEWING" : "IN_REVIEW", targetRoundId: target.id }
  }
  switch (outcome) {
    case "ADVANCE": {
      if (app.status === "WAITLISTED") return { targetStatus: "ACCEPTED", targetRoundId: null }
      const next = current ? rounds.find(round => round.order > current.order) : undefined
      return next ? moveTo(next) : { targetStatus: "ACCEPTED", targetRoundId: null }
    }
    case "ROUND": {
      const target = rounds.find(round => round.id === roundId)
      if (!target || target.id === app.roundId) throw new UserFacingError("Choose another active round.")
      return moveTo(target)
    }
    case "HOLD":
      if (app.status === "WAITLISTED") throw new UserFacingError("This applicant is already on hold (waitlisted).")
      return { targetStatus: "IN_REVIEW", targetRoundId: null }
    case "REJECT": return { targetStatus: "REJECTED", targetRoundId: null }
    case "WAITLIST":
      if (app.status === "WAITLISTED") throw new UserFacingError("This applicant is already waitlisted.")
      return { targetStatus: "WAITLISTED", targetRoundId: null }
    case "ACCEPT": return { targetStatus: "ACCEPTED", targetRoundId: null }
  }
}

/** What Advance will do for this applicant, for button labels and hints. */
export function advanceLabel(app: { status: string; roundId: string }, rounds: readonly StageRound[]) {
  try {
    const target = resolveStagedTarget(app, rounds, "ADVANCE")
    return target.targetRoundId ? `Advance to ${rounds.find(round => round.id === target.targetRoundId)?.name ?? "next round"}` : "Advance to Accepted"
  } catch { return "Advance" }
}

/** Short description of a staged decision: "Advance to Interview", "Move to Round 1", "Reject", "Hold". */
export function stagedLabel(staged: Pick<StagedDecisionView, "outcome" | "targetStatus" | "targetRoundId"> & { targetRoundName?: string | null }, rounds: readonly { id: string; name: string }[]) {
  // A chosen round can be an earlier one, so only Advance says "Advance".
  if (staged.targetRoundId) return `${staged.outcome === "ROUND" ? "Move" : "Advance"} to ${rounds.find(round => round.id === staged.targetRoundId)?.name ?? staged.targetRoundName ?? "another round"}`
  switch (staged.targetStatus) {
    case "ACCEPTED": return staged.outcome === "ADVANCE" ? "Advance to Accepted" : "Accept"
    case "REJECTED": return "Reject"
    case "WAITLISTED": return "Waitlist"
    default: return "Hold"
  }
}

/**
 * A staged decision applies only to the state it was made against. The one staleness rule: sending skips on it,
 * and every list (Applicants, Decide › Send) labels and counts by it, so what is offered is what will go.
 */
export function stagedIsStale(staged: { expectedStatus: string; expectedRoundId: string }, app: { status: string; roundId: string }) {
  return staged.expectedStatus !== app.status || staged.expectedRoundId !== app.roundId
}

/** Saved decisions of a round (every round without one) that Send will apply: the out-of-date ones are left out. */
export function stagedToSend<T extends { expectedRoundId: string; stale: boolean }>(rows: Iterable<T>, roundId?: string | null) {
  return [...rows].filter(row => (!roundId || row.expectedRoundId === roundId) && !row.stale)
}
