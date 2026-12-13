import { cookies } from "next/headers"
import { AccountUnavailable } from "@/components/auth/account-unavailable"
import { redirect } from "next/navigation"
import { unstable_cache } from "next/cache"
import { getSessionUser, requireAuth } from "@/utils/auth"
import { getCurrentUser } from "@/utils/current-user"
import { PLATFORM_VIEW_COOKIE } from "@/lib/platform-view-as"
import { canAccessDemo, DEMO_COOKIE } from "@/lib/demo/access"
import { isUvaEmail } from "@/lib/auth"
import { getLaunchClubs } from "@/lib/launch-clubs"
import { DEFAULT_SCHOOL } from "@/lib/school-host"
import { resolveViewerSchool } from "@/utils/school-scope"
import { getStudentDashboardData } from "@/actions/applications"
import { getClubDirectory } from "@/actions/club-directory"
import { getStudentProfile } from "@/actions/profile"
import { prisma } from "@/utils/prisma"
import { AppShell, type StudentViews } from "@/components/app-shell"
import { studentRouteForPath } from "@/lib/navigation"
import { typesenseSearchConfigured } from "@/lib/typesense-config"

const readLaunchClubs = unstable_cache(getLaunchClubs, ["public-launch-clubs"], { revalidate: 300 })
// The launch participants are the launch school's (lib/launch-clubs.ts); another school's viewers see none.
const getCachedLaunchClubs = async () => { const school = await resolveViewerSchool(); return school.id === DEFAULT_SCHOOL.id ? readLaunchClubs(school.id) : [] }
type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** A disabled account (requireAuth's redirect, or getCurrentUser's refusal) is expected; anything else,
 * such as a pool timeout, is logged by kind only (no ids, emails or messages) before the direct reads. */
export function reportAccountReadFallback(error: unknown) {
  const digest = error && typeof error === "object" && "digest" in error ? String((error as { digest: unknown }).digest) : ""
  if (digest.startsWith("NEXT_REDIRECT") || (error instanceof Error && error.message === "Account unavailable")) return
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code).slice(0, 40) : ""
  console.warn("workspace account read fell back to direct queries", error instanceof Error ? error.name : "unknown", code)
}

/** Next.js control flow (redirect, notFound/forbidden/unauthorized, dynamic-usage bailout) travels as errors with these digests. */
const NEXT_CONTROL_FLOW_DIGESTS = ["NEXT_REDIRECT", "NEXT_HTTP_ERROR_FALLBACK", "NEXT_NOT_FOUND", "DYNAMIC_SERVER_USAGE"]

/** The /profile seed is an optimisation: a failed read leaves the view to its own client read. Logged by kind only
 * (no ids, emails or messages); Next's control flow, such as a redirect from requireAuth (sign-in, two-step), still applies. */
export function reportProfileSeedFailure(error: unknown): undefined {
  const digest = error && typeof error === "object" && "digest" in error ? String((error as { digest: unknown }).digest) : ""
  if (NEXT_CONTROL_FLOW_DIGESTS.some(prefix => digest.startsWith(prefix))) throw error
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code).slice(0, 40) : ""
  console.warn("profile seed read failed; the view reads it on the client", error instanceof Error ? error.name : "unknown", code)
  return undefined
}

function query(params: Record<string, string | string[] | undefined>) {
  const result = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) result.append(key, item)
  return result
}

/**
 * Server entry for every personal-workspace path (/home, /explore, …). Same
 * identity, demo, platform-view-as and disabled-account rules the homepage
 * applied to `/?workspace=student…`; the view now comes from the path.
 *
 * The app shell and the route's own view (`views`, imported by the page) are static client
 * imports, so the server HTML hydrates in place. Behind next/dynamic (HomeEntry, which keeps the
 * marketing homepage light) an update reaching the unhydrated boundary before its chunk arrives
 * makes React replace the painted page with the loading fallback.
 */
export async function StudentWorkspacePage({ path, searchParams, views }: { path: string; searchParams: SearchParams; views?: StudentViews }) {
  const params = query(await searchParams)
  const route = studentRouteForPath(path, params)
  if (!route) throw Error(`Not a student workspace path: ${path}`)
  const [jar, { data: { user: login }, error: authError }] = await Promise.all([cookies(), getSessionUser()])
  const user = jar.has(PLATFORM_VIEW_COOKIE) ? (await requireAuth()).user : !authError && login?.email_confirmed_at && login.email && isUvaEmail(login.email) ? login : null

  // Demo runs entirely in the browser with fictional data, as it does on the homepage.
  if (jar.get(DEMO_COOKIE)?.value === "1" && canAccessDemo(authError ? undefined : user?.email)) {
    return <AppShell launchClubs={await getCachedLaunchClubs()} initialView={route.view} views={views} />
  }
  if (!user) redirect(`/login?next=${encodeURIComponent(params.size ? `${path}?${params}` : path)}`)

  // The root layout already loaded this account for the shell (getCurrentUser, React cache: no second query).
  // It throws for a disabled account, so that case, and any other failure, keeps the direct read below.
  const current = await getCurrentUser().then(found => found.id === user.id ? found : null, error => { reportAccountReadFallback(error); return null })
  const account = current ?? await prisma.user.findUnique({ where: { id: user.id }, select: { disabledAt: true } })
  if (account?.disabledAt) return <AccountUnavailable />
  // After the identity and disabled-account gates these reads are independent. Explore also gets the
  // public directory (the same loader /api/workspace serves) so its first paint is not an empty list.
  // Profile reads the student's own record through the same action its view calls (same requireAuth
  // identity, same shape), so the first paint is the profile, not a skeleton. A failed read is left to
  // the view's own client read, exactly as before.
  const [initialData, profile, launchClubs, initialDirectory, initialProfile] = await Promise.all([
    getStudentDashboardData().catch(e => { console.error(e); return null }),
    current ? current.studentProfile : prisma.studentProfile.findUnique({ where: { userId: user.id }, select: { id: true } }),
    getCachedLaunchClubs(),
    route.view === "explore" ? getClubDirectory() : undefined,
    // The seed names the account the profile belongs to; anything but this viewer's own profile is not seeded.
    // readAt lets the view revalidate a seed replayed later (back/forward from the router cache).
    route.view === "student-profile" ? getStudentProfile().then(({ profile }) => profile && profile.userId === user.id ? { userId: profile.userId, profile, readAt: Date.now() } : undefined, reportProfileSeedFailure) : undefined,
  ])
  return <AppShell launchClubs={launchClubs} initialView={route.view} initialSession={user} initialData={initialData} hasProfile={!!profile} initialDirectory={initialDirectory} initialProfile={initialProfile} searchAccelerated={typesenseSearchConfigured()} serverNow={Date.now()} views={views} />
}
