"use client"

import { useAuth } from "@/contexts/auth-context"
import { hasPermission } from "@/lib/permissions"
import { interviewScheduleSheetAccess } from "@/lib/interview-schedule-access"
import type { ViewId } from "@/lib/views"
import { InterviewManagementTabs } from "@/components/interview-management-tabs"
import { WorkspaceLoading } from "@/components/workspace-loading"

/** The legacy entry uses the production rooms/bookings and availability tools. */
export function InterviewSchedulerView({ onNavigate: _onNavigate }: { onNavigate: (view: ViewId) => void }) {
  const { user, activeClubId, loading } = useAuth()
  if (loading) return <WorkspaceLoading label="Loading interview scheduling…" layout="calendar" rows={3} />
  const member = user?.memberships.find(m => m.clubId === activeClubId)
  if (!activeClubId || !(hasPermission(member, "interviews.manage") || interviewScheduleSheetAccess(member).open)) return <p className="text-sm text-muted-foreground">Choose a club where you manage interview scheduling.</p>
  return <InterviewManagementTabs key={activeClubId} clubId={activeClubId} initialTab="schedule" />
}
