/** Interviewer replies for a round, from the availability overview's members. */
export type AvailabilityProgress = { submitted: number; waiting: number }
export function availabilityProgress(members: { response: string }[]): AvailabilityProgress {
  return { submitted: members.filter(m => m.response === "SUBMITTED").length, waiting: members.filter(m => m.response === "NOT_REQUESTED" || m.response === "AWAITING").length }
}
/**
 * The Availability step is done once at least one interviewer has shared availability for the round. Until the
 * replies have loaded (or where they can't be read, as in Demo), it falls back to "the round has times".
 */
export function availabilityStepDone(progress: AvailabilityProgress | null, upcomingTimes: number) {
  return progress ? progress.submitted > 0 : upcomingTimes > 0
}
export function availabilityWaitingLine(progress: AvailabilityProgress | null) {
  if (!progress?.waiting) return ""
  return `Waiting on ${progress.waiting} ${progress.waiting === 1 ? "interviewer" : "interviewers"} to share availability.`
}
