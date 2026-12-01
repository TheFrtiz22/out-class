import { cache } from "react"
import { unstable_cache } from "next/cache"
import { prisma } from "@/utils/prisma"
import { resolveViewerSchool } from "@/utils/school-scope"
import { DEFAULT_SCHOOL } from "@/lib/school-host"
import { clubPageCache, publicClubRef, resolvePublicClubId } from "@/lib/public-club-cache"

// Separate from recruitment projections: SEO never selects questions, applicants,
// memberships, contact details, events, or any other account data.
const publicSeoFields = { id: true, slug: true, schoolId: true, name: true, description: true, claimedAt: true, isDiscoverable: true } as const
export type PublicClubSeo = { id: string; slug?: string | null; schoolId?: string | null; name: string; description: string; claimedAt: Date | null; isDiscoverable?: boolean }

/**
 * Search title for a club profile. Launch-school clubs say "at UVA" (how students search for them)
 * unless the name already does; the H1 stays the bare club name.
 */
export function clubSearchTitle(club: Pick<PublicClubSeo, "name" | "schoolId">) {
  const name = club.name.trim()
  return club.schoolId === DEFAULT_SCHOOL.id && !/\bUVA\b|University of Virginia/i.test(name) ? `${name} at UVA` : name
}

export function isIndexableClub(club: PublicClubSeo | null): boolean {
  return !!club?.claimedAt && club.isDiscoverable !== false && club.description.trim().length >= 80 &&
    !club.description.includes("Club leadership has not yet claimed this profile.")
}

// Club pages (metadata and body) read this on every view, so it is shared across requests
// (lib/public-club-cache.ts): keyed by school id and club id, tagged with that club, at most 30 s old.
// Only publicSeoFields are held.
const readPublicClubSeo = (schoolId: string, clubId: string) =>
  clubPageCache("public-club-seo-v2", clubId, async (schoolId: string, clubId: string) =>
    prisma.club.findFirst({ where: { id: clubId, schoolId, suspendedAt: null }, select: publicSeoFields }),
  )(schoolId, clubId)

// Scoped to the viewer's school like the page itself, so another school's club yields no title or description.
export const getPublicClubSeo = cache(async (id: string): Promise<PublicClubSeo | null> => {
  // Junk ids and slugs are not clubs: refused before any query or cache entry.
  const ref = publicClubRef(id)
  if (!ref) return null
  try {
    const school = await resolveViewerSchool()
    const clubId = await resolvePublicClubId(school.id, ref)
    const club = clubId ? await readPublicClubSeo(school.id, clubId) : null
    // The shared cache stores JSON, so the claim date comes back as a string.
    return club && { ...club, claimedAt: club.claimedAt ? new Date(club.claimedAt) : null }
  } catch (error) {
    // Metadata and sign-in pages degrade to the generic title; the reason is logged without the id.
    console.warn("public club SEO read failed", error instanceof Error ? error.name : "unknown")
    return null
  }
})

/** One school's indexable clubs; the school id argument is part of the cache key. */
export const getIndexableClubs = unstable_cache(async (schoolId: string) => {
  try {
    const clubs = await prisma.club.findMany({ where: { schoolId, claimedAt: { not: null }, isDiscoverable: true, suspendedAt: null }, select: publicSeoFields, orderBy: { id: "asc" } })
    return clubs.filter(isIndexableClub)
  } catch {
    // Database outages must never cause fictional fixtures to enter the sitemap.
    return []
  }
}, ["public-club-sitemap-v2"], { revalidate: 600, tags: ["club-directory"] })
