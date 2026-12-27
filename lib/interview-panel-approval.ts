/**
 * Booked interview rooms whose interviewers wait for an owner. An interviewer only reaches a booked
 * interview once an active owner approved the room's panel (utils/interview-collaboration.ts). A
 * schedule approved by someone who isn't an owner, or a panel edited after approval, leaves booked
 * applicants in a room nobody can open yet. Wording and links for that state live here, so the
 * schedule page, the owner's notice and the interviewer's message name the same place.
 */

/** The section's own heading on the Interview schedule page (components/interviews/room-manager.tsx). */
export const INTERVIEWER_ACCESS_SECTION = "Interviewer access and question editors";
/** Where an owner approves a room's interviewers, as the product names it. */
export const INTERVIEWER_ACCESS_PATH = `Schedule › Edit schedule › “${INTERVIEWER_ACCESS_SECTION}”`;
/** URL flag that opens the section on arrival. */
export const INTERVIEWER_ACCESS_PARAM = "access";
export const INTERVIEWER_ACCESS_ANCHOR = "interviewer-access";

/** Shown to an interviewer whose only obstacle is the owner's approval of their room's panel. */
export const PANEL_WAITING_MESSAGE = "Waiting for an owner to approve this room’s interviewers.";

/** Straight to the section, on the round whose rooms wait. */
export function interviewerAccessHref(clubId: string, roundId?: string | null) {
  const query = new URLSearchParams({ section: "recruitment", tool: "interviews", interviewTab: "schedule" });
  if (roundId) query.set("roundId", roundId);
  query.set("schedule", "review"); query.set(INTERVIEWER_ACCESS_PARAM, "open");
  return `/club/${encodeURIComponent(clubId)}/workspace?${query}`;
}

type WaitingRoom = { id: string; roundId: string; isOpen: boolean; panelMemberIds: string[]; approvedPanelMemberIds?: string[]; slots: { id: string; panelScheduleVersionId?: string | null }[] };
/**
 * Open rooms with a booking, a chosen panel and no owner approval. Rooms whose interviewers are set
 * per time slot (published session panels) are approved with the schedule, not here.
 */
export function roomsWaitingForPanelApproval<R extends WaitingRoom>(rooms: R[], bookings: { roomId: string; roundId: string }[]): R[] {
  return rooms.filter(room => room.isOpen && room.panelMemberIds.length > 0 && !room.approvedPanelMemberIds?.length
    && !room.slots.some(slot => slot.panelScheduleVersionId)
    && bookings.some(booking => booking.roomId === room.id && booking.roundId === room.roundId));
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
/** The schedule page's notice. Owners get the link; everyone else is told who can act. */
export function panelsWaitingSummary(rooms: number, canApprove: boolean) {
  const subject = rooms === 1 ? "1 room’s interviewers" : `Interviewers for ${rooms} rooms`;
  return `${subject} can’t open their booked interviews until ${canApprove ? "you approve them" : "an owner approves them"}.`;
}
/** The in-app notice each owner gets when someone else's approved schedule leaves panels waiting. */
export function panelsWaitingNotification(approver: string | null, rooms: number) {
  return {
    title: "Interviewers waiting for your approval",
    body: `${approver || "A club leader"} approved an interview schedule. Interviewers for ${plural(rooms, "room")} can’t open their interviews until an owner approves them under ${INTERVIEWER_ACCESS_PATH}.`,
  };
}
/** After Approve new times: whether interviewers can open the interviews now, or what they wait for. */
export function scheduleApprovedMessage(result: { panelsApproved: boolean; panelsWaiting: number; ownersNotified: number }) {
  // Nothing waits when an owner approved, or when every row stayed in a room an owner had already approved
  // (a time moved within its room keeps its interviewers' access).
  if (result.panelsApproved || result.panelsWaiting === 0) return "Applicants were told their interview times. Interviewers can open these interviews now.";
  const told = result.ownersNotified === 0 ? "" : result.ownersNotified === 1 ? " An owner has been notified." : ` ${result.ownersNotified} owners have been notified.`;
  return `Applicants were told their interview times. An owner approves the new rooms’ panels under ${INTERVIEWER_ACCESS_PATH}; interviewers can open the interviews after that.${told}`;
}

/** Before Approve new times: what approving does about interviewers' access, as the review says it. */
export function scheduleApprovalNote(pending: { approvesPanels: boolean; leavesPanelsWaiting: boolean }) {
  if (pending.approvesPanels) return " It also approves these panels."
  if (!pending.leavesPanelsWaiting) return " Interviewers keep their access to these interviews."
  return ` New rooms’ panels then need an owner’s approval under ${INTERVIEWER_ACCESS_PATH}; owners are notified.`
}
