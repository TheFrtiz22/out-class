import { activeMemberWhere } from "@/lib/permissions";
import { graduateClubAccess, readGraduation } from "@/lib/graduate-access";
import { decideAccess } from "@/lib/product-navigation";
import "server-only"
import { z } from "zod"
import { prisma } from "@/utils/prisma"
import { verifiedViewer } from "@/utils/verified-viewer"

/**
 * Older `/vote`, `/live-voting` and `/voting/<id>/join` links (printed QR codes, short links, emails)
 * map onto voting rooms, the one voting system. Only a verified viewer (requireAuth's account rules)
 * who is an ACTIVE member of the session's operational club gets a session URL: a live room opens the
 * room, and a retired board (LEGACY) session opens its read-only history. Both pages still enforce
 * roles. Everyone else gets null and the same generic page, so the link reveals nothing about whether
 * or where a session exists.
 */
export async function liveRoomHrefForLegacyLink(sessionId: string | undefined | null) {
  if (!z.string().uuid().safeParse(sessionId).success) return null
  try {
    const viewer = await verifiedViewer()
    if (viewer.state !== "VERIFIED") return null
    const session = await prisma.votingSession.findFirst({
      where: { id: sessionId!, club: { suspendedAt: null, members: { some: { userId: viewer.userId, ...activeMemberWhere } } } },
      select: { clubId: true, mode: true },
    })
    if (!session) return null
    const id = encodeURIComponent(sessionId!), clubId = encodeURIComponent(session.clubId)
    return session.mode === "LIVE" ? `/voting/rooms/${id}?clubId=${clubId}` : `/voting/rooms/${id}/history?clubId=${clubId}`
  } catch {
    // A degraded lookup keeps the generic page and its own error handling.
    return null
  }
}

/**
 * For the generic "Voting has moved" page: whether the viewer is signed in, and the clubs whose Voting room
 * they may open (active, unsuspended, and the Voting room's own `decideAccess().canVote`). Nothing about any session.
 */
export async function votingRoomsForViewer(): Promise<{ signedIn: boolean; clubs: { id: string; name: string }[] }> {
  try {
    const viewer = await verifiedViewer()
    if (viewer.state !== "VERIFIED") return { signedIn: viewer.state === "SKIPPED", clubs: [] }
    const members = await prisma.clubMember.findMany({
      where: { userId: viewer.userId, ...activeMemberWhere, club: { suspendedAt: null } },
      select: { userId: true, clubId: true, status: true, alumniSince: true, isOwner: true, permissions: true, club: { select: { name: true } } },
      orderBy: { club: { name: "asc" } },
    })
    // The same gate as the Voting room itself (Decide → Voting room), so every link offered opens.
    // A graduate kept as owner is hand-over only (lib/graduate-access.ts): no Voting room link.
    const graduation = members.length ? readGraduation(prisma)(viewer.userId) : null
    const marked = await Promise.all(members.map(m => graduateClubAccess(prisma, m, () => graduation!)))
    return { signedIn: true, clubs: marked.filter(m => decideAccess(m).canVote).map(m => ({ id: m.clubId, name: m.club.name })) }
  } catch {
    return { signedIn: false, clubs: [] }
  }
}
