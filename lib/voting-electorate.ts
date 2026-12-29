import type { MembershipAccessRole } from "@prisma/client"
import { membershipRoleLabels } from "@/lib/copy/terms"
import { hasPermission, type ClubAccess, type ClubPermission } from "@/lib/permissions"

/** Roles whose default template includes voting for new clubs, and that "Let leaders vote" turns it on for. */
export const leaderVotingRoles = ["RECRUITING_ADMIN", "INTERVIEWER"] as const satisfies readonly MembershipAccessRole[]

type Member = ClubAccess & { accessRole?: string | null }
export type VoterReason = "VOTING_OFF" | "NO_REVIEW" | "NO_NAMES"
export type VoterRow = { role: MembershipAccessRole; label: string; count: number; canVote: boolean; reason?: VoterReason }

const order: MembershipAccessRole[] = ["OWNER", "ADMIN", "RECRUITING_ADMIN", "INTERVIEWER", "MEMBER"]
const roleOf = (m: Member): MembershipAccessRole => m.isOwner ? "OWNER" : (order.includes(m.accessRole as MembershipAccessRole) ? m.accessRole as MembershipAccessRole : "MEMBER")

/** Why a current member can't join a voting room, in the same order the server checks. */
export function voterReason(m: Member, anonymous: boolean): VoterReason | null {
  const can = (p: ClubPermission) => hasPermission(m, p)
  if (!can("applications.review")) return "NO_REVIEW"
  if (!can("decisions.vote")) return "VOTING_OFF"
  if (!anonymous && !can("applicants.identify")) return "NO_NAMES"
  return null
}

/**
 * Who can vote, by role, as counts only (setup keeps no voter list). Pass current, non-alumni members; the rule
 * matches joinable voters: review access, voting access, and names access unless the round is anonymous.
 */
export function voterBreakdown(members: readonly Member[], anonymous: boolean): VoterRow[] {
  const rows = new Map<string, VoterRow>()
  for (const m of members) {
    const role = roleOf(m), reason = voterReason(m, anonymous), key = `${role}:${reason ?? ""}`
    const row = rows.get(key) ?? { role, label: membershipRoleLabels[role], count: 0, canVote: !reason, ...(reason ? { reason } : {}) }
    row.count++
    rows.set(key, row)
  }
  return [...rows.values()].sort((a, b) => Number(b.canVote) - Number(a.canVote) || order.indexOf(a.role) - order.indexOf(b.role))
}

/** Current Recruiting Lead and Interviewer members who can't vote yet. */
export function leadersWithoutVoting(members: readonly Member[]) {
  return members.filter(m => !m.isOwner && (leaderVotingRoles as readonly string[]).includes(m.accessRole ?? "") && !(m.permissions ?? []).includes("decisions.vote")).length
}

export function voterRowLine(row: VoterRow) {
  const people = row.count === 1 ? `1 ${row.label}` : `${row.count} ${plural(row.label)}`
  if (row.canVote) return `${people} can vote.`
  const why = row.reason === "NO_REVIEW" ? "this role doesn’t review applications" : row.reason === "NO_NAMES" ? "this round shows applicant names, and this role can’t see them" : "voting is off for this role"
  return `${people} can’t vote: ${why}.`
}
function plural(label: string) { return label.endsWith("s") ? label : `${label}s` }
