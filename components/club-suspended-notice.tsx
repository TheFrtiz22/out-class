"use client"

import Link from "next/link"
import { PageHeader } from "@/components/ui/page-header"
import { useAuth } from "@/contexts/auth-context"
import { clubWorkspaceHref } from "@/lib/club-workspace"
import { isActiveMembership, isClubSuspended } from "@/lib/permissions"

const linkClass = "inline-flex min-h-11 items-center underline underline-offset-4"

/** The one page for a suspended club, with a way on to each of the account's other clubs. */
export function ClubSuspendedNotice({ clubId, clubName }: { clubId: string; clubName?: string }) {
  const { user } = useAuth()
  const others = (user?.memberships ?? []).filter(member => member.clubId !== clubId && isActiveMembership(member) && !isClubSuspended(member))
  return <div className="max-w-[var(--oc-reading-width)] space-y-4">
    <PageHeader title="This club is suspended" />
    <p>{clubName ? `${clubName} is` : "It is"} unavailable until an administrator restores it. Your membership and existing records are preserved.</p>
    <ul aria-label="Other places to go">
      {others.map(member => <li key={member.clubId}><Link className={linkClass} href={clubWorkspaceHref(member.clubId)}>Open {member.club.name}</Link></li>)}
      <li><Link className={linkClass} href="/home">Return to Personal workspace</Link></li>
    </ul>
  </div>
}
