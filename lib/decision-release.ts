import { ActionError } from "@/lib/action-result";

/**
 * Decision release switch (docs/decision-release.md).
 *
 * Off unless the server environment sets OUTCLASS_DECISION_RELEASE_ENABLED to exactly "true".
 * While it is off, nothing publishes a final outcome (accept, reject, waitlist), creates an offer,
 * writes a decision letter or decision notice, or runs a batch release: Decide › Send, scheduling
 * a decision send, a scheduled decision send coming due, live-room Finalize and live-room notices,
 * a direct decision from the applicant page, and a platform-admin decision all refuse with
 * DECISION_RELEASE_OFF_MESSAGE. Moving one applicant between rounds from the applicant page stays
 * available.
 */
export const DECISION_RELEASE_OFF = "DECISION_RELEASE_OFF";
export const DECISION_RELEASE_OFF_MESSAGE = "Decision release is turned off for now. Nothing was sent.";
/** Statuses that are an outcome for the student (publishRecruitmentDecision bumps decisionVersion for these). */
export const FINAL_DECISION_STATUSES: readonly string[] = ["ACCEPTED", "WAITLISTED", "REJECTED"];

export function decisionReleaseEnabled(): boolean {
  return process.env.OUTCLASS_DECISION_RELEASE_ENABLED === "true";
}

export function assertDecisionReleaseEnabled(): void {
  if (!decisionReleaseEnabled()) throw new ActionError(DECISION_RELEASE_OFF_MESSAGE, DECISION_RELEASE_OFF);
}
