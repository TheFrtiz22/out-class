import { hasPermission, INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS, type ClubAccess } from "@/lib/permissions"
import { isFeatureEnabled } from "@/lib/club-features"
import { canExport } from "@/lib/club-exports-access"

/** A membership as the account carries it: the club's pilot switches ride along (absent in demo data). */
export type ScheduleSheetMember = ClubAccess & { club?: { features?: unknown } | null }

/**
 * What a member may do with the interview schedule sheet, decided once for every screen and matching
 * what the server accepts:
 * - upload (also review, approve, discard): actions/interview-schedule.ts, INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS;
 * - download: app/api/club-exports, clubExportPermissions["interview-schedule"] (the same list plus data.export).
 * Both need the club's csvExport switch, as the server checks. "Manage interview slots" is not part of
 * either, so a member without it still opens the Interview schedule page for the sheet alone.
 */
export function interviewScheduleSheetAccess(member: ScheduleSheetMember | null | undefined) {
  const on = isFeatureEnabled(member?.club?.features, "csvExport")
  const upload = on && INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS.every(permission => hasPermission(member, permission))
  const download = on && canExport(member, "interview-schedule")
  return { upload, download, open: upload || download }
}
