import { cache } from "react"
import { cookies, headers } from "next/headers"
import { prisma, type AppTransactionClient } from "@/utils/prisma"
import { getSessionUser } from "@/utils/auth"
import { platformViewSession } from "@/utils/platform-view-as"
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as"
import { mobileRequest } from "@/utils/mobile-request"
import { DEFAULT_SCHOOL, schoolKeyFromHost, type SchoolScope } from "@/lib/school-host"

const schoolFields = { id: true, key: true } as const
/** A client that can read an account's school: the shared client, or an open transaction. */
type SchoolReader = Pick<AppTransactionClient, "user" | "schoolIdentifierType" | "school">

/**
 * The school a signed-in account belongs to: its verified SchoolIdentity (utils/school-identity.ts),
 * else the active school whose identifier type claims the account's email domain. Null when neither.
 */
async function schoolForUser(userId: string, db: SchoolReader = prisma): Promise<SchoolScope | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      schoolIdentities: {
        where: { verifiedAt: { not: null }, school: { active: true } },
        select: { school: { select: schoolFields } },
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
  })
  if (!user) return null
  const verified = user.schoolIdentities[0]?.school
  if (verified) return verified
  const domain = user.email.split("@")[1]?.trim().toLowerCase()
  if (!domain) return null
  const type = await db.schoolIdentifierType.findFirst({
    where: { emailDomain: domain, school: { active: true } },
    select: { school: { select: schoolFields } },
    orderBy: { schoolId: "asc" },
  })
  return type?.school ?? null
}

/**
 * The school of an account already authenticated by the caller (requireAuth's user): the same answer
 * resolveViewerSchool gives, without validating the session a second time. Writes use this; a write
 * that already holds a transaction passes it as `db`, so the lookup does not wait for a second connection.
 */
export async function resolveAccountSchool(userId: string, db: SchoolReader = prisma): Promise<SchoolScope> {
  return (await schoolForUser(userId, db)) ?? noSchoolScope(db)
}

/**
 * A signed-in account with no school: an id no Club row can carry (like an inactive school's host),
 * so the host cannot choose a school for the account. The host still names the page.
 */
async function noSchoolScope(db: Pick<AppTransactionClient, "school"> = prisma): Promise<SchoolScope> {
  const host = await resolveHostSchool(db)
  return { id: "inactive:no-school", key: host.key, name: host.name }
}

/** The effective account: a valid support session's target, otherwise the verified session user.
 * An invalid or expired view-as cookie falls back to the signed-in account, never to the host. */
async function viewerUserId(): Promise<string | null> {
  // The native app's bearer session never consults cookies (utils/mobile-request.ts; getSessionUser verifies the bearer).
  if (!mobileRequest() && (await cookies()).has(PLATFORM_VIEW_COOKIE)) {
    const target = (await platformViewSession().catch(() => null))?.targetUserId
    if (target) return target
  }
  return (await getSessionUser()).data.user?.id ?? null
}

/**
 * The one school whose public clubs and events this request may list. In order:
 * 1. the signed-in account's school (identity-bound, so a host cannot widen it); a signed-in
 *    account without one lists nothing, whatever the host;
 * 2. signed out, the school a `<key>.out-class.net` host names; an inactive school's host lists nothing;
 * 3. signed out, the launch school (main domain, previews).
 * Public directory, Explore, search, club pages, campus events and the sitemap all read through
 * this, so a second school never sees the first school's clubs or events.
 */
export const resolveViewerSchool = cache(async (): Promise<SchoolScope> => {
  const userId = await viewerUserId()
  if (userId) return (await schoolForUser(userId)) ?? noSchoolScope()
  return resolveHostSchool()
})

/**
 * The clubs the viewer has blocked (actions/club-blocks.ts), left out of every list they browse: the
 * directory, saved clubs, search and the event board. Applied after any cache shared between viewers.
 * Signed-out viewers have none.
 */
export const viewerBlockedClubIds = cache(async (): Promise<string[]> => {
  const userId = await viewerUserId()
  if (!userId) return []
  return (await prisma.clubBlock.findMany({ where: { userId }, select: { clubId: true } })).map(row => row.clubId)
})

/**
 * The host-named school (or the launch school). Use it for every response a shared cache may hold
 * (sitemap, share-card images, publicly cached assets): those must never depend on the viewer.
 */
export async function resolveHostSchool(db: Pick<AppTransactionClient, "school"> = prisma): Promise<SchoolScope> {
  const key = schoolKeyFromHost((await headers()).get("host"))
  if (!key) return DEFAULT_SCHOOL
  const school = await db.school.findUnique({ where: { key }, select: { ...schoolFields, name: true, active: true } })
  if (!school) return DEFAULT_SCHOOL
  // An id no Club row can carry: an inactive school's host lists nothing rather than another school's clubs.
  return school.active ? { id: school.id, key: school.key, name: school.name } : { id: `inactive:${school.key}`, key: school.key, name: school.name }
}
