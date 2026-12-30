import { AsyncResource } from "node:async_hooks"
import { z } from "zod"
import { prisma } from "@/utils/prisma"
import { requireClubPermission } from "@/utils/auth"
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization"
import { answersExport, applicantExport, attendanceExport, decisionSheetExport, interviewScheduleExport, interviewResultsExport, reviewerScoresExport, decisionsExport, rosterExport, rsvpExport, votingResultsExport } from "@/lib/club-exports"
import { clubExportFilter, clubExportKinds, clubExportPermissions, type ClubExportKind } from "@/lib/club-exports-access"
import { buildWorkbook } from "@/lib/xlsx"
import { exportWorkbookSheets, recruitingExportKinds, workbookFilename } from "@/lib/club-export-workbook"
import { resolveTimeZone } from "@/lib/time-format"
import { hasPermission } from "@/lib/permissions"
import type { AppTransactionClient } from "@/utils/prisma"
import type { ProfileFieldVisibility } from "@/lib/profile-field-visibility"
import { csvFilename, toCsv, type CsvCell } from "@/lib/csv"
import { normalizeProfileFieldVisibility } from "@/lib/profile-field-visibility"
import { auditSupportAction } from "@/utils/support-audit"
import { RATE_LIMITS, rateLimitedResponse, limitRequest } from "@/lib/rate-limit"
import { reviewTransactionLimits } from "@/lib/review-transaction-limits"
import { isConnectionPressure, isWriteContention } from "@/lib/write-contention"
import { workspaceReadQueue } from "@/lib/workspace-read-queue"
import { clubHasFeature } from "@/utils/club-features"

const query = z.object({ clubId: z.string().uuid(), kind: z.enum(clubExportKinds), roundId: z.string().uuid().optional(), eventId: z.string().uuid().optional(), sessionId: z.string().uuid().optional() }).strict()
  // A filter is accepted only for the kind it narrows (round → applicants/answers, event → attendance/RSVPs, session → voting results).
  .refine(q => (["roundId", "eventId", "sessionId"] as const).every(key => q[key] === undefined || clubExportFilter[q.kind] === key))
// Several exports in one Excel workbook: `format=xlsx&kinds=a,b`. Only the round filter applies (to the
// kinds it narrows); everything else is exported whole, as each kind is without a filter.
const workbookQuery = z.object({ clubId: z.string().uuid(), format: z.literal("xlsx"),
  kinds: z.string().max(200).transform(v => v.split(",")).pipe(z.array(z.enum(clubExportKinds)).min(1).max(clubExportKinds.length))
    .refine(k => new Set(k).size === k.length), roundId: z.string().uuid().optional() }).strict()
// Thrown only after both capability checks pass, so outsiders never learn the switch state.
class ExportFeatureOff extends Error {}
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }

/**
 * An export is a download the leader starts from an OutClass page (same-origin) or by opening the
 * address directly (none). A request another site starts is refused before any read or audit row.
 * Browsers that send no Fetch Metadata are let through; the session cookie's SameSite rule still applies.
 */
function startedByOutClass(request: Request) {
  const site = request.headers.get("sec-fetch-site")
  return site === null || site === "same-origin" || site === "none"
}

// One export at a time per server instance. An export holds a database connection while it builds its rows, and an
// instance has two (lib/prisma-pool.ts): two exports at once left nobody else able to open or grade an applicant.
// A waiting export is started by the one before it, so it is bound to its own request: support view-as is read from
// that request's cookies when the audit log is written.
const exportQueue = workspaceReadQueue(1, Infinity)
function exportTurn<T>(run: () => Promise<T>, signal: AbortSignal) {
  return exportQueue<T>(AsyncResource.bind(run), signal)
}

/** Too busy is not a refusal: say so, so the leader tries again instead of asking for access. */
function exportFailed(error: unknown) {
  return isConnectionPressure(error) || isWriteContention(error)
    ? new Response("OutClass is busy right now. Wait a moment, then download this again.", { status: 503, headers: { ...privateHeaders, "Retry-After": "5" } })
    : new Response("Export unavailable", { status: 403, headers: privateHeaders })
}

