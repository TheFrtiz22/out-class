import { ActionError } from "@/lib/action-result";

/**
 * Decision release switch (docs/decision-release.md).
 *
 * On unless the server environment sets OUTCLASS_DECISION_RELEASE_ENABLED to "false" (also "0", "off"
 * or "no", in any case, spaces ignored), so an unset or mistyped value never blocks release by surprise
 * and turning it off is one value. While it is off, nothing publishes a final outcome (accept, reject, waitlist), creates an offer,
 * writes a decision letter or decision notice, or runs a batch release: Decide › Send, scheduling
 * a decision send, a scheduled decision send coming due, live-room Send (Finalize only stages outcomes),
 * a direct decision from the applicant page, and a platform-admin decision all refuse with
 * DECISION_RELEASE_OFF_MESSAGE. Moving one applicant between rounds from the applicant page stays
 * available.
 */
export const DECISION_RELEASE_OFF = "DECISION_RELEASE_OFF";
export const DECISION_RELEASE_OFF_MESSAGE = "Decision release is turned off for now. Nothing was sent.";
/** Statuses that are an outcome for the student (publishRecruitmentDecision bumps decisionVersion for these). */
export const FINAL_DECISION_STATUSES: readonly string[] = ["ACCEPTED", "WAITLISTED", "REJECTED"];

const OFF_VALUES = new Set(["false", "0", "off", "no"]);
export function decisionReleaseEnabled(): boolean {
  return !OFF_VALUES.has((process.env.OUTCLASS_DECISION_RELEASE_ENABLED ?? "").trim().toLowerCase());
}

export function assertDecisionReleaseEnabled(): void {
  if (!decisionReleaseEnabled()) throw new ActionError(DECISION_RELEASE_OFF_MESSAGE, DECISION_RELEASE_OFF);
}
