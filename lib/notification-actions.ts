/** Event-key prefixes of interview setup notices, shared by the actions that send them and the inbox. */
export const panelApprovalRequestPrefix = "interview-panel-approval:"
export const panelApprovedPrefix = "interview-panel-approved:"
export const availabilityRequestNoticePrefix = "availability-request:"

/**
 * The inbox button for a durable notification: what pressing it does. Interview setup notices name their own
 * step ("Approve interviewers", "Share availability"); the rest keep the labels they had.
 */
export function notificationAction(item: { type: string; href: string; eventKey?: string | null }) {
  const key = item.eventKey ?? ""
  if (key.startsWith("interview-assignment:")) return "Open interview room"
  if (key.startsWith(panelApprovalRequestPrefix)) return "Approve interviewers"
  if (key.startsWith(panelApprovedPrefix)) return "Publish schedule"
  if (key.startsWith(availabilityRequestNoticePrefix)) return "Share availability"
  if (item.href.startsWith("/settings/interviews")) return "View my schedule"
  if (item.href.startsWith("/interviews/book")) return key.includes(":confirmed:") ? "View interview" : "Book interview"
  if (item.type === "DECISION") return "View Decision"
  if (item.type === "OFFER_RESPONSE") return "View response"
  if (item.type === "MESSAGE") return "Open conversation"
  if (item.type === "TASK") return "View task"
  if (item.type === "APPLICATION" || item.type === "INTERVIEW") return "View application"
  if (item.type === "INVITATION") return "Review invitation"
  return undefined
}
