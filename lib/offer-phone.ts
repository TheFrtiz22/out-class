import { hasPermission, type ClubAccess } from "@/lib/permissions"
import { decisionEventKey } from "@/lib/decide"
import { validPhone } from "@/lib/phone"
import type { AppTransactionClient } from "@/utils/prisma"

/**
 * The one rule for showing an applicant's phone number to a club (offer calls). It matches the privacy policy:
 * only a club that has accepted the applicant, only the members who manage its decisions. Accepted means the
 * acceptance was sent: the current decision version has its delivery notice (lib/decide.ts decisionEventKey) and
 * the club has not withdrawn its offer. A declined or expired offer keeps the number: the club did accept them. Shared by the applicant drawer and the Decisions export; saved decisions carry no number.
 */
export type OfferPhoneApplication = { id: string; status: string; decisionVersion: number; studentId: string; recruitmentOffer: { status: string } | null }
type Viewer = ClubAccess & { userId: string }

/** Everything but the send: an identified, accepted applicant whose offer the club has not withdrawn, and a current decision manager who may see them. */
export function offerPhoneEligible(app: OfferPhoneApplication, member: Viewer, view: { identified: boolean; recused: boolean }) {
  return view.identified && !view.recused && app.status === "ACCEPTED" && app.studentId !== member.userId
    && !!app.recruitmentOffer && app.recruitmentOffer.status !== "REVOKED"
    && hasPermission(member, "decisions.manage") && hasPermission(member, "applicants.identify")
}

export function releasedOfferPhone(app: OfferPhoneApplication, phone: string | null | undefined, member: Viewer, view: { identified: boolean; recused: boolean; sent: boolean }) {
  return view.sent && offerPhoneEligible(app, member, view) && validPhone(phone) ? phone : null
}

/** Applications whose current decision was sent, read in the caller's transaction. No query for an empty list. */
export async function sentDecisionIds(tx: Pick<AppTransactionClient, "userNotification">, clubId: string, apps: readonly OfferPhoneApplication[]) {
  if (!apps.length) return new Set<string>()
  const notices = await tx.userNotification.findMany({ where: { clubId, userId: { in: apps.map(app => app.studentId) }, eventKey: { in: apps.map(decisionEventKey) } }, select: { eventKey: true } })
  const keys = new Set(notices.map(notice => notice.eventKey))
  return new Set(apps.filter(app => keys.has(decisionEventKey(app))).map(app => app.id))
}