type Member = Awaited<ReturnType<typeof authorizeClubTransaction>>
type Filters = { roundId?: string; eventId?: string; sessionId?: string }
// Every builder scopes by clubId itself; a round, event or session from another club yields no rows.
async function exportTable(tx: AppTransactionClient, kind: ClubExportKind, clubId: string, member: Member, profileFields: ProfileFieldVisibility, f: Filters) {
  return kind === "applicants" ? applicantExport(tx, clubId, member, profileFields, f.roundId)
    : kind === "decision-sheet" ? decisionSheetExport(tx, clubId, member, f.roundId)
    : kind === "interview-schedule" ? interviewScheduleExport(tx, clubId, member, f.roundId)
    : kind === "interview-results" ? interviewResultsExport(tx, clubId, member, f.roundId)
    : kind === "reviewer-scores" ? reviewerScoresExport(tx, clubId, member, f.roundId)
    : kind === "decisions" ? decisionsExport(tx, clubId, member, f.roundId)
    : kind === "answers" ? answersExport(tx, clubId, member, f.roundId)
    : kind === "voting-results" ? votingResultsExport(tx, clubId, member, f.sessionId)
    : kind === "roster" ? rosterExport(tx, clubId, profileFields)
    : kind === "rsvps" ? rsvpExport(tx, clubId, f.eventId) : attendanceExport(tx, clubId, f.eventId)
}

/** The rows as written to the file: a table's hint row goes right under the header. Audit counts use table.rows. */
const withHint = (table: { rows: CsvCell[][]; hint?: string[] }) => table.hint ? [table.hint, ...table.rows] : table.rows

/** Same gates as a single export, once: the account's recent exports (audit rows) for the rate limit. */
async function exportRateLimited(request: Request, userId: string) {
  const limited = limitRequest(request, RATE_LIMITS.clubExports, { userId })
  if (limited) return limited
  const { limit, windowMs } = RATE_LIMITS.clubExports
  const recent = await prisma.auditLog.findMany({ where: { actorId: userId, action: { startsWith: "club.export." }, createdAt: { gte: new Date(Date.now() - windowMs) } },
    select: { createdAt: true }, orderBy: { createdAt: "desc" }, take: limit })
  return recent.length >= limit ? rateLimitedResponse(Math.max(1, Math.ceil((+recent[limit - 1].createdAt + windowMs - Date.now()) / 1000))) : null
}

/** One workbook, one tab per chosen export. Every tab needs exactly what its own CSV needs; if any
 * chosen export isn't allowed, nothing is built. One snapshot, one audit row, one rate-limit unit.
 * Tab order, columns, sorting and the Summary tab are lib/club-export-workbook.ts. */
async function workbook(request: Request, params: URLSearchParams) {
  // Any other parameter (an event or session filter, a repeated key) is refused rather than ignored.
  const keys = [...params.keys()]
  if (new Set(keys).size !== keys.length || keys.some(key => !["clubId", "format", "kinds", "roundId"].includes(key))) return new Response("Invalid export", { status: 400, headers: privateHeaders })
  const input = workbookQuery.safeParse({ clubId: params.get("clubId"), format: params.get("format"), kinds: params.get("kinds"), roundId: params.get("roundId") ?? undefined })
  if (!input.success) return new Response("Invalid export", { status: 400, headers: privateHeaders })
  const { clubId, kinds, roundId } = input.data
  const needed = [...new Set(kinds.flatMap(kind => clubExportPermissions[kind]))]
  try {
    const { user } = await requireClubPermission(clubId, needed, { allowSuspendedRead: true })
    const limited = await exportRateLimited(request, user.id)
    if (limited) return limited
    const { sheets, clubName, rounds } = await exportTurn(() => prisma.$transaction(async tx => {
      const member = await authorizeClubTransaction(tx, clubId, user.id, needed, { readOnly: true, allowSuspendedRead: true })
      if (!kinds.every(kind => clubExportPermissions[kind].every(p => hasPermission(member, p)))) throw new Error("Export permission")
      if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ExportFeatureOff()
      const club = await tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { name: true, profileFieldVisibility: true } })
      const profileFields = normalizeProfileFieldVisibility(club.profileFieldVisibility)
      const sheets = []
      for (const kind of kinds) {
        const filters = roundId && clubExportFilter[kind] === "roundId" ? { roundId } : {}
        sheets.push({ kind, table: await exportTable(tx, kind, clubId, member, profileFields, filters) })
      }
      // Round names for the Summary and the file name; read with the club id, so another club's round is never named.
      const rounds = kinds.some(kind => recruitingExportKinds.includes(kind))
        ? await tx.pipelineRound.findMany({ where: { clubId }, select: { id: true, name: true }, orderBy: [{ order: "asc" }, { id: "asc" }] }) : []
      await tx.auditLog.create({ data: { actorId: user.id, action: "club.export.workbook", targetId: clubId, clubId,
        details: { kinds, rows: Object.fromEntries(sheets.map(s => [s.kind, s.table.rows.length])), ...(roundId ? { roundId } : {}) } } })
      return { sheets, clubName: club.name, rounds }
    }, { isolationLevel: "RepeatableRead", ...reviewTransactionLimits }), request.signal)
    await auditSupportAction("platform.impersonation.club-export.workbook", clubId)
    // Dates and times in the workbook are the reader's (User.timezone), as on screen.
    const timeZone = resolveTimeZone((user as { timezone?: unknown }).timezone)
    // Named only when a ticked tab is actually narrowed to it (voting results never is).
    const round = roundId && kinds.some(kind => clubExportFilter[kind] === "roundId") ? rounds.find(r => r.id === roundId)?.name ?? "Unknown round" : null
    const workbookSheets = exportWorkbookSheets({ exports: sheets, clubName, round, roundOrder: rounds.map(r => r.name), timeZone })
    return new Response(new Uint8Array(buildWorkbook(workbookSheets)), { headers: { ...privateHeaders,
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${workbookFilename({ clubName, kinds, round, timeZone })}"` } })
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error && String(error.digest).startsWith("NEXT_REDIRECT")) throw error
    if (error instanceof ExportFeatureOff) return new Response("CSV export is not enabled for this club.", { status: 403, headers: privateHeaders })
    return exportFailed(error)
  }
}

