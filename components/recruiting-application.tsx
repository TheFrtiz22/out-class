"use client";
import { useRef } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { useDemoMode } from "@/contexts/demo-context";
import { hasPermission, type ClubAccess } from "@/lib/permissions";
import { canLeaveWorkspace } from "@/lib/product-navigation";
import { canOpenRecruitingSettings, recruitingSettingsSections, withRecruitingSettings } from "@/lib/recruiting-settings";
import { VotingRuleDefaults } from "@/components/live-voting/voting-rule-defaults";
import { ChevronDown } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LoadingState } from "@/components/ui/loading-state";
import "@/components/clubs/club-settings.css";

const ApplicationBuilder = dynamic(() => import("@/components/views/club-manager/application-builder-view").then(m => m.ApplicationBuilderView),
  { loading: () => <LoadingState label="Loading application settings…" layout="form" rows={3} /> });

/**
 * Recruiting › Application (`tool=application`): the application form and deadline, the Recruiting settings drawer,
 * and default voting rules. This was Settings › Recruitment & applications; that URL redirects here
 * (lib/workspace-routes.ts). Rounds and cycles stay in Settings and are not linked again from this page.
 */
export function RecruitingApplication({ clubId, member }: { clubId: string; member: ClubAccess }) {
  const router = useRouter(), params = useSearchParams(), demo = useDemoMode(), trigger = useRef<HTMLButtonElement>(null);
  const editor = hasPermission(member, "application.manage");
  // The same drawer as the Applicants gear: opened in place, one entry per section. It returns focus to whatever had it, so focus the button first: the menu item is gone.
  const settings = canOpenRecruitingSettings(member) ? <DropdownMenu><DropdownMenuTrigger asChild><Button ref={trigger} type="button" variant="ghost">Review settings<ChevronDown size={14} aria-hidden="true" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">{recruitingSettingsSections.map(item => <DropdownMenuItem key={item.id} className="min-h-10" onSelect={() => requestAnimationFrame(() => { if (!canLeaveWorkspace()) return; trigger.current?.focus({ preventScroll: true }); router.push(`/club/${encodeURIComponent(clubId)}/workspace?${withRecruitingSettings(params.toString(), item.id)}`, { scroll: false }) })}>{item.label}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu> : null;
  return <div className="oc-workspace-stack">
    {editor ? <ApplicationBuilder clubId={clubId} tools={settings} /> : settings}
    {/* Voting defaults are recruiting configuration; the Voting room links to #voting-rules. */}
    {hasPermission(member, "applications.review") && hasPermission(member, "decisions.manage") && hasPermission(member, "decisions.start") && !demo.isDemoEnabled && <section id="voting-rules" aria-label="Default voting rules" className="mt-8 max-w-[52rem] border-t pt-5"><VotingRuleDefaults clubId={clubId} /></section>}
  </div>;
}
