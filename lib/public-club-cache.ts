import { revalidateTag, unstable_cache } from "next/cache"

/**
 * Shared (cross-request) caches of public club data, and the tags that invalidate them.
 *
 * - `club:<id>`: one club's page caches (profile, SEO, share card, public events). A write that changes
 *   one club revalidates only this tag, so a leader's edit mid-surge never flushes other clubs' pages.
 * - `club-directory`: school-wide lists (Explore directory, sitemap, default Corkboard board). Club pages
 *   do not carry it, so revalidating it costs one list read per school, never every club page.
 * - `club-slugs`: id-or-slug → club id lookups. Changed only when a club is created or its slug changes.
 * - `club-pages`: every club page cache at once (rare multi-club writes such as graduation placements).
 *
 * Every key holds the school id and the club id (or the id-or-slug for the lookup), so one school's or
 * one club's entry is never served for another. Only public projections are cached.
 */
export const CLUB_DIRECTORY_TAG = "club-directory"
export const CLUB_SLUGS_TAG = "club-slugs"
export const CLUB_PAGES_TAG = "club-pages"
export const clubTag = (clubId: string) => `club:${clubId}`
/** The longest a club page may lag a write that did not revalidate its tag (display only). */
export const PUBLIC_CLUB_PAGE_REVALIDATE_SECONDS = 30
const CLUB_REF_REVALIDATE_SECONDS = 60

// Club ids are UUIDs; slugs are lower-case words and hyphens (lib/admin-clubs.ts, platform-admin's
// [a-z0-9-]+). Anything else, or anything over 100 characters, is not a club, so it is refused before
// any cache key or query exists: junk URLs cannot fill the shared cache. URL-unreserved characters are
// allowed so an older hand-made slug still resolves.
const CLUB_REF = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,99}$/
export function publicClubRef(value: unknown): string | null {
  return typeof value === "string" && CLUB_REF.test(value) ? value : null
}

// A cheap hit/miss signal for load tests: per-instance counters and a sampled log line
// (OUTCLASS_CACHE_LOG_SAMPLE, default 0.01). Cache names and counts only, never ids or users.
const stats = new Map<string, { hits: number; misses: number }>()
export function publicClubCacheStats() { return Object.fromEntries(stats) }
function record(name: string, hit: boolean) {
  const entry = stats.get(name) ?? { hits: 0, misses: 0 }
  if (hit) entry.hits++; else entry.misses++
  stats.set(name, entry)
  const sample = Number(process.env.OUTCLASS_CACHE_LOG_SAMPLE ?? 0.01)
  if (sample > 0 && Math.random() < sample) console.info(JSON.stringify({ event: "public-club-cache", cache: name, hit, ...entry }))
}

function shared<A extends unknown[], R>(name: string, tags: string[], revalidate: number, read: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R> => {
    // The wrapped function runs only on a miss (or a background refresh after the response).
    let missed = false
    const value = await unstable_cache(async (...inner: A) => { missed = true; return read(...inner) }, [name], { revalidate, tags })(...args)
    record(name, !missed)
    return value
  }
}

/**
 * The id of the club an id-or-slug names at one school, in any suspension state (each page cache applies
 * the same `suspendedAt: null` filter as before). Same OR lookup the uncached reads used.
 */
export async function resolvePublicClubId(schoolId: string, ref: string): Promise<string | null> {
  // Imported here so writers, which only revalidate, never load the database client through this module.
  const { prisma } = await import("@/utils/prisma")
  return shared("public-club-ref-v1", [CLUB_SLUGS_TAG], CLUB_REF_REVALIDATE_SECONDS, async (schoolId: string, ref: string) =>
    (await prisma.club.findFirst({ where: { OR: [{ id: ref }, { slug: ref }], schoolId }, select: { id: true } }))?.id ?? null,
  )(schoolId, ref)
}

/** One club's page cache: key = name + (school id, club id, ...), tags = that club and all club pages. */
export function clubPageCache<A extends [schoolId: string, clubId: string, ...rest: unknown[]], R>(name: string, clubId: string, read: (...args: A) => Promise<R>) {
  return shared(name, [clubTag(clubId), CLUB_PAGES_TAG], PUBLIC_CLUB_PAGE_REVALIDATE_SECONDS, read)
}

/**
 * Call after the write commits. `directory` for anything an Explore card, the sitemap or the public board
 * shows; `slugs` when a club is created or its slug changes.
 */
export function revalidatePublicClub(clubId: string | null | undefined, options: { directory?: boolean; slugs?: boolean } = {}) {
  if (clubId) revalidateTag(clubTag(clubId))
  if (options.directory) revalidateTag(CLUB_DIRECTORY_TAG)
  if (options.slugs) revalidateTag(CLUB_SLUGS_TAG)
}
