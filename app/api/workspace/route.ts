import { workspaceJsonResponse } from "@/lib/workspace-response"
import { serverPhase, traceWorkspaceRequest } from "@/lib/server-phase-trace"
import { UniversityVerificationError } from "@/utils/verified-email-policy"
import { RATE_LIMIT_MESSAGE } from "@/lib/rate-limit-core"
import { getVotingWorkspace } from "@/actions/voting"
import { genderValues } from "@/lib/student-profile"
import { z } from "zod"
import { cookies } from "next/headers"
import { DEMO_COOKIE } from "@/lib/demo/access"
import { getDashboardReviewQueue, getClubWorkspaceOverview, getWorkspaceRounds } from "@/actions/club-overview"
import { getClubPipeline, getClubPipelineList, getClubPipelinePage, getClubPipelineSelection, getRankedReviewRound } from "@/actions/crm"
import { pipelinePageQuery } from "@/lib/pipeline-page"
import { getOrganizationMemberManagement } from "@/actions/organization-members"
import { getOrganizationInvitations } from "@/actions/club-onboarding"
import { getClubDirectory, getPublicClub, getCorkboard } from "@/actions/club-directory"
import { getTaskNotifications } from "@/actions/tasks"
import { getTutorial } from "@/actions/tutorials"
import { getApplicationSettings, getPipelineSettings } from "@/actions/club-settings"
import { getApplicantDisplay } from "@/actions/applicant-intelligence"
import { recruitmentAttendanceSummary } from "@/actions/meetings"
import { getStudentDashboardData } from "@/actions/applications"
import { encodeWorkspaceData } from "@/lib/workspace-wire"
import { isConnectionPressure, isWriteContention } from "@/lib/write-contention"
import { assertBoundedInput } from "@/lib/bounded-input"

export const dynamic = "force-dynamic"
export const maxDuration = 60
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" }
const clubArgs = z.tuple([z.string().uuid()])
const taskArgs = z.union([clubArgs, z.tuple([z.string().uuid(), z.object({ taskId: z.string().uuid(), assignmentId: z.string().uuid().optional() }).strict()])])
const noArgs = z.tuple([])
// JSON serializes an explicit undefined optional argument as null.
const votingArgs = z.preprocess(args => Array.isArray(args) && args.length === 1 ? [args[0], null] : args,
  z.tuple([z.string().uuid(), z.string().uuid().nullish().transform(value => value ?? undefined)]))

// Every `case` below, so logs carry only a known constant, never a raw query value.
const workspaceReadKinds = new Set(["myAvailability", "roundAvailability", "availabilityOverview", "meetingPlanner", "meetingPlannerRoster", "staffingCoverage", "panelWorkspace", "assignedRooms", "interviewWorkspace", "interviewRounds", "roomWorkspace", "bookingPublication", "tasks", "meetings", "announcements", "notifications", "dashboardReviews", "overview", "members", "pipeline", "pipelineList", "pipelinePage", "pipelineSelection", "rankedReviewSettings", "rankedReviewRound", "rounds", "applicationSettings", "pipelineSettings", "directory", "publicClub", "corkboard", "taskNotifications", "studentDashboard", "voting", "invitations", "tutorial", "applicantDisplay", "attendance"])
const loggedReadKind = (kind: string | null) => kind && workspaceReadKinds.has(kind) ? kind : "unknown"