export async function GET(request: Request) {
  if (!startedByOutClass(request)) return new Response("Start the export from OutClass.", { status: 403, headers: privateHeaders })
  const params = new URL(request.url).searchParams
  if (params.has("format")) return workbook(request, params)
  const input = query.safeParse({ clubId: params.get("clubId"), kind: params.get("kind"),
    roundId: params.get("roundId") ?? undefined, eventId: params.get("eventId") ?? undefined, sessionId: params.get("sessionId") ?? undefined })
  if (!input.success) return new Response("Invalid export", { status: 400, headers: privateHeaders })
  const { clubId, kind, roundId, eventId, sessionId } = input.data
  try {
    const { user } = await requireClubPermission(clubId, clubExportPermissions[kind], { allowSuspendedRead: true })
    const limited = await exportRateLimited(request, user.id)
    if (limited) return limited
    const { table, clubName, roundName } = await exportTurn(() => prisma.$transaction(async tx => {
      // Re-check inside the snapshot so a revoked leader cannot export.
      const member = await authorizeClubTransaction(tx, clubId, user.id, clubExportPermissions[kind], { readOnly: true, allowSuspendedRead: true })
      // Pilot switch (default off), read on the server in the same snapshot; suspension does not affect it.
      if (!(await clubHasFeature(tx, clubId, "csvExport"))) throw new ExportFeatureOff()
      const club = await tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { name: true, profileFieldVisibility: true } })
      // The club's profile field choice decides which profile columns exist at all.
      const profileFields = normalizeProfileFieldVisibility(club.profileFieldVisibility)
      const table = await exportTable(tx, kind, clubId, member, profileFields, { roundId, eventId, sessionId })
      await tx.auditLog.create({ data: { actorId: user.id, action: `club.export.${kind}`, targetId: clubId, clubId,
        details: { rows: table.rows.length, ...(roundId ? { roundId } : {}), ...(eventId ? { eventId } : {}), ...(sessionId ? { sessionId } : {}) } } })
      // A decision sheet for one round carries that round's name in its file name. The lookup is scoped
      // to this club, so another club's round id names nothing.
      const round = kind === "decision-sheet" && roundId ? await tx.pipelineRound.findFirst({ where: { id: roundId, clubId }, select: { name: true } }) : null
      return { table, clubName: club.name, roundName: round?.name ?? "" }
    }, { isolationLevel: "RepeatableRead", ...reviewTransactionLimits }), request.signal)
    // Under support view-as, also record the real administrator, as the resumé route does.
    await auditSupportAction(`platform.impersonation.club-export.${kind}`, clubId)
    return new Response(toCsv(table.header, withHint(table)), { headers: { ...privateHeaders,
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${csvFilename(clubName, kind, new Date(), roundName)}"` } })
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error && String(error.digest).startsWith("NEXT_REDIRECT")) throw error
    if (error instanceof ExportFeatureOff) return new Response("CSV export is not enabled for this club.", { status: 403, headers: privateHeaders })
    return exportFailed(error)
  }
}
