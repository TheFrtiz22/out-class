import { availableSettings } from "@/lib/club-settings"
import { hasPermission, type ClubAccess } from "@/lib/permissions";
import { interviewCapabilities } from "@/lib/interview-access";
import { interviewScheduleSheetAccess } from "@/lib/interview-schedule-access";
export const clubSections = [
  "overview",
  "members",
  "calendar",
  "tasks",
  "alumni",
  "recruitment",
  "settings",
] as const;
export type ClubSection = (typeof clubSections)[number];
export function clubWorkspaceSections(
  member: ClubAccess | null | undefined,
): ClubSection[] {
  if (!member) return [];
  return clubSections.filter((section) => {
    if (section === "members")
      return (
        hasPermission(member, "members.manage") ||
        hasPermission(member, "leaders.manage")
      );
    if (section === "settings") return availableSettings(member).length > 0;
    if (section === "recruitment") return recruitmentTools(member).length > 0;
    return true;
  });
}
export function recruitmentTools(member: ClubAccess) {
  const tools: {
    id: "applicants" | "rounds" | "interviews" | "kits";
    label: string;
  }[] = [];
  if (
    hasPermission(member, "applicants.identify") ||
    hasPermission(member, "applications.review")
  )
    tools.push({ id: "applicants", label: "Applicants & decisions" });
  if (hasPermission(member, "recruitment.manage"))
    tools.push({ id: "rounds", label: "Round settings" });
  if (hasPermission(member, "applications.review"))
    tools.push({ id: "interviews", label: "Interview mode" });
  // Also the Interview schedule page of a member who only uploads and approves schedule sheets.
  if (hasPermission(member, "interviews.manage") || interviewCapabilities(member).editKit || interviewCapabilities(member).participate || interviewScheduleSheetAccess(member).open)
    tools.push({ id: "kits", label: "Interview questions" });
  return tools;
}
export const clubSectionLabels: Record<ClubSection, string> = {
  overview: "Home",
  members: "Members",
  calendar: "Calendar",
  tasks: "Tasks",
  alumni: "Alumni",
  recruitment: "Recruitment",
  settings: "Settings",
};
export function clubWorkspaceHref(
  clubId: string,
  section?: ClubSection,
) {
  // A bare URL is a workspace entry; an explicit overview is always Club.
  return `/club/${encodeURIComponent(clubId)}/workspace${section ? `?section=${section}` : ""}`;
}