// An explicit read allowlist. Each private loader still runs its original live
// authentication/authorization; no client identity or arbitrary action dispatch.
export async function GET(request: Request) {
  return traceWorkspaceRequest(async () => {
  try {
    // Invitation discovery can bind a verified school identity. Keep all live
    // readers disabled in demo even when middleware is bypassed or a stale
    // support cookie is present; demo adapters never use this endpoint.
    if ((await cookies()).get(DEMO_COOKIE)?.value === "1") return Response.json({ error: "Live workspace reads are unavailable in Demo Mode" }, { status: 403, headers })
    const params = new URL(request.url).searchParams
    const args: unknown = JSON.parse(params.get("args") || "[]")
    // Read arguments are at most a three-item tuple with small nested selections.
    assertBoundedInput(args, { maxArrayLength: 100, maxTotalElements: 200, maxBytes: 64_000 })
    let data: unknown
    switch (params.get("kind")) {
      case "myAvailability": noArgs.parse(args); data = await (await import("@/actions/availability")).getMyAvailability(); break
      case "roundAvailability": data = await (await import("@/actions/availability")).getMyRoundAvailability(z.tuple([z.unknown()]).parse(args)[0]); break
      case "availabilityOverview": data = await (await import("@/actions/availability")).getAvailabilityOverview(z.tuple([z.unknown()]).parse(args)[0]); break
      case "meetingPlanner": data = await (await import("@/actions/availability")).getMeetingTimePlanner(z.tuple([z.unknown()]).parse(args)[0]); break
      case "meetingPlannerRoster": data = await (await import("@/actions/availability")).getMeetingTimeRoster(z.tuple([z.unknown()]).parse(args)[0]); break
      case "staffingCoverage": data = await (await import("@/actions/availability")).getRoundStaffingCoverage(z.tuple([z.unknown()]).parse(args)[0]); break
      case "panelWorkspace": data = await (await import("@/actions/panel-proposals")).getPanelProposalWorkspace(z.tuple([z.unknown()]).parse(args)[0]); break
      case "assignedRooms": data = await (await import("@/actions/interview-entry")).getAssignedInterviewRooms(...clubArgs.parse(args)); break
      case "interviewWorkspace": data = await (await import("@/actions/interview-kits")).getInterviewWorkspace(...clubArgs.parse(args)); break
      case "interviewRounds": data = await (await import("@/actions/interview-kits")).getInterviewRounds(...clubArgs.parse(args)); break
      case "roomWorkspace": data = await (await import("@/actions/interview-rooms")).getRoomWorkspace(...clubArgs.parse(args)); break
      case "bookingPublication": data = await (await import("@/actions/interview-booking-publication")).getInterviewBookingPublication(...z.tuple([z.object({ clubId: z.string().uuid(), roundId: z.string().uuid() }).strict()]).parse(args)); break
      case "tasks": { const [clubId, focus] = taskArgs.parse(args); data = await (await import("@/actions/tasks")).getTaskWorkspace(clubId, focus); break }
      case "meetings": data = await (await import("@/actions/meetings")).listMeetings(...z.tuple([z.string().uuid().nullish().transform(value => value ?? undefined)]).parse(Array.isArray(args) && args.length === 0 ? [null] : args)); break
      case "announcements": data = await (await import("@/actions/communications")).getClubAnnouncements(...clubArgs.parse(args)); break
      case "notifications": data = await (await import("@/actions/communications")).getDurableNotifications(...z.tuple([z.string().uuid().nullish().transform(value => value ?? undefined)]).parse(Array.isArray(args) && args.length === 0 ? [null] : args)); break
      case "dashboardReviews": data = await getDashboardReviewQueue(...z.tuple([z.string().uuid(), z.string().uuid()]).parse(args)); break
      // Optional view: "club" (Club home), "recruiting" (Recruiting Overview), "strip" (Club home's recruiting link).
      case "overview": { const [clubId, view] = z.union([clubArgs, z.tuple([z.string().uuid(), z.enum(["all", "club", "recruiting", "strip"])])]).parse(args) as [string, ("all" | "club" | "recruiting" | "strip")?]; data = await getClubWorkspaceOverview(clubId, view); break }
      case "members": data = await getOrganizationMemberManagement(...clubArgs.parse(args)); break
      case "pipeline": data = await getClubPipeline(...z.tuple([z.string().uuid(), z.object({ applicationId: z.string().uuid().optional(), roundId: z.string().uuid().optional(), gender: z.enum(genderValues).optional(), genderCounts: z.boolean().optional() }).strict().optional()]).parse(args)); break
      case "pipelineList": data = await getClubPipelineList(...z.tuple([z.string().uuid(), z.object({ applicationId: z.string().uuid().optional(), roundId: z.string().uuid().optional(), gender: z.enum(genderValues).optional(), genderCounts: z.boolean().optional() }).strict().optional()]).parse(Array.isArray(args) && args.length === 1 ? [args[0], {}] : args)); break
      case "pipelinePage": data = await getClubPipelinePage(...z.tuple([z.string().uuid(), pipelinePageQuery]).parse(Array.isArray(args) && args.length === 1 ? [args[0], {}] : args)); break
      case "pipelineSelection": data = await getClubPipelineSelection(...z.tuple([z.string().uuid(), pipelinePageQuery.omit({ cursor: true })]).parse(Array.isArray(args) && args.length === 1 ? [args[0], {}] : args)); break
      case "rankedReviewRound": data = await getRankedReviewRound(...z.tuple([z.string().uuid(), z.string().uuid()]).parse(args)); break
      case "rankedReviewSettings": data = await (await import("@/actions/ranked-review")).getRankedReviewSettings(...z.tuple([z.string().uuid(), z.string().uuid()]).parse(args)); break
      case "rounds": data = await getWorkspaceRounds(...z.tuple([z.string().uuid(), z.object({ cycleId: z.string().uuid().optional() }).strict()]).parse(Array.isArray(args) && args.length === 1 ? [args[0], {}] : args)); break
      case "applicationSettings": data = await getApplicationSettings(...clubArgs.parse(args)); break
      case "pipelineSettings": data = await getPipelineSettings(...clubArgs.parse(args)); break
      case "directory": noArgs.parse(args); data = await getClubDirectory(); break
      case "publicClub": data = await getPublicClub(...z.tuple([z.string().min(1).max(200)]).parse(args)); break
      case "corkboard": noArgs.parse(args); data = await getCorkboard(); break
      case "taskNotifications": noArgs.parse(args); data = await getTaskNotifications(); break
      case "studentDashboard": noArgs.parse(args); data = await getStudentDashboardData(); break
      case "voting": data = await getVotingWorkspace(...z.tuple([z.string().uuid(), z.string().uuid().nullish().transform(v => v ?? undefined), pipelinePageQuery.omit({ cursor: true }).optional()]).parse(Array.isArray(args) && args.length < 3 ? [...args, ...Array(3 - args.length).fill(undefined)] : args)); break
      case "invitations": data = await getOrganizationInvitations(...z.tuple([z.boolean()]).parse(args)); break
      case "tutorial": data = await getTutorial(...z.tuple([z.enum(["student", "leader"]), z.string().uuid().nullish().transform(value => value ?? undefined)]).parse(args)); break
      case "applicantDisplay": data = await getApplicantDisplay(...z.tuple([z.object({ clubId: z.string().uuid(), applicationId: z.string().uuid(), sessionId: z.string().uuid().optional(), previewConfig: z.unknown().optional() }).strict()]).parse(args) as Parameters<typeof getApplicantDisplay>); break
      case "attendance": data = await recruitmentAttendanceSummary(...z.tuple([z.string().uuid(), z.string().uuid()]).parse(args)); break
      default: return Response.json({ error: "Unknown workspace read" }, { status: 400, headers })
    }
    return await serverPhase("serialization", () => workspaceJsonResponse(encodeWorkspaceData(data), request, headers))
  } catch (error) {
    // A rate-limited read (ActionError code RATE_LIMITED) says so, so the browser can say "try again shortly".
    if (error && typeof error === "object" && "code" in error && error.code === "RATE_LIMITED") return Response.json({ error: RATE_LIMIT_MESSAGE }, { status: 429, headers })
    // The remedy and school name describe the signed-in account itself; nothing about other users.
    if (error instanceof UniversityVerificationError) return Response.json(error.code === "UNIVERSITY_VERIFICATION_REQUIRED" ? { error: error.code, remedy: error.context.remedy ?? null, school: error.context.school ?? null } : { error: error.code }, { status: error.code === "UNIVERSITY_VERIFICATION_REQUIRED" ? 403 : 503, headers })
    const redirect = error && typeof error === "object" && "digest" in error && String(error.digest).startsWith("NEXT_REDIRECT")
    const invalid = error instanceof z.ZodError || error instanceof SyntaxError
    // Too busy is not a refusal: the browser then offers Try again instead of saying access changed.
    const busy = !redirect && !invalid && (isConnectionPressure(error) || isWriteContention(error))
    // Name the refused read kind (an allowlisted constant) so a recurring 403 can be traced; no arguments, ids or messages.
    if (!redirect) console.warn(JSON.stringify({ event: "workspace.read.refused", kind: loggedReadKind(new URL(request.url).searchParams.get("kind")), status: invalid ? 400 : busy ? 503 : 403, error: error instanceof Error ? error.name : typeof error }))
    return Response.json({ error: invalid ? "Invalid workspace read" : busy ? "Workspace busy" : "Workspace access unavailable" }, { status: invalid ? 400 : busy ? 503 : redirect ? 401 : 403, headers })
  }
  })
}
